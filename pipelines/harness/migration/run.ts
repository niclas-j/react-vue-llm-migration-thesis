/**
 * Phase 2 — Migrations-Harness (Hauptexperiment, Protokoll 06 Schritte 5–7). Setzt READ-ONLY auf
 * dem in Phase 1 versiegelten Ground Truth auf: lädt ein sealed Bündel, prüft die Freeze-Integrität
 * gegen freeze.json (normalisierter SHA-256), rekonstruiert das Ziel-Projekt in einem EPHEMEREN
 * Run-Verzeichnis, ersetzt die Neutral-Stubs durch die migrierten Module (Budget B, O3 — das Modell
 * sieht nur die Quelltests als Vertrag) und triagiert offline (C5). Ändert das sealed Bündel nie.
 *
 * Zentrale Konfiguration in migration/config.json (CLI-Flags überschreiben einzeln). Die aufgelöste
 * Konfiguration UND die Provenienz des eingefrorenen Vertrags (welches Modell/Temp den Vertrag
 * erzeugt hat) landen in run-result.json — aus dem Ergebnis ist damit unmittelbar ablesbar, womit
 * migriert wurde und worauf.
 *
 * Usage:
 *   tsx migration/run.ts <sealId | sealedBundleDir>
 *     [--config=<pfad>] [--provider=…] [--model=…] [--temp=0] [--maxout=8192]
 *     [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max] [--capN=10] [--capM=3]
 *     [--timeout=600000] [--llm-max-attempts=4] [--llm-backoff-base-ms=1500]
 *     [--sealed=<root>] [--runs=<root>] [--cache=<dir>] [--k=<n>]
 *     [--provider-routing=<json>]   (nur openrouter, z. B. {"sort":"throughput"})
 *
 * --cache lenkt nur den node_modules-Cache um (Default: runsRoot); ohne das Flag identisches Verhalten.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Logger, sha256, RUN_ARTIFACTS } from "../shared/io.js";
import { readJsonFile } from "../../experiment-core/src/fs.js";
import { copyBundleTree, isSealedBundle, loadBundle } from "../shared/bundle.js";
import {
  createLlm,
  effectiveReasoningEffortInEnvironment,
  effectiveTemperature,
  modeFromThinking,
  resolveProviderBaseUrl,
} from "../shared/llm.js";
import { gitState } from "../shared/git.js";
import { sdkVersions } from "../portierung/seal.js";
import { hashRecheck, unfreeze } from "../shared/freeze.js";
import { migrate, c5Klasse, c5Unterklasse, type MigrateResult } from "../shared/migrate.js";
import { ensureJestDomSetup, setupNodeModules } from "../shared/deps.js";
import { writeProjectConfig, writeAmbientDts } from "../shared/scaffold.js";
import { llmRunConfigOf, loadMigrationConfig, MigrationConfig } from "../shared/config.js";
import {
  llmOptionsFromConfig,
  parseProviderRoutingFlag,
} from "../../experiment-core/src/config.js";
import { flag, num, positional } from "../../experiment-core/src/cli-args.js";
import type {
  LlmBackoffJitter,
  ProviderId,
  ReasoningEffort,
} from "../../experiment-core/src/llm.js";
import { hashFile } from "../../experiment-core/src/fs.js";
import { finalizeRun } from "../../experiment-core/src/result-store.js";
import { runTerminal } from "../../experiment-core/src/run-lifecycle.js";
import {
  formatInfrastructureAbort,
  InfrastructureError,
  prepareHarnessTempEnvironment,
} from "../../experiment-core/src/infrastructure.js";
import {
  removeRunPaths,
  snapshotArtifacts,
  type ArtifactSource,
} from "../../experiment-core/src/artifact-store.js";
import { runVitest } from "../shared/runner.js";
import { verifySealedSourceEligibility } from "../shared/source-eligibility.js";

// Schemalose Gelegenheitslesung: die Struktur wird an den Aufrufstellen geprüft.
const readJson = readJsonFile<any>;

const SKIP_COPY = new Set(["node_modules", ...RUN_ARTIFACTS]);

// Doppel-Budget (Protokoll 08): der alte Einzel-Cap --capB ist entfallen. Ein weiterhin gesetztes
// --capB wird laut abgelehnt statt still ignoriert (kein Aliasing).
if (flag("capB") !== undefined) {
  console.error(
    "--capB ist entfallen (Doppel-Budget, Protokoll 08). Nutze stattdessen --capN (LLM-Calls) und --capM (Testausführungen).",
  );
  process.exit(1);
}

const providerRoutingFlag = flag("provider-routing");
const target = positional();
const cfg = loadMigrationConfig(
  {
    provider: flag("provider") as ProviderId | undefined,
    model: flag("model"),
    temperature: num("temp"),
    maxOutputTokens: num("maxout"),
    thinking: flag("thinking") as "enabled" | "disabled" | undefined,
    reasoningEffort: flag("reasoning-effort") as ReasoningEffort | undefined,
    reasoningMaxTokens: num("reasoning-max-tokens"),
    budgetN: num("capN"),
    budgetM: num("capM"),
    requestTimeoutMs: num("timeout"),
    llmMaxAttempts: num("llm-max-attempts"),
    llmBackoffBaseMs: num("llm-backoff-base-ms"),
    llmBackoffMaxMs: num("llm-backoff-max-ms"),
    llmRetryMaxWaitMs: num("llm-retry-max-wait-ms"),
    llmBackoffJitter: flag("llm-backoff-jitter") as LlmBackoffJitter | undefined,
    sealedRoot: flag("sealed"),
    runsRoot: flag("runs"),
    providerRouting: providerRoutingFlag
      ? parseProviderRoutingFlag(providerRoutingFlag)
      : undefined,
  },
  flag("config"),
);

if (!target) {
  console.error(
    "Usage: tsx migration/run.ts <sealId | sealedBundleDir> [--provider=…] [--model=…] [--temp=0] [--thinking=enabled|disabled] [--reasoning-effort=none|minimal|low|medium|high|xhigh|max] [--reasoning-max-tokens=n] [--capN=10] [--capM=3] [--timeout=ms] [--sealed=<root>] [--runs=<root>] [--k=<n>]",
  );
  process.exit(1);
}

// sealId vs. Pfad: existierendes Verzeichnis mit meta.json = direkter Bündelpfad, sonst sealId.
const asPath = path.resolve(target);
const sealedDir = isSealedBundle(asPath) ? asPath : path.join(cfg.sealedRoot, target);
if (!fs.existsSync(path.join(sealedDir, "freeze.json"))) {
  console.error(`Kein versiegeltes Bündel unter ${sealedDir} (freeze.json fehlt).`);
  process.exit(1);
}
const sealId = path.basename(sealedDir);
const plannedFromGitSha = flag("planned-from-git-sha") ?? null;
const executionGitSha = flag("execution-git-sha") ?? null;
if ((plannedFromGitSha === null) !== (executionGitSha === null)) {
  console.error(
    "Planprovenienz verlangt gemeinsam --planned-from-git-sha und --execution-git-sha.",
  );
  process.exit(1);
}

// Replikat-Index (Protokoll 09): explizites --k gewinnt; sonst aus dem runsRoot-Verzeichnisnamen
// `k<ziffer>` (Batch-Layout <runsRoot>/k<rep>/<sealId>) abgeleitet; sonst null (Einzellauf).
function resolveKIndex(): number | null {
  const kFlag = num("k");
  if (kFlag !== undefined) return kFlag;
  const m = path.basename(cfg.runsRoot).match(/^k(\d+)$/i);
  return m ? Number(m[1]) : null;
}

// Experiment-Manifest (Protokoll 09): erst im Parent des jobRunsRoot (wenn dessen Basename
// `k<ziffer>` ist — dann liegt das Manifest im Experiment-Root über den k-Verzeichnissen), sonst
// im jobRunsRoot selbst. Übernommen werden nur id/description/status als Lauf-Bezug.
function resolveExperiment(): {
  id: string | null;
  description: string | null;
  status: string | null;
} | null {
  const jobRunsRoot = cfg.runsRoot;
  const candidates: string[] = [];
  if (/^k\d+$/i.test(path.basename(jobRunsRoot)))
    candidates.push(path.join(path.dirname(jobRunsRoot), "experiment.json"));
  candidates.push(path.join(jobRunsRoot, "experiment.json"));
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        const m = readJson(c);
        return {
          id: m.id ?? null,
          description: m.description ?? m.zweck ?? null,
          status: m.status ?? null,
        };
      } catch {
        /* unlesbares Manifest: als fehlend behandeln */
      }
    }
  }
  return null;
}

