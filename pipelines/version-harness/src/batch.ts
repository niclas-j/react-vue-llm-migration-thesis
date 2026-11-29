/** Resumierbarer Worker-Pool für Validierung und Symbolgewinnung aller Paar-Kandidaten. */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { flag, hasFlag, isRepoSlug, loadConfig, num, repoSlug } from "./config.js";
import { reextractRepositories, reextractRepositoriesWithoutCandidate } from "./reextract.js";
import { readJsonOrNull as readJson } from "../../experiment-core/src/fs.js";
import { candidateManifestPath } from "./candidate-manifest.js";
import type { Candidate } from "./types.js";
import {
  preflightMatchesCandidate,
  symbolsMatchCandidate,
  validationMatchesCandidate,
} from "./artifact-cache.js";
import {
  classifyInfrastructureFailure,
  prepareHarnessTempEnvironment,
} from "../../experiment-core/src/infrastructure.js";
import {
  derivePipelineViews,
  pipelineStateMatchesCandidate,
  qualificationCounts,
  readPipelineState,
  repositoryStateIsOpen,
  writePipelineState,
} from "./pipeline-state.js";
import {
  buildRepositoryPipelineState,
  buildRepositoryPipelineStateBatched,
  qualificationEntryFromArtifacts,
} from "./pipeline-executor.js";
import { resolveGitProvenance, type GitProvenance } from "./provenance.js";
import { eligibilityWorktreesReady, validationWorktreesPresent } from "./worktree-state.js";
import { disposeRepositoryWorkspace } from "./repository-workspace.js";
import { withHarnessNodeHeap } from "./validation-environment.js";
import { isHostEnvironmentFailure } from "./test-runner.js";
import {
  carriedOverState,
  carryOverDecision,
  carryOverPrecheck,
  preflightFingerprintSha256,
  restampSymbolsDocument,
} from "./carry-over.js";
import { readManualExclusions } from "./manual-exclusions.js";
import {
  TIMING_FILE_ENV,
  addTiming,
  formatTiming,
  formatTimingSummary,
  mergeTimings,
  readTimingFile,
  summarizeTimings,
  type StepTimings,
} from "./step-timing.js";
import { directorySizeBytes, gitCacheRoot } from "./git-cache.js";
import { PREFLIGHT_SYMBOL_POLICY_VERSION, SYMBOL_POLICY_VERSION } from "./symbol-policy.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PKG_ROOT, "..", "..");
type Stage = "preflight" | "validate" | "symbols" | "all";
/** Vergleichs-Preflight des Policy-Übertrags; preflight-symbols.json bleibt bis zur Entscheidung unberührt. */
const CARRY_OVER_PREFLIGHT_FILE = "preflight-symbols.carry-over.json";

function validationHasInfrastructureFailure(workdir: string, validation: any): boolean {
  if (validation?.infrastructureFailure === true) return true;
  for (const side of ["before", "after"] as const) {
    if (validation?.[side]?.failure?.stage !== "install") continue;
    const logFile = path.join(workdir, "logs", `${side}-install.log`);
    let diagnostic = "";
    try {
      diagnostic = fs.readFileSync(logFile, "utf8");
    } catch {
      continue;
    }
    // Fehlende Host-Werkzeuge stehen nur im Installationslog; ältere Nachweise tragen dafür noch
    // keinen Kind im Dokument.
    if (isHostEnvironmentFailure(diagnostic)) return true;
    if (
      classifyInfrastructureFailure({
        stderr: diagnostic,
        reportPresent: false,
        reportParsed: false,
      })
    )
      return true;
  }
  return false;
}

class AsyncLimiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await operation();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

function runChild(
  script: string,
  args: string[],
  limiter: AsyncLimiter,
  serialLimiter?: AsyncLimiter,
  options: { env?: Record<string, string>; onDuration?: (seconds: number) => void } = {},
): Promise<number | null> {
  const run = () =>
    limiter.run(
      () =>
        new Promise<number | null>((resolve) => {
          // Gemessen wird erst nach Erhalt des Limiter-Platzes, Wartezeit zählt nicht mit.
          const started = performance.now();
          const finish = (code: number | null): void => {
            options.onDuration?.((performance.now() - started) / 1000);
            resolve(code);
          };
          const child = spawn(
            path.join(PKG_ROOT, "node_modules", ".bin", "tsx"),
            [path.join(HERE, script), ...args],
            {
              cwd: PKG_ROOT,
              stdio: "inherit",
              env: { ...withHarnessNodeHeap(), CI: "true", ...options.env },
            },
          );
          child.on("exit", finish);
          child.on("error", () => finish(1));
        }),
    );
  return serialLimiter ? serialLimiter.run(run) : run();
}

