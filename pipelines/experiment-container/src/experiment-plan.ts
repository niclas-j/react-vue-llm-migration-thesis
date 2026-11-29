import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  LLM_SAMPLING_KEYS,
  MIGRATION_PLAN_SCHEMA,
  definedOptInTuning,
  hashFile,
  parseMigrationCorpus,
  parseMigrationPlan,
  parseMigrationSymbolInventory,
  parseMigrationTask,
  rawSymbolId,
  resolveInside,
  stableJsonSha256,
  writeJsonAtomic,
  type LlmSamplingConfig,
  type MigrationPlan,
  type MigrationPlanCell,
  type MigrationTaskStaging,
} from "../../experiment-core/src/index.js";
import type { DatasetBundleManifest } from "../../experiment-core/src/dataset-bundle.js";
import {
  assertPromptStrandMatches,
  datasetStrand,
  experimentIdentity,
  type ExperimentConfigProfile,
  type MigrationPromptProfile,
} from "../../experiment-core/src/experiment-config.js";
import {
  loadModelParameterCatalog,
  resolveModelParameters,
} from "../../experiment-core/src/model-parameter-metadata.js";
import { verifySealedSourceEligibility } from "../../harness/shared/source-eligibility.js";
import type { TestVisibility } from "../../experiment-core/src/test-visibility.js";
import {
  DEFAULT_HELPER_FILES,
  DEFAULT_JSX_EXTENSION_RENAME,
  DEFAULT_IMPORT_EXTENSION_REWRITE,
  DEFAULT_PRE_ANALYSIS,
  DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY,
  DEFAULT_REPAIR_RESPONSE_FORMAT,
  DEFAULT_SOLVER_MODE,
  DEFAULT_VERSION_TYPECHECK,
  type VersionTypecheck,
  DEFAULT_VERSION_BUILD,
  type VersionBuild,
  type RepairResponseFormat,
  type RepairContext,
  type FailureContextFiles,
  type EditErrorFeedback,
  DEFAULT_AGENT_CHECK_BUDGET,
  DEFAULT_STAGED_MAX_STAGES,
  type MigrationStrategyConfig,
} from "../../experiment-core/src/migration-strategy.js";
import type { VersionMigrationPromptTemplate } from "../../version-harness/src/migration-prompt.js";
import {
  compileFrameworkTask,
  compileVersionTask,
  safeId,
  sharedResponseFactors,
  type CompiledTask,
  type SharedResponseFactors,
} from "./task-compilers.js";

export interface CompileExperimentPlanOptions {
  /** Bereits über `verifyDatasetBundle` geprüftes Bundle; das 224-MB-Inventar wird einmal gehasht. */
  dataset: { root: string; manifest: DatasetBundleManifest };
  experiment: ExperimentConfigProfile;
  harness: { gitSha: string; dirty: boolean };
  modelParameterCatalogPath: string;
  /** Ziel des Plan-Bündelbaums (Plan, Tasks, Workspaces, Snapshots). */
  bundleRoot: string;
  /** Pflicht: die Funktion liest keine Uhr, damit derselbe Input denselben Plan ergibt. */
  createdAt: string;
  progress?: (message: string) => void;
}

export interface CompiledExperimentPlan {
  plan: MigrationPlan;
  planPath: string;
  planSha256: string;
  experimentId: string;
  taskCount: number;
  taskIds: string[];
}

const EXPERIMENT_SNAPSHOT_ROOT = "experiment";
const CONFIG_SNAPSHOT_PATH = `${EXPERIMENT_SNAPSHOT_ROOT}/experiment.json`;
const PROMPT_SNAPSHOT_PATH = `${EXPERIMENT_SNAPSHOT_ROOT}/prompt.json`;

/** Sampling-Felder wandern nur in die Zelle, wenn die Konfiguration sie trägt; sonst bleibt der
 *  Plan byteidentisch zu bisherigen Plänen. */
function definedSamplingCellFields(
  tuning: ExperimentConfigProfile["tuning"],
): Partial<Pick<MigrationPlanCell["configuration"], keyof LlmSamplingConfig>> {
  return Object.fromEntries(
    LLM_SAMPLING_KEYS.filter((key) => tuning[key] !== undefined).map((key) => [key, tuning[key]]),
  );
}