async function main() {
  prepareHarnessTempEnvironment();
  const logger = new Logger();
  const log = (s: string) => logger.log(s);
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();

  verifySealedSourceEligibility(sealedDir);

  const freeze = readJson(path.join(sealedDir, "freeze.json"));
  const frozenRaw = freeze.testsFrozenHashes;
  // Ein versiegeltes Bündel hat immer eingefrorene Tests (den Vertrag). Fehlt/leer ist das Feld,
  // wäre die Integritätsprüfung ein No-op mit trügerischem match:true — hier laut abbrechen.
  if (!frozenRaw || typeof frozenRaw !== "object" || Object.keys(frozenRaw).length === 0) {
    console.error(
      `freeze.json unvollständig: testsFrozenHashes fehlt oder ist leer (${sealedDir}).`,
    );
    process.exit(1);
  }
  const frozen: Record<string, string> = frozenRaw;

  const runDir = path.join(cfg.runsRoot, sealId);
  if (fs.existsSync(path.join(runDir, "run-result.json"))) {
    throw new Error(`Finalisierter Lauf darf nicht überschrieben werden: ${runDir}`);
  }
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.mkdirSync(runDir, { recursive: true });
  copyBundleTree(sealedDir, runDir, SKIP_COPY);

  const ctx = loadBundle(runDir);
  const scaffold = ctx.scaffold;

  // Infrastruktur-Config (vite/tsconfig/ambient src/styles.d.ts) aus meta NEU erzeugen. Sie ist NICHT
  // Teil des eingefrorenen Vertrags — nur die Testdateien sind gehasht/frozen (freeze.json), und die
  // Integritätsprüfung unten betrifft ausschließlich diese. So greifen Harness-Infra-Fixes (CSS-Module
  // classNameStrategy, Asset-Stubs, Alias-Parität) auch auf bereits versiegelte Bündel, ohne dass neu
  // versiegelt werden muss; der eingefrorene Testvertrag bleibt bitweise unangetastet.
  ensureJestDomSetup(ctx, logger, { allowDependencyChange: false });
  writeProjectConfig(ctx);
  writeAmbientDts(ctx);

  log(`\n=== Phase 2 · Migration · ${sealId} ===`);
  log(`Artefakt ${ctx.meta.artifactId} · Stufe ${ctx.stufe} · ${ctx.sourceFw} -> ${ctx.targetFw}`);
  log(
    `Provider ${cfg.provider} · Modell ${cfg.model} (${modeFromThinking(cfg.thinking)}) · temp=${cfg.temperature} · maxOut=${cfg.maxOutputTokens} · Budget B n=${cfg.budgetN}/m=${cfg.budgetM} · Timeout=${cfg.requestTimeoutMs}ms`,
  );
  log(
    `Vertrag versiegelt am ${freeze.sealedAt ?? "?"} (Phase 1: ${ctx.meta.provenance?.port?.model ?? "?"})`,
  );

  const observedGit = gitState();
  const result: any = {
    schemaVersion: "run-v1",
    phase: "migration",
    sealId,
    artifactId: ctx.meta.artifactId,
    direction: ctx.meta.direction,
    stufe: ctx.stufe,
    sourceFramework: ctx.sourceFw,
    targetFramework: ctx.targetFw,
    kIndex: resolveKIndex(),
    experiment: resolveExperiment(),
    matrix: flag("matrix-id")
      ? {
          id: flag("matrix-id"),
          cellId: flag("cell-id") ?? null,
          cellConfigSha256: flag("cell-config-sha256") ?? null,
        }
      : null,
    harnessGit: executionGitSha
      ? { head: executionGitSha, dirty: false, dirtyFiles: [] }
      : observedGit,
    provenance: {
      plannedFromGitSha,
      executionGitSha: executionGitSha ?? observedGit.head,
      executionGitDirty: executionGitSha ? false : observedGit.dirty,
    },
    budgetSchema: "n-m-v1",
    config: {
      ...llmRunConfigOf(cfg),
      providerBaseUrl: resolveProviderBaseUrl(cfg.provider),
      temperatureEffective: effectiveTemperature(cfg),
      reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cfg),
    },
    runtime: {
      mode: modeFromThinking(cfg.thinking),
      sdk: sdkVersions(),
      startedAt,
      finishedAt: null as any,
    },
    contract: {
      sealedAt: freeze.sealedAt ?? null,
      freezeSha256: hashFile(path.join(sealedDir, "freeze.json")),
      port: ctx.meta.provenance?.port ?? null,
      gateResults: freeze.gateResults ?? null,
      editLog: freeze.editLog ?? null,
    },
    testContract: ctx.testContract
      ? {
          schemaVersion: ctx.testContract.schemaVersion,
          visibility: ctx.testContract.visibility,
          records: ctx.testContract.records,
        }
      : null,
    testSynthesis: (() => {
      const manifestFile = path.join(runDir, "test-synthesis-manifest.json");
      if (!fs.existsSync(manifestFile)) return null;
      const manifest = readJson(manifestFile);
      return {
        schemaVersion: manifest.schemaVersion,
        method: manifest.config?.method ?? null,
        visibility: manifest.config?.visibility ?? null,
        records: ctx.testContract?.records ?? [],
        coverageProfiles: manifest.coverageProfiles ?? [],
        funnel: manifest.funnel ?? null,
      };
    })(),
    source: { numTests: ctx.srcNumTests, numAssertions: ctx.srcNumAssert },
    featureRef: {
      schemaVersion: ctx.meta.features?.schemaVersion,
      corpusSha256: ctx.meta.provenance?.repoCommit,
      featureSha256: ctx.meta.featureSha256,
    },
    closure: {
      coupled: ctx.coupledFiles.map((f) => f.rel),
      agnostic: ctx.agnosticFiles.map((f) => f.rel),
    },
    integrity: {},
    budgetB: { usedN: 0, usedM: 0, nSaturated: false, mSaturated: false, rounds: [] },
    degeneration: null as MigrateResult["degeneration"] | null,
    hashRecheck: {},
    outcome: {},
    c5: {},
    raw: { dir: "raw", files: [] as string[] },
  };

  const rawDir = path.join(runDir, "raw");
  let finalGeneratedFiles: string[] = [];

  // Alle unter raw/ abgelegten Rohdaten (LLM-Dumps, Vitest-Reports je Runde, migrierte Zieldateien)
  // relativ zu raw/ auflisten — Manifest für run-result.json. Fehlt raw/ (früher Abbruch), = [].
  function listRaw(): string[] {
    if (!fs.existsSync(rawDir)) return [];
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) walk(fp);
        else out.push(path.relative(rawDir, fp));
      }
    };
    walk(rawDir);
    return out.sort();
  }

  function snapshotFrameworkArtifacts() {
    const sources: ArtifactSource[] = [];
    const targetPaths = new Set<string>();
    const add = (source: ArtifactSource): void => {
      const target = source.targetPath.split(path.sep).join("/");
      if (targetPaths.has(target)) return;
      targetPaths.add(target);
      sources.push(source);
    };
    const generated = new Set(finalGeneratedFiles);
    for (const file of ctx.closureBundle) {
      add({
        sourceRoot: path.join(runDir, "closure"),
        sourcePath: file.rel,
        targetPath: path.join("code", "before", file.rel),
        category: "source",
      });
      const target = ctx.srcToTarget(file.rel);
      const coupled = ctx.coupledFiles.some((candidate) => candidate.rel === file.rel);
      if (!coupled || generated.has(target)) {
        add({
          sourceRoot: scaffold,
          sourcePath: target,
          targetPath: path.join("code", "after", target),
          category: coupled ? "model" : "agnostic",
        });
      }
    }
    for (const file of ctx.testsBundle) {
      add({
        sourceRoot: path.join(runDir, "tests"),
        sourcePath: file.rel,
        targetPath: path.join("tests", "before", file.rel),
        category: "source-test",
      });
    }
    for (const relative of Object.keys(frozen)) {
      add({
        sourceRoot: scaffold,
        sourcePath: relative,
        targetPath: path.join("tests", "after", relative),
        category: "contract-test",
      });
    }
    for (const relative of finalGeneratedFiles.filter((file) =>
      /\.(css|scss|sass|less|styl)$/i.test(file),
    )) {
      add({
        sourceRoot: scaffold,
        sourcePath: relative,
        targetPath: path.join("code", "after", relative),
        category: "model-style",
      });
    }
    return snapshotArtifacts({
      runDir,
      schemaVersion: "framework-run-artifacts-v1",
      sources,
    });
  }

  function finalize() {
    result.runtime.finishedAt = new Date().toISOString();
    result.runtime.durationMs = Date.now() - startedMs;
    result.triage = result.triage ?? result.c5?.klasse ?? "harness-exception";
    result.terminal = runTerminal({
      resume: result.triage === "harness-exception" ? "retryable" : "complete",
      outcome: result.outcome?.pass
        ? "pass"
        : result.triage === "harness-exception"
          ? "not-evaluable"
          : "fail",
      reason: result.triage,
    });
    result.raw.files = listRaw();
    result.artifacts = snapshotFrameworkArtifacts();
    finalizeRun({
      runDir,
      result,
      supportingFiles: { "run-log.txt": logger.text() },
    });
    const retained = new Set(["artifacts", "raw", "run-result.json", "run-log.txt"]);
    removeRunPaths(
      runDir,
      fs.readdirSync(runDir).filter((entry) => !retained.has(entry)),
    );
    log(
      `\n=== ERGEBNIS: ${result.outcome.pass ? "PASS ✅" : "FAIL ❌"} · C5=${result.c5.klasse} ===\n  -> ${runDir}`,
    );
  }

  // [1] Integritäts-Gate (Q6.2): eingefrorene Tests gegen freeze.json prüfen, BEVOR migriert wird.
  log("\n[1] Integrität (Freeze-Hashes) …");
  const changedFrozen: string[] = [];
  for (const [rel, h] of Object.entries(frozen)) {
    const fp = path.join(scaffold, rel);
    const now = fs.existsSync(fp) ? sha256(fs.readFileSync(fp, "utf8")) : "<fehlt>";
    if (now !== h) changedFrozen.push(rel);
  }
  result.integrity = {
    checkedFiles: Object.keys(frozen).length,
    match: changedFrozen.length === 0,
    changed: changedFrozen,
  };
  if (changedFrozen.length) {
    log(`  Integrität VERLETZT: ${changedFrozen.join(", ")} weichen vom Freeze-Hash ab.`);
    result.outcome = {
      pass: false,
      assertionPhaseReached: false,
      note: "Freeze-Integrität verletzt",
    };
    result.c5 = { klasse: c5Klasse(result.outcome, false) };
    finalize();
    process.exit(2);
  }
  log(`  Integrität ok: ${Object.keys(frozen).length} eingefrorene Testdatei(en) unverändert.`);
  // Defensiv read-only halten, damit die Migration den Vertrag nicht berühren kann.
  for (const rel of Object.keys(frozen)) {
    try {
      fs.chmodSync(path.join(scaffold, rel), 0o444);
    } catch {
      /* fehlt ggf. */
    }
  }

  // [2] node_modules
  log("\n[2] node_modules …");
  // Cache-Wurzel: standardmäßig runsRoot (bisheriges Verhalten unverändert). --cache lenkt den
  // dep-gekeyten node_modules-Cache auf einen gemeinsamen Pfad um, damit der Batch-Runner EINEN
  // Cache über alle Wiederholungs-Unterverzeichnisse (k1/k2/…) teilt statt je k neu zu installieren.
  const cacheRoot = flag("cache") ? path.resolve(flag("cache")!) : cfg.runsRoot;
  const requirePrewarmedDeps = process.env.HARNESS_REQUIRE_PREWARMED_DEPS === "1";
  if (
    !setupNodeModules(scaffold, ctx.targetFw, cacheRoot, logger, {
      allowInstall: !requirePrewarmedDeps,
    })
  ) {
    result.outcome = {
      pass: false,
      note: requirePrewarmedDeps
        ? "Vorinstallierter Dependency-Cache fehlt"
        : "npm install fehlgeschlagen",
    };
    result.c5 = { klasse: "harness-exception" };
    finalize();
    process.exit(1);
  }

  // [3] Migration (Budget B, O3): Neutral-Stubs -> migrierte Module.
  log("\n[3] Migration (Budget B) …");
  const llm = createLlm(cfg.model, logger, llmOptionsFromConfig(cfg), rawDir);
  result.runtime.llmResolved = llm.options;
  const m = await migrate(ctx, llm, logger, cfg.budgetN, cfg.budgetM, rawDir);
  result.budgetB = m.budgetB;
  result.degeneration = m.degeneration;
  result.testExecutions = m.testExecutions;
  finalGeneratedFiles = m.generatedFiles;
  result.outcome = m.outcome;
  result.terminalKind = m.terminalKind ?? null;
  if (!m.outcome.pass && m.failureReason) {
    result.failure = {
      reason: m.failureReason,
      ...(m.lastError ? { detail: m.lastError } : {}),
    };
  }
  const targetRecords = (ctx.testContract?.records ?? []).filter(
    (record) => record.side === "target",
  );
  const originalTargetTests = targetRecords
    .filter((record) => record.origin === "original")
    .map((record) => record.artifact.replace(/^target_scaffold\//, ""));
  const synthesizedTargetTests = targetRecords
    .filter((record) => record.origin === "synthesized")
    .map((record) => record.artifact.replace(/^target_scaffold\//, ""));
  if (synthesizedTargetTests.length) {
    const suiteRun = (files: string[]) => {
      const run = runVitest(scaffold, files);
      return {
        run,
        outcome: {
          pass: run.ok,
          numTests: run.numTests,
          numPassed: run.numPassed,
          numFailed: run.numFailed,
          evaluable: !run.execError,
          errorKind: run.execErrorKind ?? null,
        },
      };
    };
    const og = suiteRun(originalTargetTests);
    const syn = suiteRun(synthesizedTargetTests);
    const all = suiteRun([...originalTargetTests, ...synthesizedTargetTests]);
    result.testSuites = {
      primary: "all",
      og: og.outcome,
      syn: syn.outcome,
      all: all.outcome,
      synthOnlyFailure: og.outcome.pass && !syn.outcome.pass,
    };
    result.analyticsTestExecutions = [
      { role: "analytics-og", ...og.run.telemetry, ...og.outcome },
      { role: "analytics-syn", ...syn.run.telemetry, ...syn.outcome },
      { role: "analytics-all", ...all.run.telemetry, ...all.outcome },
    ];
  } else {
    result.testSuites = null;
    result.analyticsTestExecutions = [];
  }

  // Die vom Modell erzeugten Zieldateien (migrierte Module + ggf. ausgegebene Style-Dateien)
  // Pfadgespiegelt sichern; die Result-Store-Ingestion übernimmt das Snapshot-Artefakt.
  const migratRels = new Set<string>(m.generatedFiles);
  for (const rel of migratRels) {
    const abs = path.join(scaffold, rel);
    if (!fs.existsSync(abs)) continue;
    const dst = path.join(rawDir, "migrat", rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, fs.readFileSync(abs));
  }
  // LLM-Provenienz: verbrauchte Tokens (Summe + je Call) und der System-Prompt. Die vollständigen
  // Prompts + Roh-Antworten aller Runden liegen seit Protokoll 09 unter raw/llm/ (D2).
  result.llm = { systemPrompt: m.systemPrompt, usage: llm.usage, calls: llm.callLog };
  if (m.lastError) result.diagnostics = { lastError: m.lastError, lastErrorKind: m.lastErrorKind };

  // [4] Hash-Re-Check (Q6.2): der Vertrag darf durch die Migration nicht verändert worden sein.
  log("\n[4] Hash-Re-Check …");
  unfreeze(scaffold, Object.keys(frozen));
  const hr = hashRecheck(scaffold, frozen);
  result.hashRecheck = { match: hr.match, changed: hr.changed };
  log(`  Hash-Re-Check: ${hr.match ? "identisch" : "MISMATCH — Invaliditätsklasse!"}`);

  // [5] C5-Triage (offline)
  log("\n[5] C5-Triage …");
  const klasse =
    m.terminalKind === "provider-terminal"
      ? "provider-terminal"
      : c5Klasse(result.outcome, result.hashRecheck.match);
  const unterklasse = c5Unterklasse(result.outcome, result.hashRecheck.match, m.lastErrorKind);
  result.c5 = unterklasse ? { klasse, unterklasse } : { klasse };
  result.triage = klasse;
  log(`  C5-Triage: ${klasse}${unterklasse ? ` / ${unterklasse}` : ""}`);
  finalize();
}

main().catch((error) => {
  const message = formatInfrastructureAbort(error);
  const infrastructureReason =
    error instanceof InfrastructureError ? error.kind : "harness-exception";
  console.error(message);
  const runDir = path.join(cfg.runsRoot, sealId);
  const resultFile = path.join(runDir, "run-result.json");
  if (fs.existsSync(runDir) && !fs.existsSync(resultFile)) {
    try {
      finalizeRun({
        runDir,
        result: {
          schemaVersion: "run-v1",
          phase: "migration",
          sealId,
          kIndex: resolveKIndex(),
          experiment: resolveExperiment(),
          triage:
            error instanceof InfrastructureError ? "infrastructure-error" : "harness-exception",
          terminal: runTerminal({
            resume: "retryable",
            outcome: "not-evaluable",
            reason: infrastructureReason,
          }),
          outcome: { pass: false, note: "Unbehandelte Harness-Ausnahme" },
          c5: {
            klasse:
              error instanceof InfrastructureError ? "infrastructure-error" : "harness-exception",
          },
          failure: { reason: infrastructureReason, detail: message },
          runtime: { finishedAt: new Date().toISOString() },
          raw: { dir: "raw", files: [] },
        },
        supportingFiles: { "run-log.txt": `${message}\n` },
      });
      const retained = new Set(["run-result.json", "run-log.txt"]);
      removeRunPaths(
        runDir,
        fs.readdirSync(runDir).filter((entry) => !retained.has(entry)),
      );
    } catch (finalizeError) {
      console.error(`Fehlerhülle konnte nicht finalisiert werden: ${String(finalizeError)}`);
    }
  }
  process.exit(1);
});