async function main(): Promise<void> {
  prepareHarnessTempEnvironment();
  const cfg = loadConfig({ workRoot: flag("work"), dataRoot: flag("data") });
  const stage = (flag("stage") ?? "validate") as Stage;
  if (!(["preflight", "validate", "symbols", "all"] as Stage[]).includes(stage)) {
    throw new Error(`--stage erwartet preflight|validate|symbols|all, erhielt ${stage}`);
  }
  const concurrency = num("concurrency") ?? 1;
  const limit = num("limit") ?? Number.POSITIVE_INFINITY;
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("--concurrency muss >=1 sein");
  const processLimiter = new AsyncLimiter(concurrency);
  // ts-morph hält bei großen Monorepositories beide Quellbäume gleichzeitig im Heap. Mehrere
  // parallele Extraktionen konkurrieren dabei nur um RAM und endeten bisher am V8-Heaplimit.
  const symbolLimiter = new AsyncLimiter(1);
  const filter = flag("filter");
  const source = flag("source");
  const excluded = new Set(
    (flag("exclude") ?? "")
      .split(",")
      .map((repo) => repo.trim())
      .filter(Boolean),
  );
  const reextract = reextractRepositories({
    repos: flag("reextract"),
    reports: flag("reextract-g1"),
  });
  const only = new Set(
    (flag("only") ?? "")
      .split(",")
      .map((repo) => repo.trim())
      .filter(Boolean),
  );
  // Forced re-extraction selects exactly its repositories unless --only narrows further.
  if (reextract.size && only.size === 0) for (const repo of reextract) only.add(repo);
  const force = hasFlag("force");
  const failedOnly = hasFlag("failed-only");
  const pendingOnly = hasFlag("pending-only");
  const pruneRejected = hasFlag("prune-rejected");
  const disposeWorktrees = hasFlag("dispose-worktrees");
  if (hasFlag("collect-coverage") && hasFlag("no-collect-coverage")) {
    throw new Error("--collect-coverage und --no-collect-coverage schließen sich aus");
  }
  // Coverage ist eine deskriptive, beim Corpus-Freeze mitversiegelte Kovariate. Neue
  // Qualifikationen erheben sie daher standardmäßig; nur Diagnose- und Schnellläufe dürfen
  // sie explizit aussetzen.
  const collectCoverage = !hasFlag("no-collect-coverage");
  const dryRun = hasFlag("dry-run");
  const pipeline = hasFlag("pipeline");
  if (pipeline && stage !== "all") {
    throw new Error("--pipeline setzt --stage=all voraus");
  }
  if (reextract.size && !pipeline) {
    throw new Error("--reextract and --reextract-g1 require --pipeline");
  }
  // Übertrag nach reiner Symbolpolicy-Anhebung ist im Pipeline-Modus Standard; --force verlangt
  // ausdrücklich eine Neuberechnung und schaltet ihn deshalb ab.
  const carryOverEnabled = pipeline && !force && !hasFlag("no-carry-over");
  const exclusions = pipeline ? readManualExclusions(cfg.dataRoot) : null;
  let qualificationGit: GitProvenance | null = null;
  if (pipeline) {
    // Korpusqualifikation ist resumierbare Datenaufbereitung, kein Experimentlauf. Git-Zustand
    // wird als Provenienz aufgezeichnet, blockiert den Refresh aber weder bei neuem HEAD noch bei
    // lokalen Änderungen.
    qualificationGit = resolveGitProvenance(REPO_ROOT);
  }
  const candidatesPath = candidateManifestPath(flag("candidates"));
  const candidates: Candidate[] = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
  for (const candidate of candidates) {
    if (!isRepoSlug(candidate.full_name)) {
      throw new Error(`Ungültiger Repositoryname im Kandidatenmanifest: ${candidate.full_name}`);
    }
  }
  const reextractMissing = reextractRepositoriesWithoutCandidate(reextract, candidates);
  if (reextractMissing.length) {
    console.warn(
      `[batch] warning: ${reextractMissing.length} re-extraction repositories are not in ` +
        `${candidatesPath} and are skipped:\n${reextractMissing.map((repo) => `  ${repo}`).join("\n")}`,
    );
  }
  const selectionCache = new Map<string, any>();
  const cachedJson = (file: string): any | null => {
    if (!selectionCache.has(file)) selectionCache.set(file, readJson(file));
    return selectionCache.get(file);
  };
  const preflightYield = (candidate: Candidate): number => {
    const preflight = cachedJson(
      path.join(cfg.workRoot, repoSlug(candidate.full_name), "preflight-symbols.json"),
    );
    const matches = preflightMatchesCandidate(candidate, preflight);
    return matches ? Number(preflight?.counts?.affectedRunnable ?? 0) : -1;
  };
  const selected = candidates
    .filter((c) => !filter || c.full_name.includes(filter))
    .filter((c) => !source || c.discovery.pairDiscovery === source)
    .filter((c) => !excluded.has(c.full_name))
    .filter((c) => only.size === 0 || only.has(c.full_name))
    .filter((candidate) => {
      // A forced re-extraction is pending by definition, whatever its stored state says.
      if (!pendingOnly || reextract.has(candidate.full_name)) return true;
      if (pipeline) {
        const state = readPipelineState(cfg.dataRoot, candidate.full_name);
        return (
          !pipelineStateMatchesCandidate(state, candidate) ||
          repositoryStateIsOpen(state, cfg.dataRoot)
        );
      }
      const workdir = path.join(cfg.workRoot, repoSlug(candidate.full_name));
      const validation = cachedJson(path.join(workdir, "validation.json"));
      const currentValidation = validationMatchesCandidate(candidate, validation);
      const infrastructureFailure = validationHasInfrastructureFailure(workdir, validation);
      const technicalFailure = validation?.technicalFailure === true;
      const preflight = cachedJson(path.join(workdir, "preflight-symbols.json"));
      const preflightMatches = preflightMatchesCandidate(candidate, preflight);
      if (stage === "preflight") return !preflightMatches;
      const terminalPreflightMatches =
        preflightMatches && Number(preflight?.counts?.affectedRunnable ?? 0) === 0;
      if (terminalPreflightMatches) return false;
      if (stage === "validate") {
        return !currentValidation || infrastructureFailure || technicalFailure;
      }
      const symbols = cachedJson(path.join(workdir, "symbols.json"));
      if (stage === "symbols") {
        return (
          currentValidation &&
          validation?.pairStableGreen &&
          !symbolsMatchCandidate(candidate, symbols)
        );
      }
      return (
        !currentValidation ||
        infrastructureFailure ||
        technicalFailure ||
        (validation?.pairStableGreen && !symbolsMatchCandidate(candidate, symbols))
      );
    })
    .filter((candidate) => {
      if (!failedOnly) return true;
      const validation = cachedJson(
        path.join(cfg.workRoot, repoSlug(candidate.full_name), "validation.json"),
      );
      if (!validation) return false;
      return validation?.pairStableGreen === false;
    })
    .sort((a, b) => {
      if (stage === "preflight") {
        const byStaticYield =
          Number(b.discovery.changedImplementationFiles ?? -1) -
          Number(a.discovery.changedImplementationFiles ?? -1);
        if (byStaticYield) return byStaticYield;
      }
      if (stage === "validate" || stage === "all") {
        const byYield = preflightYield(b) - preflightYield(a);
        if (byYield) return byYield;
      }
      return a.distance.commits - b.distance.commits || a.full_name.localeCompare(b.full_name);
    })
    .slice(0, limit);

  const jobs = selected.map((candidate) => ({ candidate }));
  console.error(
    `[batch] stage=${stage}, jobs=${jobs.length}, concurrency=${concurrency}` +
      (pipeline ? `, carry-over=${carryOverEnabled ? "an" : "aus"}` : ""),
  );
  if (dryRun) {
    for (const { candidate } of jobs) {
      console.log(
        `${candidate.full_name}\t${candidate.before.ref}->${candidate.after.ref}\t${candidate.distance.commits} Commits`,
      );
    }
    return;
  }

  let cursor = 0;
  const unexpectedFailures: Array<{ repo: string; reason: string }> = [];
  const repositoryTimings: StepTimings[] = [];
  let carriedOver = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++;
      if (index >= jobs.length) return;
      const { candidate } = jobs[index];
      const workdir = path.join(cfg.workRoot, repoSlug(candidate.full_name));
      const repositoryStarted = performance.now();
      const timingFile = path.join(workdir, "logs", "step-timings.jsonl");
      const batchTimings: StepTimings = {};
      const collectTimings = (): StepTimings =>
        mergeTimings(readTimingFile(timingFile), batchTimings, {
          total: (performance.now() - repositoryStarted) / 1000,
        });
      try {
        fs.mkdirSync(path.dirname(timingFile), { recursive: true });
        fs.rmSync(timingFile, { force: true });
        const timedChild = (
          step: string,
          script: string,
          args: string[],
          serialLimiter?: AsyncLimiter,
        ): Promise<number | null> =>
          runChild(script, args, processLimiter, serialLimiter, {
            env: { [TIMING_FILE_ENV]: timingFile },
            onDuration: (seconds) => {
              addTiming(batchTimings, step, seconds);
              console.error(formatTiming(candidate.full_name, step, seconds));
            },
          });
        const validationPath = path.join(workdir, "validation.json");
        const symbolsPath = path.join(workdir, "symbols.json");
        let validationProcessFailed = false;
        let preflightRejected = false;
        let processingErrorReason: string | null = null;
        console.error(`\n[batch ${index + 1}/${jobs.length}] ${candidate.full_name}`);
        const commonArgs = [
          candidate.full_name,
          `--work=${cfg.workRoot}`,
          `--candidates=${candidatesPath}`,
        ];

        let refreshedPreflight: any = null;
        const forcedReextract = reextract.has(candidate.full_name);
        // A forced re-extraction must not be short-circuited by a carry-over of the old symbols.
        const previousState =
          carryOverEnabled && !forcedReextract
            ? readPipelineState(cfg.dataRoot, candidate.full_name)
            : null;
        const previousCarryOver = previousState?.carryOver;
        if (previousState && !pipelineStateMatchesCandidate(previousState, candidate)) {
          const cachedValidation = readJson(validationPath);
          const oldSymbols = readJson(symbolsPath);
          const precheck = carryOverPrecheck({
            enabled: carryOverEnabled,
            candidate,
            state: previousState,
            dataRoot: cfg.dataRoot,
            exclusions: exclusions!,
            validation: cachedValidation,
            oldSymbols,
            oldPreflight: readJson(path.join(workdir, "preflight-symbols.json")),
            collectCoverage,
          });
          const cachedGreen =
            validationMatchesCandidate(candidate, cachedValidation) &&
            cachedValidation?.pairStableGreen === true &&
            !validationHasInfrastructureFailure(workdir, cachedValidation) &&
            cachedValidation?.technicalFailure !== true;
          // Auch ohne Übertragschance wird bei grüner Validation der installationsfreie Preflight
          // erhoben, damit der neue Zustand seinen Fingerprint für die nächste Anhebung trägt.
          if (precheck.eligible || cachedGreen) {
            const comparisonPath = path.join(workdir, CARRY_OVER_PREFLIGHT_FILE);
            fs.rmSync(comparisonPath, { force: true });
            const prepareCode = await timedChild("prepare", "validate.ts", [
              ...commonArgs,
              "--prepare-only",
            ]);
            const preflightCode =
              prepareCode === 0
                ? await timedChild(
                    "preflight",
                    "symbols.ts",
                    [
                      candidate.full_name,
                      "--preflight",
                      `--out=${CARRY_OVER_PREFLIGHT_FILE}`,
                      `--work=${cfg.workRoot}`,
                    ],
                    symbolLimiter,
                  )
                : 1;
            const comparison = preflightCode === 0 ? readJson(comparisonPath) : null;
            if (preflightMatchesCandidate(candidate, comparison)) refreshedPreflight = comparison;
            const decision = carryOverDecision(precheck, candidate, comparison, previousCarryOver);
            if (decision.carry) {
              restampSymbolsDocument(symbolsPath, oldSymbols, decision.carryOver);
              fs.renameSync(comparisonPath, path.join(workdir, "preflight-symbols.json"));
              const carried = carriedOverState(previousState, comparison, decision.carryOver);
              writePipelineState(cfg.dataRoot, { ...carried, timings: collectTimings() });
              carriedOver++;
              console.error(
                `[carry-over] ${candidate.full_name}: Preflight identisch zu Policy ${decision.carryOver.fromSymbolPolicy} -> Evidenz übernommen`,
              );
              console.error(`  Pipelinezustand: ${carried.repositoryStatus}`);
              continue;
            }
            fs.rmSync(comparisonPath, { force: true });
            console.error(
              `[carry-over] ${candidate.full_name}: kein Übertrag (${decision.reason}) -> Vollpfad`,
            );
          } else {
            console.error(
              `[carry-over] ${candidate.full_name}: kein Übertrag (${precheck.reason}) -> Vollpfad`,
            );
          }
        }

        if (stage === "preflight" || stage === "validate" || stage === "all") {
          const existingValidation = readJson(validationPath);
          const samePair = validationMatchesCandidate(candidate, existingValidation);
          const existingInfrastructureFailure = validationHasInfrastructureFailure(
            workdir,
            existingValidation,
          );
          const existingTechnicalFailure = existingValidation?.technicalFailure === true;
          const retryFailedPair =
            failedOnly && samePair && existingValidation?.pairStableGreen !== true;
          if (
            stage !== "preflight" &&
            !force &&
            !retryFailedPair &&
            samePair &&
            !existingInfrastructureFailure &&
            !existingTechnicalFailure
          ) {
            console.error("  Validierung vorhanden, überspringe.");
          } else {
            const existingPreflight = readJson(path.join(workdir, "preflight-symbols.json"));
            const preflightSamePair = preflightMatchesCandidate(candidate, existingPreflight);
            const rebuild =
              force ||
              retryFailedPair ||
              existingInfrastructureFailure ||
              existingTechnicalFailure ||
              Boolean(existingValidation && !samePair) ||
              Boolean(existingPreflight && !preflightSamePair);
            const prepareArgs = [...commonArgs, "--prepare-only"];
            if (rebuild) prepareArgs.push("--force");
            const prepareCode = await timedChild("prepare", "validate.ts", prepareArgs);
            const preflightCode =
              prepareCode === 0
                ? await timedChild(
                    "preflight",
                    "symbols.ts",
                    [candidate.full_name, "--preflight", `--work=${cfg.workRoot}`],
                    symbolLimiter,
                  )
                : 1;
            const preflight = readJson(path.join(workdir, "preflight-symbols.json"));
            if (prepareCode !== 0 || preflightCode !== 0) {
              validationProcessFailed = true;
              processingErrorReason = `Preflight-Prozessfehler: validate=${prepareCode ?? 1}, symbols=${preflightCode ?? 1}`;
              console.error("  installationsfreier Preflight fehlgeschlagen");
            } else if (Number(preflight?.counts?.affectedRunnable ?? 0) === 0) {
              preflightRejected = true;
              console.error("  Validierung übersprungen: Preflight fand kein geeignetes Symbol.");
            } else if (stage === "preflight") {
              console.error("  Preflight geeignet; Vollvalidierung in dieser Stage übersprungen.");
            } else {
              const args = [...commonArgs];
              // Der unmittelbar vorher erfolgreiche Prepare-Schritt hat das korrekte Paar bereits
              // materialisiert und bei Bedarf mit --force bereinigt. Ein zweites --force würde
              // beide Git-Worktrees ohne Informationsgewinn erneut auschecken.
              const code = await timedChild("validate", "validate.ts", args);
              if (code !== 0) {
                validationProcessFailed = true;
                processingErrorReason = `validate-Prozess beendet mit Code ${code ?? 1}`;
                console.error(`  validate-Prozess beendet mit Code ${code}`);
              }
            }
          }
        }

        const validation = readJson(validationPath);
        const currentValidation = validationMatchesCandidate(candidate, validation);
        const infrastructureFailure = validationHasInfrastructureFailure(workdir, validation);
        const worktreesReady = (): boolean =>
          pipeline
            ? eligibilityWorktreesReady(workdir, candidate.packageRoot ?? ".")
            : validationWorktreesPresent(workdir);
        if (
          (stage === "symbols" || stage === "all") &&
          currentValidation &&
          validation?.pairStableGreen &&
          !worktreesReady()
        ) {
          const preparationMode = pipeline ? "--prepare-eligibility" : "--prepare-only";
          console.error(
            `  Gecachte Validation ohne Arbeitsbäume; materialisiere mit ${preparationMode}.`,
          );
          const preparationCode = await timedChild(
            preparationMode.replace(/^--/, ""),
            "validate.ts",
            [...commonArgs, preparationMode],
          );
          if (preparationCode !== 0) {
            validationProcessFailed = true;
            processingErrorReason = `Arbeitsbaum-Vorbereitung beendet mit Code ${preparationCode ?? 1}`;
            console.error(`  Arbeitsbaum-Vorbereitung beendet mit Code ${preparationCode}`);
          }
        }
        if (
          pruneRejected &&
          (validationProcessFailed ||
            preflightRejected ||
            (stage !== "preflight" &&
              validation?.pairStableGreen === false &&
              !infrastructureFailure &&
              validation?.technicalFailure !== true))
        ) {
          for (const generated of ["repo", "before", "after"]) {
            fs.rmSync(path.join(workdir, generated), {
              recursive: true,
              force: true,
            });
          }
          console.error("  Generierte Arbeitsbäume des verworfenen Paars bereinigt.");
        }
        if (stage === "symbols" || stage === "all") {
          const existingSymbols = readJson(symbolsPath);
          const symbolsMatchPair = symbolsMatchCandidate(candidate, existingSymbols);
          if (!currentValidation || !validation?.pairStableGreen) {
            console.error("  Symbole übersprungen: Paar nicht stabil grün.");
          } else if (!worktreesReady()) {
            console.error("  Symbole übersprungen: before/after konnten nicht vorbereitet werden.");
          } else if (!force && !forcedReextract && symbolsMatchPair) {
            console.error("  symbols.json vorhanden, überspringe.");
          } else {
            const args = [candidate.full_name, `--work=${cfg.workRoot}`];
            const code = await timedChild("symbols", "symbols.ts", args, symbolLimiter);
            if (code !== 0) {
              processingErrorReason = `symbols-Prozess beendet mit Code ${code ?? 1}`;
              console.error(`  symbols-Prozess beendet mit Code ${code}`);
            }
          }
        }

        if (pipeline) {
          const currentPreflight = readJson(path.join(workdir, "preflight-symbols.json"));
          const currentValidationDocument = readJson(validationPath);
          const currentSymbols = readJson(symbolsPath);
          const preflightCurrent = preflightMatchesCandidate(candidate, currentPreflight);
          const validationCurrent = validationMatchesCandidate(
            candidate,
            currentValidationDocument,
          );
          const infrastructureFailure = validationHasInfrastructureFailure(
            workdir,
            currentValidationDocument,
          );
          const technicalFailure = currentValidationDocument?.technicalFailure === true;
          const symbolsCurrent = symbolsMatchCandidate(candidate, currentSymbols);
          const eligibilityStarted = performance.now();
          const builtState = await buildRepositoryPipelineStateBatched(
            {
              candidate,
              workDir: workdir,
              dataRoot: cfg.dataRoot,
              repoRoot: REPO_ROOT,
              preflight: currentPreflight,
              validation: currentValidationDocument,
              symbols: currentSymbols,
              preflightCurrent,
              validationCurrent,
              symbolsCurrent,
              infrastructureFailure,
              technicalFailure,
              force,
              collectCoverage,
              qualificationGit: qualificationGit!,
            },
            {
              workerCount: concurrency,
              executeWorker: (requestPath, responsePath) =>
                runChild(
                  "eligibility-batch-worker.ts",
                  [requestPath, responsePath],
                  processLimiter,
                ),
            },
          );
          const eligibilitySeconds = (performance.now() - eligibilityStarted) / 1000;
          addTiming(batchTimings, "eligibility", eligibilitySeconds);
          console.error(formatTiming(candidate.full_name, "eligibility", eligibilitySeconds));
          const state = {
            ...builtState,
            ...(!builtState.preflightFingerprint && refreshedPreflight
              ? {
                  preflightFingerprint: {
                    policyVersion: PREFLIGHT_SYMBOL_POLICY_VERSION,
                    sha256: preflightFingerprintSha256(refreshedPreflight),
                  },
                }
              : {}),
            timings: collectTimings(),
          };
          const recordedAt = new Date().toISOString();
          const persistedState = processingErrorReason
            ? {
                ...state,
                repositoryStatus: "needs-diagnosis" as const,
                lastProcessingError: {
                  recordedAt,
                  reason: processingErrorReason,
                },
              }
            : state;
          writePipelineState(cfg.dataRoot, persistedState);
          console.error(`  Pipelinezustand: ${persistedState.repositoryStatus}`);
          if (
            ["infrastructure-retry", "technical-retry", "needs-diagnosis", "symbol-retry"].includes(
              persistedState.repositoryStatus,
            )
          ) {
            console.error(
              `  Pipelinefehler gespeichert; fahre mit nächstem Repository fort: ${persistedState.repositoryStatus}`,
            );
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        unexpectedFailures.push({ repo: candidate.full_name, reason });
        if (pipeline) {
          const previous = readPipelineState(cfg.dataRoot, candidate.full_name);
          const fallback = pipelineStateMatchesCandidate(previous, candidate)
            ? previous
            : buildRepositoryPipelineState({
                candidate,
                workDir: workdir,
                dataRoot: cfg.dataRoot,
                repoRoot: REPO_ROOT,
                preflight: null,
                validation: null,
                symbols: null,
                preflightCurrent: false,
                validationCurrent: false,
                symbolsCurrent: false,
                infrastructureFailure: false,
                technicalFailure: false,
                force,
                collectCoverage,
                qualificationGit: qualificationGit!,
              });
          const recordedAt = new Date().toISOString();
          writePipelineState(cfg.dataRoot, {
            ...fallback,
            generatedAt: recordedAt,
            repositoryStatus: "needs-diagnosis",
            lastProcessingError: { recordedAt, reason },
          });
        }
        console.error(`  Unerwarteter Repositoryfehler gespeichert; fahre fort: ${reason}`);
      } finally {
        const timings = collectTimings();
        repositoryTimings.push(timings);
        console.error(formatTiming(candidate.full_name, "total", timings.total));
        if (pipeline && disposeWorktrees) {
          const removed = disposeRepositoryWorkspace(workdir);
          if (removed.length) {
            console.error(`  Arbeitsbereich entsorgt: ${removed.join(", ")}`);
          }
        }
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker());
  await Promise.all(workers);
  for (const line of formatTimingSummary(summarizeTimings(repositoryTimings))) console.error(line);
  if (pipeline) {
    console.error(`[carry-over] übernommene Repositories: ${carriedOver}/${jobs.length}`);
  }
  const cacheRoot = gitCacheRoot(cfg.workRoot);
  if (jobs.length && fs.existsSync(cacheRoot)) {
    console.error(
      `[git-cache] Spiegel gesamt: ${(directorySizeBytes(cacheRoot) / 1024 / 1024).toFixed(1)} MB unter ${cacheRoot} (kein automatisches GC)`,
    );
  }

  if (pipeline) {
    const result = derivePipelineViews(cfg.dataRoot, candidates);
    console.error(
      `[batch] Abgeleitete Sichten: offene Repositories=${result.openRepositories}, offene Symbole=${result.openSymbols}, unerwartete Repositoryfehler=${unexpectedFailures.length}`,
    );
    if (result.openRepositories || result.openSymbols || unexpectedFailures.length) {
      process.exitCode = 1;
    }
    return;
  }

  const entries = candidates.map((candidate) => {
    const workdir = path.join(cfg.workRoot, repoSlug(candidate.full_name));
    const validation = readJson(path.join(workdir, "validation.json"));
    const symbols = readJson(path.join(workdir, "symbols.json"));
    const preflight = readJson(path.join(workdir, "preflight-symbols.json"));
    const preflightMatches = preflightMatchesCandidate(candidate, preflight);
    const currentValidation = validationMatchesCandidate(candidate, validation);
    const infrastructureFailure = validationHasInfrastructureFailure(workdir, validation);
    const technicalFailure = validation?.technicalFailure === true;
    return qualificationEntryFromArtifacts({
      candidate,
      preflight,
      validation,
      symbols,
      preflightCurrent: preflightMatches,
      validationCurrent: currentValidation,
      symbolsCurrent: symbolsMatchCandidate(candidate, symbols),
      infrastructureFailure,
      technicalFailure,
    });
  });
  fs.mkdirSync(cfg.dataRoot, { recursive: true });
  const summaryPath = path.join(cfg.dataRoot, "qualification-summary.json");
  const temporarySummaryPath = `${summaryPath}.tmp-${process.pid}`;
  fs.writeFileSync(
    temporarySummaryPath,
    JSON.stringify(
      {
        schemaVersion: "version-qualification-summary-v1",
        generatedAt: new Date().toISOString(),
        counts: qualificationCounts(entries),
        entries,
      },
      null,
      2,
    ) + "\n",
  );
  fs.renameSync(temporarySummaryPath, summaryPath);
  console.error(`[batch] Summary -> ${summaryPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