function treatmentCell(options: {
  experimentId: string;
  datasetId: string;
  experiment: ExperimentConfigProfile;
  modelParameterCatalogPath: string;
}): MigrationPlan["cells"] {
  const { experiment } = options;
  const catalog = loadModelParameterCatalog(options.modelParameterCatalogPath);
  return [
    {
      id: "treatment",
      experimentId: options.experimentId,
      title: `${experiment.treatment.provider}/${experiment.treatment.model}`,
      description: `Treatment in Experiment ${options.experimentId} auf Datensatz ${options.datasetId}`,
      tags: ["migration-lifecycle-v2", `dataset:${options.datasetId}`],
      promptPrefix: null,
      configuration: {
        provider: experiment.treatment.provider,
        model: experiment.treatment.model,
        modelParameters: resolveModelParameters(catalog, experiment.treatment.model),
        temperature: experiment.tuning.temperature,
        maxOutputTokens: experiment.tuning.maxOutputTokens,
        thinking: experiment.tuning.thinking,
        reasoningEffort: experiment.tuning.reasoningEffort,
        ...(experiment.tuning.reasoningMaxTokens === undefined
          ? {}
          : { reasoningMaxTokens: experiment.tuning.reasoningMaxTokens }),
        ...definedOptInTuning(experiment.tuning),
        budgetN: experiment.tuning.budgetN,
        budgetM: experiment.tuning.budgetM,
        ...definedSamplingCellFields(experiment.tuning),
        requestTimeoutMs: experiment.execution.requestTimeoutMs,
        llmMaxAttempts: experiment.execution.llmMaxAttempts,
        llmBackoffBaseMs: experiment.execution.llmBackoffBaseMs,
        ...(experiment.execution.llmBackoffMaxMs === undefined
          ? {}
          : { llmBackoffMaxMs: experiment.execution.llmBackoffMaxMs }),
        ...(experiment.execution.llmRetryMaxWaitMs === undefined
          ? {}
          : { llmRetryMaxWaitMs: experiment.execution.llmRetryMaxWaitMs }),
        ...(experiment.execution.llmBackoffJitter === undefined
          ? {}
          : { llmBackoffJitter: experiment.execution.llmBackoffJitter }),
        promptName: experiment.promptProfile.name,
        promptDefinitionSha256: experiment.promptSha256,
        experimentConfigName: experiment.name,
        experimentConfigSha256: experiment.configSha256,
        testVisibility: experiment.testVisibility,
        // Additiv: Pläne im Einzeldurchgang bleiben byteidentisch zu bisherigen Plänen.
        ...(experiment.migrationStrategy === "staged"
          ? {
              migrationStrategy: experiment.migrationStrategy,
              ...(experiment.stagedMaxStages === DEFAULT_STAGED_MAX_STAGES
                ? {}
                : { stagedMaxStages: experiment.stagedMaxStages }),
              ...(experiment.stagedRepairContext === "none"
                ? {}
                : { stagedRepairContext: experiment.stagedRepairContext }),
            }
          : {}),
        ...(experiment.importExtensionRewrite === "off"
          ? {}
          : { importExtensionRewrite: experiment.importExtensionRewrite }),
        ...(experiment.editMatching === "exact" ? {} : { editMatching: experiment.editMatching }),
        ...(experiment.degenerationReroll === "off"
          ? {}
          : { degenerationReroll: experiment.degenerationReroll }),
        ...(experiment.staticErrorScope === "full"
          ? {}
          : { staticErrorScope: experiment.staticErrorScope }),
        ...(experiment.testfileStallTermination === "off"
          ? {}
          : { testfileStallTermination: experiment.testfileStallTermination }),
        ...(experiment.moduleClosureFeedback === "off"
          ? {}
          : { moduleClosureFeedback: experiment.moduleClosureFeedback }),
        ...(experiment.postPassWorkspace === "shared"
          ? {}
          : { postPassWorkspace: experiment.postPassWorkspace }),
        ...(experiment.closureImportContext === "off"
          ? {}
          : { closureImportContext: experiment.closureImportContext }),
        ...(experiment.snapshotFeedback === "message"
          ? {}
          : { snapshotFeedback: experiment.snapshotFeedback }),
        ...(experiment.resolutionFeedback === "off"
          ? {}
          : { resolutionFeedback: experiment.resolutionFeedback }),
        ...(experiment.dependencyInterfaceFeedback === "off"
          ? {}
          : { dependencyInterfaceFeedback: experiment.dependencyInterfaceFeedback }),
        ...(experiment.typecheckScope === "all"
          ? {}
          : { typecheckScope: experiment.typecheckScope }),
        ...(experiment.workspaceFidelity === "off"
          ? {}
          : { workspaceFidelity: experiment.workspaceFidelity }),
        ...(experiment.jsxExtensionRename === "off"
          ? {}
          : { jsxExtensionRename: experiment.jsxExtensionRename }),
        ...(experiment.helperFiles === "off" ? {} : { helperFiles: experiment.helperFiles }),
        ...(experiment.repairResponseFormat === DEFAULT_REPAIR_RESPONSE_FORMAT
          ? {}
          : { repairResponseFormat: experiment.repairResponseFormat }),
        ...(experiment.preAnalysis === "off"
          ? {}
          : {
              preAnalysis: experiment.preAnalysis,
              ...(experiment.preAnalysisTestVisibility === "none"
                ? {}
                : { preAnalysisTestVisibility: experiment.preAnalysisTestVisibility }),
            }),
        ...(experiment.solverMode === DEFAULT_SOLVER_MODE
          ? {}
          : {
              solverMode: experiment.solverMode,
              agentToolOutputMaxChars: experiment.agentToolOutputMaxChars,
              ...(experiment.agentCheckBudget === DEFAULT_AGENT_CHECK_BUDGET
                ? {}
                : {
                    agentCheckBudget: experiment.agentCheckBudget,
                    agentMaxTurns: experiment.agentMaxTurns,
                  }),
              ...(experiment.agentFinishGuard === "off"
                ? {}
                : { agentFinishGuard: experiment.agentFinishGuard }),
              ...(experiment.agentFinishTool === "on"
                ? {}
                : { agentFinishTool: experiment.agentFinishTool }),
              ...(experiment.agentTestBudget === "runs"
                ? {}
                : { agentTestBudget: experiment.agentTestBudget }),
              ...(experiment.agentMissingOutputHint === "green"
                ? {}
                : { agentMissingOutputHint: experiment.agentMissingOutputHint }),
            }),
        ...(experiment.repairContext === "stateless"
          ? {}
          : { repairContext: experiment.repairContext }),
        ...(experiment.failureContextFiles === "off"
          ? {}
          : { failureContextFiles: experiment.failureContextFiles }),
        ...(experiment.failureStackFrames === "off"
          ? {}
          : { failureStackFrames: experiment.failureStackFrames }),
        ...(experiment.stagnationTermination === "on"
          ? {}
          : { stagnationTermination: experiment.stagnationTermination }),
        ...(experiment.editErrorFeedback === "minimal"
          ? {}
          : { editErrorFeedback: experiment.editErrorFeedback }),
        ...(experiment.noEditFeedback === "off"
          ? {}
          : { noEditFeedback: experiment.noEditFeedback }),
        ...(experiment.collectionErrorLocation === "off"
          ? {}
          : { collectionErrorLocation: experiment.collectionErrorLocation }),
        ...(experiment.installedPackages === "off"
          ? {}
          : { installedPackages: experiment.installedPackages }),
        ...(experiment.environmentStubs === "off"
          ? {}
          : { environmentStubs: experiment.environmentStubs }),
        ...(experiment.testRunTimeoutMs === undefined
          ? {}
          : { testRunTimeoutMs: experiment.testRunTimeoutMs }),
        ...(experiment.testRunStallMs === undefined
          ? {}
          : { testRunStallMs: experiment.testRunStallMs }),
        ...(experiment.advisorModel === undefined ? {} : { advisorModel: experiment.advisorModel }),
        ...(experiment.advisorTrigger === undefined
          ? {}
          : { advisorTrigger: experiment.advisorTrigger }),
        ...(experiment.versionTypecheck === undefined ||
        experiment.versionTypecheck === DEFAULT_VERSION_TYPECHECK
          ? {}
          : { versionTypecheck: experiment.versionTypecheck }),
        ...(experiment.versionBuild === undefined ||
        experiment.versionBuild === DEFAULT_VERSION_BUILD
          ? {}
          : { versionBuild: experiment.versionBuild }),
      },
    },
  ];
}

