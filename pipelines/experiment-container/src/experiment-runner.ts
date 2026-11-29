import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXPERIMENT_REPLAY_FILE,
  EXPERIMENT_RESUME_FILE,
  RESCORE_RECORDING_FILE,
  RESULT_BUNDLE_SCHEMA_V3,
  RESULT_CONTROL_FILE_NAMES,
  RUN_BUNDLE_SCHEMA_V3,
  TOOL_LOOP_ENVIRONMENT_KEYS,
  type ExperimentResultBundleManifest,
  type ExperimentResumeSelection,
  type ResultExecutionOverride,
  type ExperimentRunBundleManifest,
  type JsonValue,
  type LoadedReplayBundle,
  type ReplayRun,
  hashFile,
  inventoryFiles,
  isResultControlFile,
  loadExperimentResumeFile,
  loadReplayBundle,
  loadReplayBundleFor,
  planIdentitySha256,
  readHarnessEnvironment,
  resumeRunKey,
  resumeSelectionKeys,
  resumeSelectionSha256,
  runBundleContentSha256,
  sealRunBundle,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { verifyDatasetBundle } from "../../experiment-core/src/dataset-bundle.js";
import {
  EXPERIMENT_CONFIG_FILE,
  experimentIdentity,
  loadExperimentConfigFile,
  migrationPromptStrand,
  type ExperimentConfigProfile,
} from "../../experiment-core/src/experiment-config.js";
import { EXECUTION_OVERRIDE_FILE, resolveConcurrencyOverride } from "./container-contract.js";
import { copyEntries, linkDirectory } from "./copy-tree.js";
import { assertExperimentBindsDataset, compileExperimentPlan } from "./experiment-plan.js";
import { runMigrationPlan } from "./migration-task-runner.js";
import { countNotEvaluableRuns } from "./not-evaluable-runs.js";
import {
  assertOutputStartsClean,
  executeMigrationRun,
  finalizeResult,
  vllmLeaseFromEnvironment,
} from "./run-support.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const CONTROL_FILES = new Set<string>(RESULT_CONTROL_FILE_NAMES);
const PLAN_PATH = "migration-plan.json";
const HARNESS_GIT_SHA = /^[a-f0-9]{40}$/;

/** Provenienz, die im Result-Bundle mitgeliefert wird — ohne die schweren Bäume. */
const PROVENANCE_ENTRIES = ["tasks", "experiment"] as const;
const PROVENANCE_FILES = [PLAN_PATH, "run-manifest.json"] as const;

export interface PrepareExperimentOptions {
  experimentRoot: string;
  datasetRoot: string;
  workRoot: string;
  env?: NodeJS.ProcessEnv;
  now?: string;
  /** Nur für lokale Prüfläufe: hebt das `HARNESS_SOURCE_DIRTY === "false"`-Gate auf. */
  allowDirty?: boolean;
  modelParameterCatalogPath?: string;
  progress?: (message: string) => void;
}

/** Kennzahlen der Auswahl eines Fortsetzungslaufs für Zusammenfassung und Manifest. */
export interface PreparedExperimentResume {
  runs: number;
  selectionSha256: string;
  sourceExperimentId: string;
  sourceResultManifestSha256: string;
}

export interface PreparedExperimentRun {
  bundleRoot: string;
  manifest: ExperimentRunBundleManifest;
  manifestSha256: string;
  contentSha256: string;
  experiment: ExperimentConfigProfile;
  datasetId: string;
  datasetBundleSha256: string;
  planSha256: string;
  planIdentitySha256: string;
  taskCount: number;
  /** Nur gesetzt, wenn `resume.json` neben der `experiment.json` im Image liegt. */
  resume?: PreparedExperimentResume & { selection: ExperimentResumeSelection };
  /** Set when `execution.replay` names a bundle and `replay.json` lies next to `experiment.json`. */
  replay?: LoadedReplayBundle;
  /** Set when `replay-recording.json` lies next to `experiment.json`: a rescoring replay. */
  rescore?: LoadedReplayBundle;
}