function snapshotExperiment(bundleRoot: string, experiment: ExperimentConfigProfile): void {
  const configTarget = path.join(bundleRoot, CONFIG_SNAPSHOT_PATH);
  const promptTarget = path.join(bundleRoot, PROMPT_SNAPSHOT_PATH);
  mkdirSync(path.dirname(configTarget), { recursive: true });
  copyFileSync(experiment.sourcePath, configTarget);
  copyFileSync(experiment.promptProfile.sourcePath, promptTarget);
  if (hashFile(configTarget) !== experiment.configSha256) {
    throw new Error("Experimentkonfiguration wurde beim Kopieren in das Plan-Bündel verändert");
  }
  if (hashFile(promptTarget) !== experiment.promptSha256) {
    throw new Error("Promptprofil wurde beim Kopieren in das Plan-Bündel verändert");
  }
}

function compileFrameworkTasks(options: {
  bundleRoot: string;
  datasetBundleRoot: string;
  manifest: DatasetBundleManifest;
  symbolIds: readonly string[];
  promptProfile: MigrationPromptProfile;
  strategy: MigrationStrategyConfig;
  testVisibility: TestVisibility;
  progress: (message: string) => void;
}): CompiledTask[] {
  const bySymbol = new Map(options.manifest.seals.map((seal) => [seal.symbolId, seal]));
  return options.symbolIds.map((symbolId, index) => {
    const seal = bySymbol.get(symbolId);
    if (!seal) throw new Error(`Datensatz-Bundle ohne versiegeltes Bündel für ${symbolId}`);
    const sealedDir = resolveInside(options.datasetBundleRoot, seal.path, "Datensatz-Bundle");
    // Dieselbe Eignungsbindung, die migration/run.ts vor jedem Einzellauf prüft.
    verifySealedSourceEligibility(sealedDir);
    const task = compileFrameworkTask({
      sealedDir,
      bundleRoot: options.bundleRoot,
      promptTemplate: options.promptProfile,
      migrationStrategy: options.strategy.migrationStrategy,
      stagedMaxStages: options.strategy.stagedMaxStages,
      ...(options.strategy.migrationStrategy === "staged"
        ? { stagedRepairContext: options.strategy.stagedRepairContext }
        : {}),
      importExtensionRewrite: options.strategy.importExtensionRewrite,
      ...sharedResponseFactors(options.strategy),
      jsxExtensionRename: options.strategy.jsxExtensionRename,
      helperFiles: options.strategy.helperFiles,
      repairResponseFormat: options.strategy.repairResponseFormat,
      preAnalysis: options.strategy.preAnalysis,
      preAnalysisTestVisibility: options.strategy.preAnalysisTestVisibility,
      testVisibility: options.testVisibility,
      solverMode: options.strategy.solverMode,
      agentToolOutputMaxChars: options.strategy.agentToolOutputMaxChars,
      agentCheckBudget: options.strategy.agentCheckBudget,
      agentMaxTurns: options.strategy.agentMaxTurns,
      agentFinishGuard: options.strategy.agentFinishGuard,
      agentFinishTool: options.strategy.agentFinishTool,
      agentTestBudget: options.strategy.agentTestBudget,
      agentMissingOutputHint: options.strategy.agentMissingOutputHint,
      repairContext: options.strategy.repairContext,
      failureContextFiles: options.strategy.failureContextFiles,
      editErrorFeedback: options.strategy.editErrorFeedback,
      ...(options.strategy.advisorModel === undefined
        ? {}
        : { advisorModel: options.strategy.advisorModel }),
      ...(options.strategy.advisorTrigger === undefined
        ? {}
        : { advisorTrigger: options.strategy.advisorTrigger }),
      ...(options.strategy.migrationStrategy === "staged" &&
      options.promptProfile.stagedInitial !== undefined
        ? { stagedInitialTemplate: options.promptProfile.stagedInitial }
        : {}),
    });
    options.progress(`[plan] Tasks ${index + 1}/${options.symbolIds.length}: ${seal.sealId}`);
    return task;
  });
}

export function compileVersionTasks(options: {
  bundleRoot: string;
  datasetBundleRoot: string;
  manifest: DatasetBundleManifest;
  entries: ReadonlyArray<{ datasetId: string; repository: string; rawSymbolId: string }>;
  promptProfile: VersionMigrationPromptTemplate;
  testVisibility: TestVisibility;
  factors: Readonly<SharedResponseFactors>;
  versionTypecheck?: VersionTypecheck;
  versionBuild?: VersionBuild;
  /** Conversation repair; absent = the compiler defaults (stateless full-file v1 behaviour). */
  repair?: {
    repairResponseFormat: RepairResponseFormat;
    repairContext: RepairContext;
    failureContextFiles: FailureContextFiles;
    editErrorFeedback: EditErrorFeedback;
  };
  advisorModel?: string;
  advisorTrigger?: number;
  progress: (message: string) => void;
}): CompiledTask[] {
  const documents = new Map<string, Map<string, any>>();
  const source = {
    kind: "dataset-bundle",
    root: options.datasetBundleRoot,
    manifest: options.manifest,
  } as const;
  return options.entries.map((entry, index) => {
    let bySymbol = documents.get(entry.datasetId);
    if (!bySymbol) {
      const corpus = options.manifest.versionCorpora.find(
        (candidate) => candidate.datasetId === entry.datasetId,
      );
      if (!corpus) throw new Error(`Datensatz-Bundle ohne Versionskorpus ${entry.datasetId}`);
      const corpusPath = resolveInside(options.datasetBundleRoot, corpus.path, "Datensatz-Bundle");
      const document = JSON.parse(readFileSync(corpusPath, "utf8")) as Record<string, any>;
      bySymbol = new Map<string, any>();
      for (const candidate of (document.symbols ?? []) as any[]) {
        const key = `${candidate.repo} ${candidate.symbolId}`;
        if (!bySymbol.has(key)) bySymbol.set(key, candidate);
      }
      documents.set(entry.datasetId, bySymbol);
    }
    const original = bySymbol.get(`${entry.repository} ${entry.rawSymbolId}`);
    if (!original) {
      throw new Error(`${entry.repository} :: ${entry.rawSymbolId} fehlt im Versionskorpus`);
    }
    const task = compileVersionTask({
      task: original,
      bundleRoot: options.bundleRoot,
      source,
      promptTemplate: options.promptProfile,
      testVisibility: options.testVisibility,
      ...(options.versionTypecheck === undefined
        ? {}
        : { versionTypecheck: options.versionTypecheck }),
      ...(options.versionBuild === undefined ? {} : { versionBuild: options.versionBuild }),
      ...options.repair,
      ...options.factors,
      ...(options.advisorModel === undefined ? {} : { advisorModel: options.advisorModel }),
      ...(options.advisorTrigger === undefined ? {} : { advisorTrigger: options.advisorTrigger }),
    });
    options.progress(
      `[plan] Tasks ${index + 1}/${options.entries.length}: ${entry.repository} · ${entry.rawSymbolId}`,
    );
    return task;
  });
}