export interface RunExperimentContainerOptions extends PrepareExperimentOptions {
  outputRoot: string;
  repoRoot?: string;
  /** Wert von `--concurrency`; hat Vorrang vor `EXPERIMENT_CONCURRENCY_OVERRIDE`. */
  concurrencyOverride?: string;
}

function modelParameterCatalogPath(env: NodeJS.ProcessEnv, override: string | undefined): string {
  return path.resolve(
    override ??
      env.MODEL_PARAMETER_CATALOG ??
      path.join(REPO_ROOT, "pipelines", "config", "model-parameters.json"),
  );
}

function harnessIdentity(
  env: NodeJS.ProcessEnv,
  allowDirty: boolean,
): { gitSha: string; dirty: boolean } {
  const { gitSha, dirty } = readHarnessEnvironment(env);
  if (!gitSha || !HARNESS_GIT_SHA.test(gitSha)) {
    throw new Error(
      `HARNESS_GIT_SHA muss ein 40-stelliger Commit-Hash sein: ${gitSha ?? "(leer)"}`,
    );
  }
  if (dirty !== false && !allowDirty) {
    throw new Error(
      "Echter Containerlauf ist mit dirty oder unbekanntem Image-Quellstand gesperrt",
    );
  }
  return { gitSha, dirty: dirty !== false };
}

/**
 * Prüft `resume.json` gegen den frisch kompilierten Plan: dieselbe experimentId und nur Paare,
 * die der Plan überhaupt kennt. Ein Tippfehler soll den Lauf vor dem ersten Modellaufruf stoppen.
 */