/** Im Framework-Strang ersetzt `tests-only` die Entry-Quelle in Initial- und Reparaturvorlagen. Ohne
 *  die Zieltests in den Reparaturrunden sähe das Modell dort weder Quelle noch Spezifikation. */
function assertFrameworkTestsOnlyPrompt(experiment: ExperimentConfigProfile): void {
  if (experiment.testVisibility !== "tests-only") return;
  for (const field of ["retryStatic", "retryAssertion"] as const) {
    if (experiment.promptProfile[field].includes("{{VISIBLE_TESTS_BLOCK}}")) continue;
    throw new Error(
      `harness.testVisibility=tests-only benötigt im Framework-Strang den Platzhalter {{VISIBLE_TESTS_BLOCK}} im ${field}-Template des Promptprofils ${experiment.promptProfile.name}`,
    );
  }
}

/** Nur der Framework-Compiler baut diese Faktoren in die task.json ein. Ohne den Abbruch würde
 *  ein Versionslauf sie still ignorieren und als Zelle mit Faktor protokolliert werden. */
function assertVersionStrandFactors(experiment: ExperimentConfigProfile): void {
  const nurFramework: ReadonlyArray<[string, string, string]> = [
    ["importExtensionRewrite", experiment.importExtensionRewrite, DEFAULT_IMPORT_EXTENSION_REWRITE],
    ["jsxExtensionRename", experiment.jsxExtensionRename, DEFAULT_JSX_EXTENSION_RENAME],
    ["helperFiles", experiment.helperFiles, DEFAULT_HELPER_FILES],
    ["preAnalysis", experiment.preAnalysis, DEFAULT_PRE_ANALYSIS],
    [
      "preAnalysisTestVisibility",
      experiment.preAnalysisTestVisibility,
      DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY,
    ],
    ["solverMode", experiment.solverMode, DEFAULT_SOLVER_MODE],
  ];
  for (const [name, value, standard] of nurFramework) {
    if (value === standard) continue;
    throw new Error(`harness.${name}=${value} wird im Versionsstrang nicht unterstützt`);
  }
}

/** Einzige Stelle, an der `experiment.json` gegen das Datensatz-Bundle gebunden wird. */
/** Distribution of the stage counts over the tasks and the median number of files per stage. */
export function stagePlanSummary(
  plans: ReadonlyArray<Pick<MigrationTaskStaging, "stages">>,
): string {
  const counts = new Map<number, number>();
  for (const plan of plans) {
    counts.set(plan.stages.length, (counts.get(plan.stages.length) ?? 0) + 1);
  }
  const sizes = plans
    .flatMap((plan) => plan.stages.map((stage) => stage.files.length))
    .sort((left, right) => left - right);
  const middle = Math.floor(sizes.length / 2);
  const median =
    sizes.length === 0
      ? 0
      : sizes.length % 2
        ? sizes[middle]
        : (sizes[middle - 1] + sizes[middle]) / 2;
  const distribution = [...counts]
    .sort(([left], [right]) => left - right)
    .map(([stages, tasks]) => `${stages}×${tasks}`)
    .join(", ");
  return `stages: ${distribution} · median files per stage: ${median}`;
}

export function assertExperimentBindsDataset(
  experiment: ExperimentConfigProfile,
  manifest: DatasetBundleManifest,
): void {
  if (experiment.dataset.id !== manifest.datasetId) {
    throw new Error(
      `Experiment bindet Datensatz ${experiment.dataset.id}, das Bundle enthält ${manifest.datasetId}`,
    );
  }
  if (
    experiment.dataset.bundleSha256 !== null &&
    experiment.dataset.bundleSha256 !== manifest.datasetBundleSha256
  ) {
    throw new Error(
      `dataset.bundleSha256 passt nicht zum Datensatz-Bundle: erwartet ${experiment.dataset.bundleSha256}, gelesen ${manifest.datasetBundleSha256}`,
    );
  }
}

interface TaskSubsetCandidate<T> {
  taskId: string;
  entry: T;
}