function loadResumeSelection(
  experimentRoot: string,
  compiled: { experimentId: string; taskIds: string[] },
  repetitions: number,
): (PreparedExperimentResume & { selection: ExperimentResumeSelection }) | undefined {
  const file = path.join(experimentRoot, EXPERIMENT_RESUME_FILE);
  if (!fs.existsSync(file)) return undefined;
  const selection = loadExperimentResumeFile(file);
  if (selection.sourceExperimentId !== compiled.experimentId) {
    throw new Error(
      `resume.json gehört zu einem anderen Experiment: sourceExperimentId ` +
        `${selection.sourceExperimentId}, kompiliert ${compiled.experimentId}`,
    );
  }
  const known = new Set(compiled.taskIds);
  const unbekannt = selection.runs.filter((run) => !known.has(run.taskId));
  const ausserhalb = selection.runs.filter((run) => run.replicate > repetitions);
  if (unbekannt.length || ausserhalb.length) {
    throw new Error(
      [
        unbekannt.length
          ? `resume.json nennt unbekannte Aufgaben: ${unbekannt
              .map((run) => run.taskId)
              .join(", ")}`
          : "",
        ausserhalb.length
          ? `resume.json nennt Replikate über execution.repetitions=${repetitions}: ${ausserhalb
              .map((run) => resumeRunKey(run.taskId, run.replicate))
              .join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return {
    runs: selection.runs.length,
    selectionSha256: resumeSelectionSha256(selection),
    sourceExperimentId: selection.sourceExperimentId,
    sourceResultManifestSha256: selection.sourceResultManifestSha256,
    selection,
  };
}

/**
 * Loads `replay.json` and binds it to `execution.replay`. The validation on the host mounts the
 * experiment directory without the bundle, so its absence is only an error for a real run.
 */
function loadReplay(
  experimentRoot: string,
  experiment: ExperimentConfigProfile,
): LoadedReplayBundle | undefined {
  const file = path.join(experimentRoot, EXPERIMENT_REPLAY_FILE);
  const reference = experiment.execution.replay;
  if (!reference) {
    if (fs.existsSync(file)) {
      throw new Error(`${EXPERIMENT_REPLAY_FILE} is present, but execution.replay is not set`);
    }
    return undefined;
  }
  return fs.existsSync(file) ? loadReplayBundleFor(file, reference) : undefined;
}

/**
 * Loads `replay-recording.json`, the recording of a rescoring replay. It is no part of the config:
 * the experiment keeps its identity, and the recording must stem from an experiment of the same
 * name (a derived config with a task subset keeps the name).
 */
function loadRescoreRecording(
  experimentRoot: string,
  experiment: ExperimentConfigProfile,
): LoadedReplayBundle | undefined {
  const file = path.join(experimentRoot, RESCORE_RECORDING_FILE);
  if (!fs.existsSync(file)) return undefined;
  if (experiment.execution.replay) {
    throw new Error(`${RESCORE_RECORDING_FILE} cannot be combined with execution.replay`);
  }
  const loaded = loadReplayBundle(file);
  if (loaded.bundle.sourceExperiment !== experiment.name) {
    throw new Error(
      `${RESCORE_RECORDING_FILE} records ${loaded.bundle.sourceExperiment}, not ${experiment.name}`,
    );
  }
  return loaded;
}

function replayPlanOptions(
  replay: LoadedReplayBundle | undefined,
  rescore?: LoadedReplayBundle,
):
  | { replay: { runs: ReadonlyMap<string, ReplayRun>; bundleSha256: string; rescore?: boolean } }
  | {} {
  if (rescore) {
    return { replay: { runs: rescore.runs, bundleSha256: rescore.bundleSha256, rescore: true } };
  }
  return replay ? { replay: { runs: replay.runs, bundleSha256: replay.bundleSha256 } } : {};
}

function resumePlanOptions(
  resume: PreparedExperimentRun["resume"],
):
  | { keys: ReadonlySet<string>; sourceExperimentId: string; sourceResultManifestSha256: string }
  | undefined {
  return resume
    ? {
        keys: resumeSelectionKeys(resume.selection),
        sourceExperimentId: resume.sourceExperimentId,
        sourceResultManifestSha256: resume.sourceResultManifestSha256,
      }
    : undefined;
}

/** Rendert die Prompts in-process (kein LLM, keine node_modules) und legt sie als Seed ab. */
async function seedFromDryRun(
  bundleRoot: string,
  workRoot: string,
  env: NodeJS.ProcessEnv,
  resume: PreparedExperimentRun["resume"],
  replay: LoadedReplayBundle | undefined,
  rescore: LoadedReplayBundle | undefined,
): Promise<void> {
  const dryOutput = path.join(workRoot, "seed");
  const selection = resumePlanOptions(resume);
  const exitCode = await runMigrationPlan({
    bundleRoot,
    planPath: PLAN_PATH,
    outputRoot: dryOutput,
    workRoot: path.join(workRoot, "dry-run"),
    mode: "dry-run",
    environment: env,
    ...(selection ? { resume: selection } : {}),
    ...replayPlanOptions(replay, rescore),
  });
  if (exitCode !== 0) throw new Error(`Plan-Dry-Run fehlgeschlagen: Exit ${exitCode}`);
  copyEntries(dryOutput, path.join(bundleRoot, "seed"), {
    skip: CONTROL_FILES,
    directory: linkDirectory,
    label: "Seed-Dateityp",
  });
  fs.rmSync(dryOutput, { recursive: true, force: true });
}

/**
 * Schritte a–e des Containerstarts: Config und Datensatz binden, Plan kompilieren, Seed rendern
 * und das Run-Bundle v3 versiegeln. Kein LLM, kein Prewarm — genau das, was `validate` braucht.
 */
export async function prepareExperimentRun(
  options: PrepareExperimentOptions,
): Promise<PreparedExperimentRun> {
  const env = { ...process.env, ...options.env };
  const experimentRoot = path.resolve(options.experimentRoot);
  const datasetRoot = path.resolve(options.datasetRoot);
  const workRoot = path.resolve(options.workRoot);
  const experiment = loadExperimentConfigFile(path.join(experimentRoot, EXPERIMENT_CONFIG_FILE));
  const dataset = verifyDatasetBundle(datasetRoot);
  assertExperimentBindsDataset(experiment, dataset);
  const harness = harnessIdentity(env, options.allowDirty === true);
  const createdAt = options.now ?? new Date().toISOString();

  const bundleRoot = path.join(workRoot, "bundle");
  fs.mkdirSync(workRoot, { recursive: true });
  const compiled = compileExperimentPlan({
    dataset: { root: datasetRoot, manifest: dataset },
    experiment,
    harness,
    modelParameterCatalogPath: modelParameterCatalogPath(env, options.modelParameterCatalogPath),
    bundleRoot,
    createdAt,
    progress: options.progress,
  });
  const resume = loadResumeSelection(experimentRoot, compiled, experiment.execution.repetitions);
  const replay = loadReplay(experimentRoot, experiment);
  const rescore = loadRescoreRecording(experimentRoot, experiment);
  await seedFromDryRun(bundleRoot, workRoot, env, resume, replay, rescore);

  const identity = experimentIdentity(experiment);
  const planIdentity = planIdentitySha256(compiled.plan);
  const configuration: Record<string, JsonValue> = {
    provider: experiment.treatment.provider,
    model: experiment.treatment.model,
    ...experiment.tuning,
  };
  const manifest = sealRunBundle(bundleRoot, {
    schemaVersion: RUN_BUNDLE_SCHEMA_V3,
    experimentId: compiled.experimentId,
    createdAt,
    harnessGitSha: harness.gitSha,
    operation: { kind: "migration", mode: "run", planPath: PLAN_PATH },
    execution: {
      concurrency: experiment.execution.concurrency,
      replicate: experiment.execution.repetitions,
    },
    configuration,
    seedPath: "seed",
    datasetId: dataset.datasetId,
    datasetBundleSha256: dataset.datasetBundleSha256,
    experimentConfigSha256: identity.configSha256,
    promptSha256: identity.promptSha256,
    planIdentitySha256: planIdentity,
  });
  return {
    bundleRoot,
    manifest,
    manifestSha256: hashFile(path.join(bundleRoot, "run-manifest.json")),
    contentSha256: runBundleContentSha256(manifest),
    experiment,
    datasetId: dataset.datasetId,
    datasetBundleSha256: dataset.datasetBundleSha256,
    planSha256: compiled.planSha256,
    planIdentitySha256: planIdentity,
    taskCount: compiled.taskCount,
    ...(resume ? { resume } : {}),
    ...(replay ? { replay } : {}),
    ...(rescore ? { rescore } : {}),
  };
}

export interface ExperimentPlanSummary {
  schemaVersion: "migration-plan-summary-v1";
  experimentId: string;
  planSha256: string;
  planIdentitySha256: string;
  runBundleContentSha256: string;
  taskCount: number;
  datasetId: string;
  datasetBundleSha256: string;
  experimentConfigSha256: string;
  promptSha256: string;
  harnessGitSha: string;
  execution: ExperimentConfigProfile["execution"];
  treatment: ExperimentConfigProfile["treatment"];
  tuning: ExperimentConfigProfile["tuning"];
  /** Additiv: nur im Agentenmodus (`harness.solverMode=tool-loop`). */
  solver?: ExperimentSolverSummary;
  /** Additive: only in the version strand with a harness block. */
  versionHarness?: VersionHarnessSummary;
  resume?: PreparedExperimentResume;
}

/** Effect of each set harness key on version tasks. */
export interface VersionHarnessSummary {
  /** `key=value` of the keys that act on version tasks. */
  active: string[];
  /** Keys that are accepted but do nothing in the version strand, with the reason. */
  noEffect: Array<{ key: string; value: string; reason: string }>;
  /** Set keys whose version-strand effect has not been audited. */
  unchecked: string[];
}

/** Keys audited for version tasks: they run through strand-agnostic paths of the compiler and the
 *  round loop (feedback, edit application, test runs, post-pass). */
const VERSION_ACTIVE_KEYS: ReadonlySet<string> = new Set([
  "testVisibility",
  "testfileStallTermination",
  "moduleClosureFeedback",
  "degenerationReroll",
  "repairResponseFormat",
  "typecheckScope",
  "workspaceFidelity",
  "repairContext",
  "failureContextFiles",
  "failureStackFrames",
  "stagnationTermination",
  "editErrorFeedback",
  "noEditFeedback",
  "collectionErrorLocation",
  "installedPackages",
  "testRunTimeoutMs",
  "testRunStallMs",
  "editMatching",
  "postPassWorkspace",
  "versionTypecheck",
  "versionBuild",
  "advisorModel",
  "advisorTrigger",
]);

export function versionHarnessSummary(
  experiment: ExperimentConfigProfile,
): VersionHarnessSummary | undefined {
  const harness = experiment.harness as Record<string, unknown> | undefined;
  if (!harness || migrationPromptStrand(experiment.promptProfile) !== "version") return undefined;
  const noEffectReason = (key: string): string | null => {
    if (key === "environmentStubs") {
      return "the version strand has no stub data; the environment-stub block renders empty";
    }
    if (key === "testfileStallTermination" && experiment.versionTypecheck !== "per-round") {
      return "it watches repeated pre-script diagnostics; without versionTypecheck=per-round a version round has no pre-script";
    }
    return null;
  };
  const summary: VersionHarnessSummary = { active: [], noEffect: [], unchecked: [] };
  for (const [key, value] of Object.entries(harness)) {
    if (value === undefined) continue;
    const reason = noEffectReason(key);
    if (reason) summary.noEffect.push({ key, value: String(value), reason });
    else if (VERSION_ACTIVE_KEYS.has(key)) summary.active.push(`${key}=${String(value)}`);
    else summary.unchecked.push(`${key}=${String(value)}`);
  }
  return summary;
}

export interface ExperimentSolverSummary {
  mode: "tool-loop";
  /** Höchstzahl der Modell-Turns, bei checkBudget=rounds der Prüfrunden. */
  budgetN: number;
  /** Höchstzahl der `run_tests`-Aufrufe. */
  budgetM: number;
  agentToolOutputMaxChars: number;
  /** Additiv: nur bei harness.agentCheckBudget=rounds. */
  checkBudget?: "rounds";
  maxTurns?: number;
  /** Additive: only with harness.agentFinishGuard=on. */
  finishGuard?: "on";
  /** Additive: only with harness.agentFinishTool=off. */
  finishTool?: "off";
  /** Additive: only with harness.agentTestBudget=states. */
  testBudget?: "states";
  /** Additive: only with harness.agentMissingOutputHint=always. */
  missingOutputHint?: "always";
  /** Schema-Defaults, die im Agentenmodus nicht wirken (v2: editMatching, resolutionFeedback). */
  ignored: string[];
  /** Additive: environment factors that differ from their neutral value and apply to the agent
   *  solver as to the round-based one; absent when none is set. */
  active?: string[];
}

/** The environment factors of `TOOL_LOOP_ENVIRONMENT_KEYS` that are switched on, with their value. */
function activeEnvironmentFactors(experiment: ExperimentConfigProfile): string[] {
  const neutral: Record<(typeof TOOL_LOOP_ENVIRONMENT_KEYS)[number], unknown> = {
    testRunTimeoutMs: undefined,
    testRunStallMs: undefined,
    failureStackFrames: "off",
    collectionErrorLocation: "off",
    workspaceFidelity: "off",
    installedPackages: "off",
    environmentStubs: "off",
    importExtensionRewrite: "off",
    jsxExtensionRename: "off",
    moduleClosureFeedback: "off",
  };
  return TOOL_LOOP_ENVIRONMENT_KEYS.filter((key) => experiment[key] !== neutral[key]).map(
    (key) => `${key}=${String(experiment[key])}`,
  );
}

/** Explizit gesetzte Einzelschuss-Faktoren lehnt der Loader ab; hier bleiben nur die impliziten
 *  Schema-Defaults, die der Agentenmodus neutral setzt. */
export function experimentSolverSummary(
  experiment: ExperimentConfigProfile,
): ExperimentSolverSummary | undefined {
  if (experiment.solverMode !== "tool-loop") return undefined;
  return {
    mode: "tool-loop",
    budgetN: experiment.tuning.budgetN,
    budgetM: experiment.tuning.budgetM,
    agentToolOutputMaxChars: experiment.agentToolOutputMaxChars,
    ...(experiment.agentCheckBudget === "rounds"
      ? { checkBudget: "rounds" as const, maxTurns: experiment.agentMaxTurns }
      : {}),
    ...(experiment.agentFinishGuard === "on" ? { finishGuard: "on" as const } : {}),
    ...(experiment.agentFinishTool === "off" ? { finishTool: "off" as const } : {}),
    ...(experiment.agentTestBudget === "states" ? { testBudget: "states" as const } : {}),
    ...(experiment.agentMissingOutputHint === "always"
      ? { missingOutputHint: "always" as const }
      : {}),
    ignored:
      experiment.schemaVersion === "experiment-config-v2"
        ? ["editMatching", "resolutionFeedback"]
        : [],
    ...(activeEnvironmentFactors(experiment).length
      ? { active: activeEnvironmentFactors(experiment) }
      : {}),
  };
}

export function experimentPlanSummary(prepared: PreparedExperimentRun): ExperimentPlanSummary {
  const resume = prepared.resume;
  return {
    schemaVersion: "migration-plan-summary-v1",
    experimentId: prepared.manifest.experimentId,
    planSha256: prepared.planSha256,
    planIdentitySha256: prepared.planIdentitySha256,
    runBundleContentSha256: prepared.contentSha256,
    taskCount: prepared.taskCount,
    datasetId: prepared.datasetId,
    datasetBundleSha256: prepared.datasetBundleSha256,
    experimentConfigSha256: prepared.experiment.configSha256,
    promptSha256: prepared.experiment.promptSha256,
    harnessGitSha: prepared.manifest.harnessGitSha,
    execution: prepared.experiment.execution,
    treatment: prepared.experiment.treatment,
    tuning: prepared.experiment.tuning,
    ...(experimentSolverSummary(prepared.experiment)
      ? { solver: experimentSolverSummary(prepared.experiment) }
      : {}),
    ...(versionHarnessSummary(prepared.experiment)
      ? { versionHarness: versionHarnessSummary(prepared.experiment) }
      : {}),
    ...(resume
      ? {
          resume: {
            runs: resume.runs,
            selectionSha256: resume.selectionSha256,
            sourceExperimentId: resume.sourceExperimentId,
            sourceResultManifestSha256: resume.sourceResultManifestSha256,
          },
        }
      : {}),
  };
}

/**
 * Provenienz ins Result kopieren: Plan, Tasks, Experiment-Snapshot und Run-Manifest.
 * `workspaces/` und `seed/` bleiben draußen — sie sind der Löwenanteil der Bytes und stehen
 * bereits im Datensatz-Bundle bzw. in den Ergebnisläufen.
 */
export function copyProvenanceBundle(bundleRoot: string, outputRoot: string): string {
  const target = path.join(outputRoot, "bundle");
  fs.mkdirSync(target, { recursive: true });
  for (const entry of PROVENANCE_ENTRIES) {
    const source = path.join(bundleRoot, entry);
    if (fs.existsSync(source)) linkDirectory(source, path.join(target, entry));
  }
  for (const file of PROVENANCE_FILES) {
    fs.copyFileSync(path.join(bundleRoot, file), path.join(target, file));
  }
  return hashFile(path.join(target, PLAN_PATH));
}

/**
 * Containerstart aus `experiment.json` + Datensatz-Bundle: kompilieren, versiegeln, laufen.
 * Der Host liefert kein vorbereitetes Run-Bundle mehr; die Bindung entsteht im Container.
 */
export async function runExperimentContainer(
  options: RunExperimentContainerOptions,
): Promise<number> {
  const env = { ...process.env, ...options.env };
  const outputRoot = path.resolve(options.outputRoot);
  const workRoot = path.resolve(options.workRoot);
  const concurrencyOverride = resolveConcurrencyOverride(env, options.concurrencyOverride);
  assertOutputStartsClean(outputRoot);

  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let exitCode = 0;
  let prepared: PreparedExperimentRun | null = null;
  let executionOverride: ResultExecutionOverride | undefined;
  try {
    prepared = await prepareExperimentRun(options);
    copyEntries(path.join(prepared.bundleRoot, "seed"), outputRoot, {
      skip: CONTROL_FILES,
      directory: linkDirectory,
      label: "Seed-Dateityp",
    });
    if (concurrencyOverride) {
      executionOverride = {
        concurrency: {
          configured: prepared.manifest.execution.concurrency,
          effective: concurrencyOverride.value,
          source: concurrencyOverride.source,
        },
      };
      writeJsonAtomic(path.join(outputRoot, EXECUTION_OVERRIDE_FILE), {
        schemaVersion: "execution-override-v1",
        ...executionOverride,
      });
    }
    if (prepared.experiment.execution.replay && !prepared.replay) {
      throw new Error(
        `execution.replay names bundle ${prepared.experiment.execution.replay.bundleSha256}, ` +
          `but ${EXPERIMENT_REPLAY_FILE} is missing next to the experiment configuration`,
      );
    }
    exitCode = await executeMigrationRun({
      bundleRoot: prepared.bundleRoot,
      planPath: PLAN_PATH,
      outputRoot,
      workRoot,
      mode: "run",
      env,
      lease: vllmLeaseFromEnvironment(env),
      ...(prepared.resume ? { resume: resumePlanOptions(prepared.resume) } : {}),
      ...replayPlanOptions(prepared.replay, prepared.rescore),
      ...(concurrencyOverride ? { concurrencyOverride: concurrencyOverride.value } : {}),
    });
  } catch (error) {
    exitCode = 1;
    writeJsonAtomic(path.join(outputRoot, "runner-error.json"), {
      schemaVersion: "experiment-container-error-v1",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!prepared) {
    // Ohne versiegeltes Run-Bundle gibt es keine Identität; der Fehler steht in runner-error.json.
    throw new Error("Vorbereitung des Experimentlaufs ist fehlgeschlagen");
  }
  const bundlePlanSha256 = copyProvenanceBundle(prepared.bundleRoot, outputRoot);
  const harnessEnvironment = readHarnessEnvironment(env);
  const finishedMs = Date.now();
  const result: ExperimentResultBundleManifest = {
    schemaVersion: RESULT_BUNDLE_SCHEMA_V3,
    experimentId: prepared.manifest.experimentId,
    runBundleManifestSha256: prepared.manifestSha256,
    runBundleContentSha256: prepared.contentSha256,
    operation: prepared.manifest.operation,
    execution: prepared.manifest.execution,
    configuration: prepared.manifest.configuration,
    status: exitCode === 0 ? "success" : "failed",
    exitCode,
    startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      harnessGitSha: prepared.manifest.harnessGitSha,
      sourceSha256: harnessEnvironment.sourceSha256,
      sourceDirty: harnessEnvironment.dirty,
      containerized: fs.existsSync("/.dockerenv"),
    },
    datasetId: prepared.datasetId,
    datasetBundleSha256: prepared.datasetBundleSha256,
    experimentConfigSha256: prepared.experiment.configSha256,
    promptSha256: prepared.experiment.promptSha256,
    bundlePlanSha256,
    imageDigest: harnessEnvironment.imageDigest,
    notEvaluableRuns: countNotEvaluableRuns(outputRoot),
    ...(prepared.resume
      ? {
          resume: {
            sourceExperimentId: prepared.resume.selection.sourceExperimentId,
            sourceResultManifestSha256: prepared.resume.selection.sourceResultManifestSha256,
            sourceRunBundleContentSha256: prepared.resume.selection.sourceRunBundleContentSha256,
            selectionSha256: prepared.resume.selectionSha256,
            runs: prepared.resume.selection.runs,
          },
        }
      : {}),
    ...(executionOverride ? { executionOverride } : {}),
    files: inventoryFiles(outputRoot, isResultControlFile),
  };
  finalizeResult(outputRoot, result);
  return exitCode;
}