function assertTaskIds<T>(
  candidates: ReadonlyArray<TaskSubsetCandidate<T>>,
  taskIds: readonly string[],
  feld: string,
): void {
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    counts.set(candidate.taskId, (counts.get(candidate.taskId) ?? 0) + 1);
  }
  const unbekannt = taskIds.filter((taskId) => !counts.has(taskId));
  if (unbekannt.length) throw new Error(`${feld}: unbekannte Task-IDs: ${unbekannt.join(", ")}`);
  const mehrdeutig = taskIds.filter((taskId) => (counts.get(taskId) ?? 0) > 1);
  if (mehrdeutig.length) throw new Error(`${feld}: mehrdeutige Task-IDs: ${mehrdeutig.join(", ")}`);
}

/**
 * Filtert die Korpusauswahl auf `execution.taskSubset`. Rein, damit die Zuordnung Task-ID →
 * Korpuseintrag ohne Kompilieren (und damit ohne Staging der ausgeschlossenen Workspaces) prüfbar
 * bleibt. Die Reihenfolge ist die des Korpus, nicht die des Subsets.
 */
export function selectTaskSubset<T>(
  candidates: ReadonlyArray<TaskSubsetCandidate<T>>,
  subset: readonly string[],
): T[] {
  assertTaskIds(candidates, subset, "execution.taskSubset");
  const gewuenscht = new Set(subset);
  return candidates.filter((candidate) => gewuenscht.has(candidate.taskId)).map((c) => c.entry);
}

/**
 * Spiegelbild von `selectTaskSubset`: nimmt die genannten Task-IDs aus der Korpusauswahl heraus.
 * Gleiche Strenge, damit ein Tippfehler in `execution.excludedTasks` nicht stillschweigend einen
 * vollen Lauf kostet.
 */
export function excludeTasks<T>(
  candidates: ReadonlyArray<TaskSubsetCandidate<T>>,
  excluded: readonly string[],
): T[] {
  assertTaskIds(candidates, excluded, "execution.excludedTasks");
  const unerwuenscht = new Set(excluded);
  return candidates.filter((candidate) => !unerwuenscht.has(candidate.taskId)).map((c) => c.entry);
}

/** Dieselbe Ableitung wie in `compileFrameworkTask` — nur ohne den Bündelbau. */
function frameworkTaskId(sealedDir: string): string {
  const freezePath = path.join(sealedDir, "freeze.json");
  if (!existsSync(freezePath)) throw new Error(`freeze.json fehlt: ${sealedDir}`);
  const freeze = JSON.parse(readFileSync(freezePath, "utf8"));
  return safeId(freeze.sealId ?? path.basename(sealedDir));
}

/**
 * Kompiliert einen vollständigen Plan-Bündelbaum allein aus Datensatz-Bundle und `experiment.json`.
 * Kein git, kein npm, kein Netz, keine Datenwurzel — genau der Vertrag, den der Container braucht.
 * Die Dependency-Inputs bleiben im Datensatz-Bundle; der Plan referenziert sie nur.
 */
export function compileExperimentPlan(
  options: CompileExperimentPlanOptions,
): CompiledExperimentPlan {
  const progress = options.progress ?? ((message: string) => console.error(message));
  const datasetBundleRoot = path.resolve(options.dataset.root);
  const manifest = options.dataset.manifest;
  const experiment = options.experiment;
  assertExperimentBindsDataset(experiment, manifest);

  const bundlePath = (relative: string): string =>
    resolveInside(datasetBundleRoot, relative, "Datensatz-Bundle");
  const corpus = parseMigrationCorpus(
    JSON.parse(readFileSync(bundlePath(manifest.corpus.corpusPath), "utf8")),
  );
  const inventory = parseMigrationSymbolInventory(
    JSON.parse(readFileSync(bundlePath(manifest.corpus.inventoryPath), "utf8")),
  );
  const corpusSha256 = stableJsonSha256(corpus);
  if (corpusSha256 !== manifest.corpus.corpusSha256) {
    throw new Error(`Korpus weicht vom Bundle-Manifest ab: ${corpusSha256}`);
  }

  const strand = datasetStrand(corpus);
  if (strand !== "framework" && experiment.migrationStrategy === "staged") {
    throw new Error(
      "harness.migrationStrategy=staged is only available for the framework migration",
    );
  }
  if (strand === "framework") assertFrameworkTestsOnlyPrompt(experiment);
  if (strand !== "framework") assertVersionStrandFactors(experiment);
  assertPromptStrandMatches(
    experiment.promptProfile,
    strand,
    corpus.selected.map((selected) => selected.direction),
  );
  const experimentId = experimentIdentity(experiment).experimentId;

  const bySymbol = new Map(inventory.symbols.map((symbol) => [symbol.symbolId, symbol]));
  const sealById = new Map(manifest.seals.map((seal) => [seal.symbolId, seal]));
  const versionEntry = (symbolId: string) => {
    const symbol = bySymbol.get(symbolId);
    if (!symbol) throw new Error(`Korpus-Symbol fehlt im Inventar: ${symbolId}`);
    return { repository: symbol.identity.repository, rawSymbolId: rawSymbolId(symbol) };
  };
  const subset = experiment.execution.taskSubset;
  const excluded = experiment.execution.excludedTasks;
  const ungefiltert = subset === undefined && excluded === undefined;
  let kandidaten = ungefiltert
    ? []
    : corpus.selected.map((entry) => {
        if (strand !== "framework") {
          const { repository, rawSymbolId: raw } = versionEntry(entry.symbolId);
          return { taskId: safeId(`${repository}__${raw}`), entry };
        }
        const seal = sealById.get(entry.symbolId);
        if (!seal) {
          throw new Error(`Datensatz-Bundle ohne versiegeltes Bündel für ${entry.symbolId}`);
        }
        const sealedDir = resolveInside(datasetBundleRoot, seal.path, "Datensatz-Bundle");
        return { taskId: frameworkTaskId(sealedDir), entry };
      });
  const alsKandidaten = (liste: typeof kandidaten) =>
    liste.map((kandidat) => ({ taskId: kandidat.taskId, entry: kandidat }));
  if (subset !== undefined) kandidaten = selectTaskSubset(alsKandidaten(kandidaten), subset);
  if (excluded !== undefined) {
    kandidaten = excludeTasks(alsKandidaten(kandidaten), excluded);
    if (kandidaten.length === 0) {
      throw new Error("execution.excludedTasks schließt alle Tasks des Experiments aus");
    }
  }
  const selected = ungefiltert ? corpus.selected : kandidaten.map((kandidat) => kandidat.entry);
  const auswahlNotiz = [
    ...(subset === undefined ? [] : ["Subset"]),
    ...(excluded === undefined ? [] : [`${excluded.length} ausgeschlossen`]),
  ].join(", ");
  progress(
    `[plan] Experiment ${experimentId} auf ${manifest.datasetId}: ${
      ungefiltert
        ? `${selected.length} Tasks (${strand})`
        : `${selected.length} von ${corpus.selected.length} Tasks (${auswahlNotiz}, ${strand})`
    }`,
  );

  const bundleRoot = path.resolve(options.bundleRoot);
  mkdirSync(bundleRoot, { recursive: true });
  snapshotExperiment(bundleRoot, experiment);

  const compiled =
    strand === "framework"
      ? compileFrameworkTasks({
          bundleRoot,
          datasetBundleRoot,
          manifest,
          symbolIds: selected.map((entry) => entry.symbolId),
          promptProfile: experiment.promptProfile,
          strategy: {
            migrationStrategy: experiment.migrationStrategy,
            stagedMaxStages: experiment.stagedMaxStages,
            stagedRepairContext: experiment.stagedRepairContext,
            importExtensionRewrite: experiment.importExtensionRewrite,
            editMatching: experiment.editMatching,
            degenerationReroll: experiment.degenerationReroll,
            staticErrorScope: experiment.staticErrorScope,
            testfileStallTermination: experiment.testfileStallTermination,
            moduleClosureFeedback: experiment.moduleClosureFeedback,
            postPassWorkspace: experiment.postPassWorkspace,
            closureImportContext: experiment.closureImportContext,
            snapshotFeedback: experiment.snapshotFeedback,
            resolutionFeedback: experiment.resolutionFeedback,
            dependencyInterfaceFeedback: experiment.dependencyInterfaceFeedback,
            typecheckScope: experiment.typecheckScope,
            workspaceFidelity: experiment.workspaceFidelity,
            jsxExtensionRename: experiment.jsxExtensionRename,
            helperFiles: experiment.helperFiles,
            repairResponseFormat: experiment.repairResponseFormat,
            preAnalysis: experiment.preAnalysis,
            preAnalysisTestVisibility: experiment.preAnalysisTestVisibility,
            solverMode: experiment.solverMode,
            agentToolOutputMaxChars: experiment.agentToolOutputMaxChars,
            agentCheckBudget: experiment.agentCheckBudget,
            agentMaxTurns: experiment.agentMaxTurns,
            agentFinishGuard: experiment.agentFinishGuard,
            agentFinishTool: experiment.agentFinishTool,
            agentTestBudget: experiment.agentTestBudget,
            agentMissingOutputHint: experiment.agentMissingOutputHint,
            repairContext: experiment.repairContext,
            failureContextFiles: experiment.failureContextFiles,
            failureStackFrames: experiment.failureStackFrames,
            stagnationTermination: experiment.stagnationTermination,
            editErrorFeedback: experiment.editErrorFeedback,
            noEditFeedback: experiment.noEditFeedback,
            collectionErrorLocation: experiment.collectionErrorLocation,
            installedPackages: experiment.installedPackages,
            environmentStubs: experiment.environmentStubs,
            ...(experiment.testRunTimeoutMs === undefined
              ? {}
              : { testRunTimeoutMs: experiment.testRunTimeoutMs }),
            ...(experiment.testRunStallMs === undefined
              ? {}
              : { testRunStallMs: experiment.testRunStallMs }),
            ...(experiment.advisorModel === undefined
              ? {}
              : { advisorModel: experiment.advisorModel }),
            ...(experiment.advisorTrigger === undefined
              ? {}
              : { advisorTrigger: experiment.advisorTrigger }),
          },
          testVisibility: experiment.testVisibility,
          progress,
        })
      : compileVersionTasks({
          bundleRoot,
          datasetBundleRoot,
          manifest,
          entries: selected.map((entry) => ({
            datasetId: entry.datasetId,
            ...versionEntry(entry.symbolId),
          })),
          promptProfile: experiment.promptProfile as VersionMigrationPromptTemplate,
          testVisibility: experiment.testVisibility,
          factors: sharedResponseFactors(experiment),
          ...(experiment.versionTypecheck === undefined
            ? {}
            : { versionTypecheck: experiment.versionTypecheck }),
          ...(experiment.versionBuild === undefined
            ? {}
            : { versionBuild: experiment.versionBuild }),
          repair: {
            repairResponseFormat: experiment.repairResponseFormat,
            repairContext: experiment.repairContext,
            failureContextFiles: experiment.failureContextFiles,
            editErrorFeedback: experiment.editErrorFeedback,
          },
          ...(experiment.advisorModel === undefined
            ? {}
            : { advisorModel: experiment.advisorModel }),
          ...(experiment.advisorTrigger === undefined
            ? {}
            : { advisorTrigger: experiment.advisorTrigger }),
          progress,
        });

  if (experiment.migrationStrategy === "staged") {
    progress(
      `[plan] ${stagePlanSummary(
        compiled.map(
          (task) =>
            parseMigrationTask(
              JSON.parse(readFileSync(path.join(bundleRoot, task.taskPath), "utf8")),
            ).staging!,
        ),
      )}`,
    );
  }

  const plan = parseMigrationPlan({
    schemaVersion: MIGRATION_PLAN_SCHEMA,
    matrixId: experimentId,
    createdAt: options.createdAt,
    execution: {
      repetitions: experiment.execution.repetitions,
      concurrency: experiment.execution.concurrency,
      ordering: experiment.execution.ordering,
      seed: experiment.execution.seed,
      stopOnFailure: experiment.execution.stopOnFailure,
      ...(experiment.execution.scheduling === undefined
        ? {}
        : { scheduling: experiment.execution.scheduling }),
    },
    tasks: compiled.map((task) => ({ taskPath: task.taskPath })),
    cells: treatmentCell({
      experimentId,
      datasetId: manifest.datasetId,
      experiment,
      modelParameterCatalogPath: options.modelParameterCatalogPath,
    }),
    provenance: {
      lifecycle: "migration-lifecycle-v2",
      datasetId: manifest.datasetId,
      datasetBundleSha256: manifest.datasetBundleSha256,
      corpusSha256,
      inventorySha256: manifest.corpus.inventorySha256,
      registrySha256: manifest.corpus.registrySha256,
      directions: corpus.directions,
      // Die Dependency-Inputs werden nicht neu gestaged; der Lauf liest sie aus dem Datensatz-Bundle.
      dependencyInputsSource: "dataset-bundle",
      dependencyInputsPath: manifest.dependencyInputs.path,
      dependencyInputsSha256: manifest.dependencyInputs.evidenceSha256,
      prompt: {
        name: experiment.promptProfile.name,
        description: experiment.promptProfile.description,
        snapshotPath: PROMPT_SNAPSHOT_PATH,
      },
      experimentConfig: {
        name: experiment.name,
        description: experiment.description,
        snapshotPath: CONFIG_SNAPSHOT_PATH,
      },
      experimentConfigSha256: experiment.configSha256,
      promptSha256: experiment.promptSha256,
      harnessGitSha: options.harness.gitSha,
      harnessGitDirtyAtPlan: options.harness.dirty,
      compiledAt: options.createdAt,
    },
  });
  const planPath = path.join(bundleRoot, "migration-plan.json");
  if (existsSync(planPath)) throw new Error(`Plan existiert bereits: ${planPath}`);
  writeJsonAtomic(planPath, plan);
  progress(`[plan] Fertig: ${compiled.length} Tasks in ${bundleRoot}`);
  return {
    plan,
    planPath,
    planSha256: stableJsonSha256(plan),
    experimentId,
    taskCount: compiled.length,
    taskIds: compiled.map((task) => task.taskId),
  };
}
