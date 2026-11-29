import * as fs from "node:fs";
import { resolveInside } from "./fs.js";
import { fatalErrorExcerpt } from "./error-excerpt.js";
import {
  assertExactKeys,
  boolean,
  enumValue,
  integer,
  record,
  relativePath as safeRelativePath,
  string,
  stringList,
  jsonValue,
  type JsonValue,
} from "./schema.js";
import { LLM_RUN_CONFIG_KEYS, validateLlmRunConfig, type LlmRunConfig } from "./config.js";
import {
  type ChatTemplateReasoningEffort,
  type LlmBackoffJitter,
  type OpenRouterProviderRouting,
  type ProviderId,
  type ReasoningEffort,
  type ReasoningMode,
} from "./llm.js";
import { SYMBOL_STAGES, type SymbolStage } from "./symbol-stage.js";
import type { TestVisibility } from "./test-visibility.js";
import {
  DEFAULT_DEGENERATION_REROLL,
  DEFAULT_EDIT_MATCHING,
  DEFAULT_IMPORT_EXTENSION_REWRITE,
  DEFAULT_HELPER_FILES,
  DEFAULT_JSX_EXTENSION_RENAME,
  DEFAULT_MODULE_CLOSURE_FEEDBACK,
  DEFAULT_POST_PASS_WORKSPACE,
  DEFAULT_CLOSURE_IMPORT_CONTEXT,
  DEFAULT_SNAPSHOT_FEEDBACK,
  DEFAULT_RESOLUTION_FEEDBACK,
  DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK,
  DEFAULT_PRE_ANALYSIS,
  DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY,
  DEFAULT_REPAIR_RESPONSE_FORMAT,
  DEFAULT_STATIC_ERROR_SCOPE,
  DEFAULT_TESTFILE_STALL_TERMINATION,
  DEFAULT_TYPECHECK_SCOPE,
  DEFAULT_WORKSPACE_FIDELITY,
  DEGENERATION_REROLLS,
  EDIT_MATCHINGS,
  IMPORT_EXTENSION_REWRITES,
  HELPER_FILES,
  JSX_EXTENSION_RENAMES,
  MODULE_CLOSURE_FEEDBACKS,
  POST_PASS_WORKSPACES,
  CLOSURE_IMPORT_CONTEXTS,
  SNAPSHOT_FEEDBACKS,
  RESOLUTION_FEEDBACKS,
  DEPENDENCY_INTERFACE_FEEDBACKS,
  PRE_ANALYSES,
  PRE_ANALYSIS_TEST_VISIBILITIES,
  REPAIR_RESPONSE_FORMATS,
  STATIC_ERROR_SCOPES,
  TESTFILE_STALL_TERMINATIONS,
  SOLVER_MODES,
  DEFAULT_SOLVER_MODE,
  DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS,
  AGENT_CHECK_BUDGETS,
  AGENT_FINISH_GUARDS,
  AGENT_FINISH_TOOLS,
  AGENT_TEST_BUDGETS,
  AGENT_MISSING_OUTPUT_HINTS,
  DEFAULT_AGENT_CHECK_BUDGET,
  DEFAULT_AGENT_FINISH_GUARD,
  DEFAULT_AGENT_FINISH_TOOL,
  DEFAULT_AGENT_TEST_BUDGET,
  DEFAULT_AGENT_MISSING_OUTPUT_HINT,
  type AgentCheckBudget,
  type AgentFinishGuard,
  type AgentFinishTool,
  type AgentTestBudget,
  type AgentMissingOutputHint,
  type SolverMode,
  TYPECHECK_SCOPES,
  WORKSPACE_FIDELITIES,
  type DegenerationReroll,
  type EditMatching,
  type HelperFiles,
  type JsxExtensionRename,
  type ModuleClosureFeedback,
  type PostPassWorkspace,
  type ClosureImportContext,
  type SnapshotFeedback,
  type ResolutionFeedback,
  type DependencyInterfaceFeedback,
  type PreAnalysis,
  type PreAnalysisTestVisibility,
  type RepairResponseFormat,
  type StaticErrorScope,
  type TestfileStallTermination,
  type TypecheckScope,
  type WorkspaceFidelity,
  type ImportExtensionRewrite,
  DEFAULT_REPAIR_CONTEXT,
  DEFAULT_FAILURE_CONTEXT_FILES,
  REPAIR_CONTEXTS,
  FAILURE_CONTEXT_FILES,
  DEFAULT_FAILURE_STACK_FRAMES,
  FAILURE_STACK_FRAMES,
  type RepairContext,
  type FailureContextFiles,
  type FailureStackFrames,
  DEFAULT_STAGNATION_TERMINATION,
  STAGNATION_TERMINATIONS,
  DEFAULT_EDIT_ERROR_FEEDBACK,
  EDIT_ERROR_FEEDBACKS,
  DEFAULT_NO_EDIT_FEEDBACK,
  NO_EDIT_FEEDBACKS,
  DEFAULT_COLLECTION_ERROR_LOCATION,
  COLLECTION_ERROR_LOCATIONS,
  DEFAULT_INSTALLED_PACKAGES,
  INSTALLED_PACKAGES_MODES,
  INSTALLED_PACKAGES_REQUIREMENT,
  assertMigrationStrategyNotRemoved,
  stagedMaxStages,
  STAGED_REPAIR_CONTEXTS,
  DEFAULT_STAGED_REPAIR_CONTEXT,
  type StagedRepairContext,
  DEFAULT_ENVIRONMENT_STUBS,
  ENVIRONMENT_STUBS_MODES,
  testRunTimeoutMs,
  testRunStallMs,
  advisorModel,
  advisorTrigger,
  ADVISOR_PROMPT_FIELDS,
  ADVISOR_PROMPT_REQUIREMENTS,
  type StagnationTermination,
  type EditErrorFeedback,
  type NoEditFeedback,
  type CollectionErrorLocation,
  type InstalledPackages,
  type EnvironmentStubs,
  VERSION_BUILDS,
  DEFAULT_VERSION_BUILD,
  type VersionBuild,
} from "./migration-strategy.js";
import { errorSummary } from "./error-summary.js";

/** Promptfelder des Gesprächsmodus (`repairContext=conversation`); nur gemeinsam zulässig. */
export const CONVERSATION_PROMPT_FIELDS = [
  "retryConversationStatic",
  "retryConversationAssertion",
  "conversationEditFormat",
] as const;

export const MIGRATION_TASK_SCHEMA = "migration-task-v1" as const;
export const MIGRATION_PLAN_SCHEMA = "migration-plan-v1" as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export type MigrationResponseFormat = "full-files" | "search-replace";
export type MigrationTestRunner = "vitest" | "jest" | "mocha";

export interface MigrationTechnology {
  name: "vue" | "react";
  version: string | null;
}

/** Stage plan of the staged migration; absent with `single-pass`. */
export interface MigrationTaskStaging {
  strategy: "staged";
  maxStages: number;
  stages: Array<{
    /** 1-based. */
    index: number;
    /** Source paths of the stage in the sealed bundle. */
    sourceFiles: string[];
    /** Target paths the stage has to deliver. */
    files: string[];
    /** Target paths of earlier stages that the stage imports; shown in full and editable. */
    migratedFiles: string[];
    /** Source paths of later stages that import a file of the stage; shown for orientation. */
    userFiles: string[];
    /** Opening message of the stage conversation; absent in a one-stage plan, which runs on
     *  `prompt.initial` like single-pass. */
    initial?: string;
  }>;
}

export interface MigrationTaskManifest {
  schemaVersion: typeof MIGRATION_TASK_SCHEMA;
  taskId: string;
  stage: SymbolStage;
  objective: {
    source: MigrationTechnology;
    target: MigrationTechnology;
  };
  entry: {
    sourcePath: string;
    targetPath: string;
    symbol: string;
  };
  workspace: {
    layerPath: string;
    dependencyKey: string;
    packageRoot: string;
    initialization: Array<{
      sourcePath: string;
      targetPath: string;
    }>;
    /** Additive: only with response.environmentStubs=prompt. `packages` are the import specifiers
     *  the test environment replaces by stubs, `modules` the placeholder modules of the working
     *  tree (workspace-relative); both sorted. */
    environmentStubs?: { packages: string[]; modules: string[] };
  };
  sourceFiles: Array<{
    path: string;
    targetPath: string;
    role: "entry" | "closure";
  }>;
  allowedFiles: string[];
  response: {
    format: MigrationResponseFormat;
    allowFullFileFallback: boolean;
    allowAdditionalStyleFiles: boolean;
    importRewrite: {
      aliases: Array<{ prefix: string; target: string }>;
      modulePaths: string[];
      preservedExtensions: string[];
      fallbackExtensions: Array<{ from: string; to: string }>;
    } | null;
    /** Additiv: fehlt im Default `off`, damit bestehende task.json byteidentisch bleiben. */
    importExtensionRewrite?: ImportExtensionRewrite;
    /** Additiv: fehlt im Default `exact`. */
    editMatching?: EditMatching;
    /** Additiv: fehlt im Default `off`. */
    degenerationReroll?: DegenerationReroll;
    /** Additiv: fehlt im Default `full`. */
    staticErrorScope?: StaticErrorScope;
    /** Additiv: fehlt im Default `off`. */
    testfileStallTermination?: TestfileStallTermination;
    /** Additiv: fehlt im Default `off`. */
    moduleClosureFeedback?: ModuleClosureFeedback;
    /** Additiv: fehlt im Default `shared`. */
    postPassWorkspace?: PostPassWorkspace;
    /** Additiv: fehlt im Default `off`. */
    closureImportContext?: ClosureImportContext;
    /** Additiv: fehlt im Default `message`. */
    snapshotFeedback?: SnapshotFeedback;
    resolutionFeedback?: ResolutionFeedback;
    dependencyInterfaceFeedback?: DependencyInterfaceFeedback;
    /** Additiv: fehlt im Default `all`. */
    typecheckScope?: TypecheckScope;
    /** Additiv: fehlt im Default `off`. */
    workspaceFidelity?: WorkspaceFidelity;
    /** Additiv: fehlt im Default `off`. */
    jsxExtensionRename?: JsxExtensionRename;
    /** Additiv: fehlt im Default `off`. */
    helperFiles?: HelperFiles;
    /** Additiv: fehlt im Default `full-files`; nur bei `format: "full-files"` zulässig. */
    repairResponseFormat?: RepairResponseFormat;
    /** Additiv: fehlt im Default `off`. */
    preAnalysis?: PreAnalysis;
    /** Additiv: fehlt im Default `none`. */
    preAnalysisTestVisibility?: PreAnalysisTestVisibility;
    /** Additiv: fehlt im Default `single-shot`. */
    solverMode?: SolverMode;
    /** Additiv: nur bei solverMode=tool-loop vorhanden. */
    agentToolOutputMaxChars?: number;
    /** Additiv: fehlt im Default `turns`; nur bei solverMode=tool-loop. */
    agentCheckBudget?: AgentCheckBudget;
    /** Additiv: nur bei agentCheckBudget=rounds vorhanden (Turn-Grenze). */
    agentMaxTurns?: number;
    /** Additive: absent in the default `off`; only with agentCheckBudget=rounds. */
    agentFinishGuard?: AgentFinishGuard;
    /** Additive: absent in the default `on`; `off` only with agentCheckBudget=rounds. */
    agentFinishTool?: AgentFinishTool;
    /** Additive: absent in the default `none`; only with `staging`. */
    stagedRepairContext?: StagedRepairContext;
    /** Additive: absent in the default `runs`; `states` only with agentCheckBudget=rounds. */
    agentTestBudget?: AgentTestBudget;
    /** Additive: absent in the default `green`; only with solverMode=tool-loop. */
    agentMissingOutputHint?: AgentMissingOutputHint;
    /** Additiv: fehlt im Default `stateless`. */
    repairContext?: RepairContext;
    /** Additiv: fehlt im Default `off`; nur bei repairContext=conversation. */
    failureContextFiles?: FailureContextFiles;
    /** Additive: absent in the default `off`. */
    failureStackFrames?: FailureStackFrames;
    /** Additive: absent in the default `on`; round-based solver only. */
    stagnationTermination?: StagnationTermination;
    /** Additive: absent in the default `minimal`; only with repairContext=conversation. */
    editErrorFeedback?: EditErrorFeedback;
    /** Additive: absent in the default `off`; only with repairContext=conversation. */
    noEditFeedback?: NoEditFeedback;
    /** Additive: absent in the default `off`. */
    collectionErrorLocation?: CollectionErrorLocation;
    /** Additive: absent in the default `off`. */
    installedPackages?: InstalledPackages;
    /** Additive: absent = `tests.timeoutMs`; time limit of a test run of the model's solution. */
    testRunTimeoutMs?: number;
    /** Additive: absent = no heartbeat watcher; a test run of the model's solution ends as soon as
     *  one of its node processes blocks its event loop for this long. */
    testRunStallMs?: number;
    /** Additive: absent in the default `off`; only with installedPackages=prompt. */
    environmentStubs?: EnvironmentStubs;
    /** Additive: absent = no advisor; only with repairContext=conversation and without staging. */
    advisorModel?: string;
    /** Additive: only with advisorModel; absent = `DEFAULT_ADVISOR_TRIGGER`. */
    advisorTrigger?: number;
    /** Additive, version strand: absent in the default `gate`; `record` records the post-pass
     *  checks with `counted: false` and leaves the run outcome to the round evaluation. */
    versionBuild?: VersionBuild;
  };
  prompt: {
    system: string;
    initial: string;
    /** Bei solverMode=tool-loop fehlen beide Felder in der task.json und werden leer geladen. */
    retryStatic: string;
    retryAssertion: string;
    /** Additiv: nur bei response.preAnalysis=brief vorhanden. */
    preAnalysisSystem?: string;
    preAnalysisInstruction?: string;
    /** Additiv: nur bei response.preAnalysis=placebo vorhanden. */
    preAnalysisPlacebo?: string;
    /** Additiv: nur bei response.repairResponseFormat=search-replace vorhanden. */
    retrySystem?: string;
    /** Additiv: nur bei response.repairContext=conversation vorhanden. */
    retryConversationStatic?: string;
    retryConversationAssertion?: string;
    conversationEditFormat?: string;
    /** Additive: present only with response.advisorModel. */
    advisorSystem?: string;
    advisorRequest?: string;
    advisorHandover?: string;
  };
  /** Additive: present only with harness.migrationStrategy=staged. */
  staging?: MigrationTaskStaging;
  tests: {
    runner: MigrationTestRunner;
    files: string[];
    timeoutMs: number;
    packageRoot: string;
    plan: Record<string, JsonValue>;
    preScripts: string[];
    postPass: boolean;
    /** Additive, version strand with harness.versionTypecheck=per-round: the checker command run
     *  for the pre-script `typecheck` instead of the package script. */
    typecheck?: MigrationTaskTypecheck;
    /** Additive, as `typecheck`: language class of the closure. */
    languageClass?: MigrationTaskLanguageClass;
    /** Additive, as `typecheck`: why the task has no typecheck plan. */
    typecheckSkipped?: MigrationTaskTypecheckSkip;
  };
  qualification: {
    kind: "freeze" | "eligibility";
    artifactPath: string;
    artifactSha256: string;
    protectedFiles: Array<{
      path: string;
      sha256: string;
      normalization: "bytes" | "text";
    }>;
  };
  provenance: Record<string, JsonValue>;
}

export const MIGRATION_TASK_TYPECHECKERS = ["tsc", "vue-tsc"] as const;
export const MIGRATION_TASK_LANGUAGE_CLASSES = ["ts", "js", "mixed"] as const;
export const MIGRATION_TASK_TYPECHECK_SKIPS = [
  "js",
  "no-tsconfig",
  "no-covering-tsconfig",
  "no-checker",
] as const;
export type MigrationTaskLanguageClass = (typeof MIGRATION_TASK_LANGUAGE_CLASSES)[number];
export type MigrationTaskTypecheckSkip = (typeof MIGRATION_TASK_TYPECHECK_SKIPS)[number];

export interface MigrationTaskTypecheck {
  checker: (typeof MIGRATION_TASK_TYPECHECKERS)[number];
  tsconfig: string;
  command: string[];
}

function parseTaskTypecheck(value: unknown): MigrationTaskTypecheck {
  const typecheck = record(value, "tests.typecheck");
  assertExactKeys(typecheck, ["checker", "tsconfig", "command"], "tests.typecheck");
  if (!(MIGRATION_TASK_TYPECHECKERS as readonly unknown[]).includes(typecheck.checker)) {
    throw new Error("tests.typecheck.checker ist ungültig");
  }
  const command = stringList(typecheck.command, "tests.typecheck.command");
  if (command[0] !== typecheck.checker) {
    throw new Error("tests.typecheck.command must start with tests.typecheck.checker");
  }
  return {
    checker: typecheck.checker as MigrationTaskTypecheck["checker"],
    tsconfig: relativePath(typecheck.tsconfig, "tests.typecheck.tsconfig"),
    command,
  };
}

export interface MigrationPlanCell {
  id: string;
  experimentId: string;
  title: string;
  description: string;
  tags: string[];
  promptPrefix: string | null;
  configuration: {
    provider: ProviderId;
    model: string;
    temperature: number;
    maxOutputTokens: number;
    thinking: "enabled" | "disabled";
    reasoningEffort: ReasoningEffort;
    /** Fehlt in Plänen ohne gesetztes Reasoning-Budget; der Provider entscheidet dann allein. */
    reasoningMaxTokens?: number;
    /** Fehlen in Plänen ohne OpenRouter-Opt-ins; Request und Hash bleiben dann unverändert. */
    sendSamplingWithThinking?: true;
    reasoningMode?: ReasoningMode;
    chatTemplateReasoningEffort?: ChatTemplateReasoningEffort;
    providerRouting?: OpenRouterProviderRouting;
    budgetN: number;
    budgetM: number;
    requestTimeoutMs: number;
    llmMaxAttempts: number;
    llmBackoffBaseMs: number;
    llmBackoffMaxMs?: number;
    llmRetryMaxWaitMs?: number;
    llmBackoffJitter?: LlmBackoffJitter;
    topP?: number;
    topK?: number;
    presencePenalty?: number;
    samplingSeed?: number;
    /** Fehlt in Plänen vor dem Faktor `testVisibility`; der Runner behandelt das als "none". */
    testVisibility?: TestVisibility;
    [key: string]: JsonValue | undefined;
  };
}

/** Startreihenfolge der Jobs innerhalb einer Wiederholung. `largest-first` sortiert stabil absteigend
 *  nach der Promptgröße (Longest Processing Time first), damit teure Tasks nicht am Jobende starten. */
export const MIGRATION_SCHEDULINGS = ["plan-order", "largest-first"] as const;
export type MigrationScheduling = (typeof MIGRATION_SCHEDULINGS)[number];

export interface MigrationPlan {
  schemaVersion: typeof MIGRATION_PLAN_SCHEMA;
  matrixId: string;
  createdAt: string;
  execution: {
    repetitions: number;
    concurrency: number;
    ordering: "cell-major" | "task-major-rotating";
    seed: string;
    /** Fehlt in älteren Plänen; der Runner behandelt das als true. */
    stopOnFailure?: boolean;
    /** Additiv: fehlt = Planreihenfolge. */
    scheduling?: MigrationScheduling;
  };
  tasks: Array<{ taskPath: string }>;
  cells: MigrationPlanCell[];
  provenance: Record<string, JsonValue>;
}

/** Platzhalter, die erst der Runner mit Laufzeitwissen füllt; die Prompt-Kompilierung lässt sie stehen. */
export const RUNTIME_PLACEHOLDERS = [
  "LINT_BLOCK",
  "PRE_ANALYSIS_BLOCK",
  "VISIBLE_TESTS_BLOCK",
  "FAILING_TEST_SOURCES",
  "MIGRATED_FILES_BLOCK",
  "CLOSURE_IMPORTS_BLOCK",
  "INSTALLED_PACKAGES_BLOCK",
] as const;

export function renderMigrationPromptTemplate(
  template: string,
  values: {
    error?: string;
    errorAppendix?: string;
    failuresAppendix?: string;
    errorKind?: string;
    failures?: string[];
    currentFiles?: string;
    lintBlock?: string;
    failingTestSources?: string;
    visibleTests?: string;
    migratedFiles?: string;
    preAnalysis?: string;
    closureImports?: string;
    installedPackages?: string;
  },
): string {
  // Testquelltext zuletzt einsetzen: spätere replaceAll-Durchläufe würden ihn erneut nach
  // Platzhaltern durchsuchen, und Testcode enthält legale `{{ … }}`-Mustaches.
  return (
    template
      .replaceAll("{{ERROR}}", () => {
        const excerpt = fatalErrorExcerpt(values.error ?? "", 6000);
        return values.errorAppendix ? `${excerpt}\n\n${values.errorAppendix}` : excerpt;
      })
      .replaceAll("{{ERROR_KIND}}", () => values.errorKind ?? "haben Ausführungsfehler")
      .replaceAll("{{ERROR_SUMMARY}}", () => errorSummary(values.errorKind))
      .replaceAll("{{INSTALLED_PACKAGES_BLOCK}}", () => values.installedPackages ?? "")
      .replaceAll("{{FAILURES}}", () => {
        const excerpt = fatalErrorExcerpt((values.failures ?? []).join("\n\n"), 6000);
        return values.failuresAppendix ? `${excerpt}\n\n${values.failuresAppendix}` : excerpt;
      })
      .replaceAll("{{CURRENT_FILES}}", () => values.currentFiles ?? "")
      .replaceAll("{{LINT_BLOCK}}", () => values.lintBlock ?? "")
      .replaceAll("{{FAILING_TEST_SOURCES}}", () => values.failingTestSources ?? "")
      .replaceAll("{{VISIBLE_TESTS_BLOCK}}", () => values.visibleTests ?? "")
      .replaceAll("{{CLOSURE_IMPORTS_BLOCK}}", () => values.closureImports ?? "")
      // Der Block trägt migrierten Modellcode, der legale `{{ … }}`-Mustaches enthält.
      .replaceAll("{{MIGRATED_FILES_BLOCK}}", () => values.migratedFiles ?? "")
      // Zuletzt: der Voranalyse-Block ist freie Modellausgabe und darf von keinem weiteren
      // replaceAll-Durchlauf erneut nach Platzhaltern durchsucht werden.
      .replaceAll("{{PRE_ANALYSIS_BLOCK}}", () => values.preAnalysis ?? "")
  );
}

/** Prüft die stabilen, für Ingestion und Vergleich benötigten Felder eines Einzellaufs. */
export function parseMigrationRunResult(value: unknown): Record<string, unknown> {
  const source = record(value, "Migration-Run-Result");
  if (source.schemaVersion !== "migration-run-result-v1") {
    throw new Error("Migration-Run-Result benötigt schemaVersion=migration-run-result-v1");
  }
  const taskId = string(source.taskId, "Migration-Run-Result.taskId");
  if (!ID.test(taskId)) throw new Error("Migration-Run-Result.taskId ist ungültig");
  if (!(SYMBOL_STAGES as readonly string[]).includes(String(source.stage))) {
    throw new Error("Migration-Run-Result.stage ist ungültig");
  }
  integer(source.repetition, "Migration-Run-Result.repetition", 1);
  const experiment = record(source.experiment, "Migration-Run-Result.experiment");
  string(experiment.id, "Migration-Run-Result.experiment.id");
  const matrix = record(source.matrix, "Migration-Run-Result.matrix");
  string(matrix.id, "Migration-Run-Result.matrix.id");
  string(matrix.cellId, "Migration-Run-Result.matrix.cellId");
  const objective = record(source.objective, "Migration-Run-Result.objective");
  technology(objective.source, "Migration-Run-Result.objective.source");
  technology(objective.target, "Migration-Run-Result.objective.target");
  record(source.config, "Migration-Run-Result.config");
  const outcome = record(source.outcome, "Migration-Run-Result.outcome");
  boolean(outcome.pass, "Migration-Run-Result.outcome.pass");
  const terminal = record(source.terminal, "Migration-Run-Result.terminal");
  if (!["pass", "fail", "not-evaluable"].includes(String(terminal.outcome))) {
    throw new Error("Migration-Run-Result.terminal.outcome ist ungültig");
  }
  const runtime = record(source.runtime, "Migration-Run-Result.runtime");
  const startedAt = string(runtime.startedAt, "Migration-Run-Result.runtime.startedAt");
  const finishedAt = string(runtime.finishedAt, "Migration-Run-Result.runtime.finishedAt");
  if (!Number.isFinite(Date.parse(startedAt)) || !Number.isFinite(Date.parse(finishedAt))) {
    throw new Error("Migration-Run-Result.runtime enthält ungültige Zeitpunkte");
  }
  integer(runtime.durationMs, "Migration-Run-Result.runtime.durationMs", 0);
  if (source.artifacts !== undefined) {
    const artifacts = record(source.artifacts, "Migration-Run-Result.artifacts");
    relativePath(artifacts.manifestPath, "Migration-Run-Result.artifacts.manifestPath");
    const manifestSha256 = string(
      artifacts.manifestSha256,
      "Migration-Run-Result.artifacts.manifestSha256",
    );
    if (!SHA256.test(manifestSha256)) {
      throw new Error("Migration-Run-Result.artifacts.manifestSha256 ist ungültig");
    }
    if (!Array.isArray(artifacts.files)) {
      throw new Error("Migration-Run-Result.artifacts.files muss eine Liste sein");
    }
  }
  return source;
}

function relativePath(value: unknown, label: string, allowDot = false): string {
  return safeRelativePath(value, label, { allowDot, allowDotSegments: true });
}

function pathList(value: unknown, label: string, allowEmpty = true): string[] {
  return stringList(value, label, allowEmpty).map((entry, index) =>
    relativePath(entry, `${label}[${index}]`),
  );
}

function jsonRecord(value: unknown, label: string): Record<string, JsonValue> {
  const parsed = record(value, label);
  jsonValue(parsed, label);
  return parsed as Record<string, JsonValue>;
}

function technology(value: unknown, label: string): MigrationTechnology {
  const parsed = record(value, label);
  assertExactKeys(parsed, ["name", "version"], label);
  if (parsed.name !== "vue" && parsed.name !== "react") {
    throw new Error(`${label}.name muss vue oder react sein`);
  }
  const version = parsed.version === null ? null : string(parsed.version, `${label}.version`);
  return { name: parsed.name, version };
}

function parseStaging(value: unknown): MigrationTaskStaging {
  const staging = record(value, "staging");
  assertExactKeys(staging, ["strategy", "maxStages", "stages"], "staging");
  assertMigrationStrategyNotRemoved(staging.strategy);
  if (staging.strategy !== "staged") throw new Error("staging.strategy is invalid");
  const maxStages = stagedMaxStages(staging.maxStages, "staging.maxStages");
  if (!Array.isArray(staging.stages) || staging.stages.length === 0) {
    throw new Error("staging.stages must be a non-empty list");
  }
  if (staging.stages.length > maxStages) {
    throw new Error(`staging.stages holds more than staging.maxStages=${maxStages} stages`);
  }
  const single = staging.stages.length === 1;
  const stages = staging.stages.map((entry, position) => {
    const label = `staging.stages[${position}]`;
    const stage = record(entry, label);
    assertExactKeys(
      stage,
      ["index", "sourceFiles", "files", "migratedFiles", "userFiles", "initial"],
      label,
    );
    if (stage.index !== position + 1) throw new Error(`${label}.index must be ${position + 1}`);
    if (single !== (stage.initial === undefined)) {
      throw new Error(
        single
          ? `${label}.initial is not allowed in a one-stage plan`
          : `${label}.initial is required in a plan with several stages`,
      );
    }
    return {
      index: position + 1,
      sourceFiles: pathList(stage.sourceFiles, `${label}.sourceFiles`, false),
      files: pathList(stage.files, `${label}.files`, false),
      migratedFiles: pathList(stage.migratedFiles, `${label}.migratedFiles`),
      userFiles: pathList(stage.userFiles, `${label}.userFiles`),
      ...(stage.initial === undefined
        ? {}
        : { initial: string(stage.initial, `${label}.initial`) }),
    };
  });
  const delivered = new Set<string>();
  stages.forEach((stage, position) => {
    const label = `staging.stages[${position}]`;
    for (const file of stage.migratedFiles) {
      if (!delivered.has(file)) {
        throw new Error(`${label}.migratedFiles names a file no earlier stage delivers: ${file}`);
      }
    }
    for (const file of stage.files) {
      if (delivered.has(file)) throw new Error(`${label}.files repeats ${file}`);
      delivered.add(file);
    }
  });
  return { strategy: "staged", maxStages, stages };
}

export function parseMigrationTask(value: unknown): MigrationTaskManifest {
  const source = record(value, "Migration-Task");
  if (source.schemaVersion !== MIGRATION_TASK_SCHEMA) {
    throw new Error(`Migration-Task benötigt schemaVersion=${MIGRATION_TASK_SCHEMA}`);
  }
  assertExactKeys(
    source,
    [
      "schemaVersion",
      "taskId",
      "stage",
      "objective",
      "entry",
      "workspace",
      "sourceFiles",
      "allowedFiles",
      "response",
      "prompt",
      "staging",
      "tests",
      "qualification",
      "provenance",
    ],
    "Migration-Task",
  );
  const taskId = string(source.taskId, "taskId");
  if (!ID.test(taskId)) throw new Error("taskId ist ungültig");
  if (!(SYMBOL_STAGES as readonly string[]).includes(String(source.stage))) {
    throw new Error("stage muss S1, S2, S3 oder S4 sein");
  }

  const objective = record(source.objective, "objective");
  assertExactKeys(objective, ["source", "target"], "objective");
  const entry = record(source.entry, "entry");
  assertExactKeys(entry, ["sourcePath", "targetPath", "symbol"], "entry");
  const parsedEntry = {
    sourcePath: relativePath(entry.sourcePath, "entry.sourcePath"),
    targetPath: relativePath(entry.targetPath, "entry.targetPath"),
    symbol: string(entry.symbol, "entry.symbol"),
  };

  const workspace = record(source.workspace, "workspace");
  assertExactKeys(
    workspace,
    ["layerPath", "dependencyKey", "packageRoot", "initialization", "environmentStubs"],
    "workspace",
  );
  if (!Array.isArray(workspace.initialization)) {
    throw new Error("workspace.initialization muss eine Liste sein");
  }
  const initialization = workspace.initialization.map((value, index) => {
    const item = record(value, `workspace.initialization[${index}]`);
    assertExactKeys(item, ["sourcePath", "targetPath"], `workspace.initialization[${index}]`);
    return {
      sourcePath: relativePath(item.sourcePath, `workspace.initialization[${index}].sourcePath`),
      targetPath: relativePath(item.targetPath, `workspace.initialization[${index}].targetPath`),
    };
  });

  if (!Array.isArray(source.sourceFiles) || source.sourceFiles.length === 0) {
    throw new Error("sourceFiles muss eine nichtleere Liste sein");
  }
  const sourceFiles = source.sourceFiles.map((value, index) => {
    const item = record(value, `sourceFiles[${index}]`);
    assertExactKeys(item, ["path", "targetPath", "role"], `sourceFiles[${index}]`);
    if (item.role !== "entry" && item.role !== "closure") {
      throw new Error(`sourceFiles[${index}].role ist ungültig`);
    }
    return {
      path: relativePath(item.path, `sourceFiles[${index}].path`),
      targetPath: relativePath(item.targetPath, `sourceFiles[${index}].targetPath`),
      role: item.role as "entry" | "closure",
    };
  });
  if (sourceFiles.filter((file) => file.role === "entry").length !== 1) {
    throw new Error("sourceFiles benötigt genau eine Entry-Datei");
  }

  const allowedFiles = pathList(source.allowedFiles, "allowedFiles", false);
  if (!allowedFiles.includes(parsedEntry.targetPath)) {
    throw new Error("entry.targetPath muss in allowedFiles enthalten sein");
  }
  const response = record(source.response, "response");
  assertExactKeys(
    response,
    [
      "format",
      "allowFullFileFallback",
      "allowAdditionalStyleFiles",
      "importRewrite",
      "importExtensionRewrite",
      "editMatching",
      "degenerationReroll",
      "staticErrorScope",
      "testfileStallTermination",
      "moduleClosureFeedback",
      "postPassWorkspace",
      "closureImportContext",
      "snapshotFeedback",
      "resolutionFeedback",
      "dependencyInterfaceFeedback",
      "typecheckScope",
      "workspaceFidelity",
      "jsxExtensionRename",
      "helperFiles",
      "repairResponseFormat",
      "preAnalysis",
      "preAnalysisTestVisibility",
      "solverMode",
      "agentToolOutputMaxChars",
      "agentCheckBudget",
      "agentMaxTurns",
      "agentFinishGuard",
      "agentFinishTool",
      "stagedRepairContext",
      "agentTestBudget",
      "agentMissingOutputHint",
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
      "environmentStubs",
      "advisorModel",
      "advisorTrigger",
      "versionBuild",
    ],
    "response",
  );
  if (
    response.solverMode !== undefined &&
    !(SOLVER_MODES as readonly string[]).includes(String(response.solverMode))
  ) {
    throw new Error("response.solverMode ist ungültig");
  }
  const toolLoop = response.solverMode === "tool-loop";
  if (!toolLoop && response.agentToolOutputMaxChars !== undefined) {
    throw new Error("response.agentToolOutputMaxChars setzt solverMode=tool-loop voraus");
  }
  if (
    response.agentCheckBudget !== undefined &&
    !(AGENT_CHECK_BUDGETS as readonly string[]).includes(String(response.agentCheckBudget))
  ) {
    throw new Error("response.agentCheckBudget ist ungültig");
  }
  if (!toolLoop && response.agentCheckBudget !== undefined) {
    throw new Error("response.agentCheckBudget setzt solverMode=tool-loop voraus");
  }
  const checkRounds = response.agentCheckBudget === "rounds";
  if (
    response.agentFinishGuard !== undefined &&
    !(AGENT_FINISH_GUARDS as readonly string[]).includes(String(response.agentFinishGuard))
  ) {
    throw new Error("response.agentFinishGuard ist ungültig");
  }
  if (response.agentFinishGuard === "on" && !checkRounds) {
    throw new Error(
      "response.agentFinishGuard=on setzt solverMode=tool-loop und agentCheckBudget=rounds voraus",
    );
  }
  if (
    response.agentFinishTool !== undefined &&
    !(AGENT_FINISH_TOOLS as readonly string[]).includes(String(response.agentFinishTool))
  ) {
    throw new Error("response.agentFinishTool ist ungültig");
  }
  if (response.agentFinishTool === "off" && !checkRounds) {
    throw new Error(
      "response.agentFinishTool=off setzt solverMode=tool-loop und agentCheckBudget=rounds voraus",
    );
  }
  if (response.agentFinishTool === "off" && response.agentFinishGuard === "on") {
    throw new Error(
      "response.agentFinishTool=off ist nicht zusammen mit agentFinishGuard=on zulässig",
    );
  }
  if (
    response.stagedRepairContext !== undefined &&
    !(STAGED_REPAIR_CONTEXTS as readonly string[]).includes(String(response.stagedRepairContext))
  ) {
    throw new Error("response.stagedRepairContext is invalid");
  }
  if (response.stagedRepairContext !== undefined && source.staging === undefined) {
    throw new Error("response.stagedRepairContext requires staging");
  }
  if (
    response.agentTestBudget !== undefined &&
    !(AGENT_TEST_BUDGETS as readonly string[]).includes(String(response.agentTestBudget))
  ) {
    throw new Error("response.agentTestBudget ist ungültig");
  }
  if (response.agentTestBudget === "states" && !checkRounds) {
    throw new Error(
      "response.agentTestBudget=states setzt solverMode=tool-loop und agentCheckBudget=rounds voraus",
    );
  }
  if (
    response.agentMissingOutputHint !== undefined &&
    !(AGENT_MISSING_OUTPUT_HINTS as readonly string[]).includes(
      String(response.agentMissingOutputHint),
    )
  ) {
    throw new Error("response.agentMissingOutputHint ist ungültig");
  }
  if (response.agentMissingOutputHint === "always" && !toolLoop) {
    throw new Error("response.agentMissingOutputHint=always setzt solverMode=tool-loop voraus");
  }
  if (
    response.repairContext !== undefined &&
    !(REPAIR_CONTEXTS as readonly string[]).includes(String(response.repairContext))
  ) {
    throw new Error("response.repairContext ist ungültig");
  }
  if (
    response.failureContextFiles !== undefined &&
    !(FAILURE_CONTEXT_FILES as readonly string[]).includes(String(response.failureContextFiles))
  ) {
    throw new Error("response.failureContextFiles ist ungültig");
  }
  if (
    response.failureStackFrames !== undefined &&
    !(FAILURE_STACK_FRAMES as readonly string[]).includes(String(response.failureStackFrames))
  ) {
    throw new Error("response.failureStackFrames is invalid");
  }
  for (const [key, values] of [
    ["stagnationTermination", STAGNATION_TERMINATIONS],
    ["editErrorFeedback", EDIT_ERROR_FEEDBACKS],
    ["noEditFeedback", NO_EDIT_FEEDBACKS],
    ["collectionErrorLocation", COLLECTION_ERROR_LOCATIONS],
    ["installedPackages", INSTALLED_PACKAGES_MODES],
    ["environmentStubs", ENVIRONMENT_STUBS_MODES],
    ["versionBuild", VERSION_BUILDS],
  ] as const) {
    if (response[key] === undefined) continue;
    if (!(values as readonly string[]).includes(String(response[key]))) {
      throw new Error(`response.${key} is invalid`);
    }
    if (
      toolLoop &&
      (key === "stagnationTermination" || key === "editErrorFeedback" || key === "noEditFeedback")
    ) {
      throw new Error(`response.${key} requires solverMode=single-shot`);
    }
  }
  const environmentStubsPrompt = response.environmentStubs === "prompt";
  if (environmentStubsPrompt && response.installedPackages !== "prompt") {
    throw new Error("response.environmentStubs=prompt requires installedPackages=prompt");
  }
  if (workspace.environmentStubs !== undefined && !environmentStubsPrompt) {
    throw new Error("workspace.environmentStubs requires response.environmentStubs=prompt");
  }
  const environmentStubs =
    workspace.environmentStubs === undefined
      ? undefined
      : record(workspace.environmentStubs, "workspace.environmentStubs");
  if (environmentStubs) {
    assertExactKeys(environmentStubs, ["packages", "modules"], "workspace.environmentStubs");
  }
  const conversation = response.repairContext === "conversation";
  if (response.editErrorFeedback === "detailed" && !conversation) {
    throw new Error("response.editErrorFeedback=detailed requires repairContext=conversation");
  }
  if (response.noEditFeedback === "nudge" && !conversation) {
    throw new Error("response.noEditFeedback=nudge requires repairContext=conversation");
  }
  if (response.failureContextFiles === "on" && !conversation) {
    throw new Error("response.failureContextFiles=on setzt repairContext=conversation voraus");
  }
  if (conversation && (toolLoop || response.repairResponseFormat !== "search-replace")) {
    throw new Error(
      "response.repairContext=conversation setzt solverMode=single-shot und repairResponseFormat=search-replace voraus",
    );
  }
  const advisor = response.advisorModel !== undefined;
  if (advisor && (!conversation || source.staging !== undefined)) {
    throw new Error("response.advisorModel requires repairContext=conversation without staging");
  }
  if (!advisor && response.advisorTrigger !== undefined) {
    throw new Error("response.advisorTrigger requires advisorModel");
  }
  if (checkRounds !== (response.agentMaxTurns !== undefined)) {
    throw new Error("response.agentMaxTurns gehört genau zu agentCheckBudget=rounds");
  }
  if (
    response.importExtensionRewrite !== undefined &&
    !(IMPORT_EXTENSION_REWRITES as readonly string[]).includes(
      String(response.importExtensionRewrite),
    )
  ) {
    throw new Error("response.importExtensionRewrite ist ungültig");
  }
  if (
    response.editMatching !== undefined &&
    !(EDIT_MATCHINGS as readonly string[]).includes(String(response.editMatching))
  ) {
    throw new Error("response.editMatching ist ungültig");
  }
  if (
    response.degenerationReroll !== undefined &&
    !(DEGENERATION_REROLLS as readonly string[]).includes(String(response.degenerationReroll))
  ) {
    throw new Error("response.degenerationReroll ist ungültig");
  }
  if (
    response.staticErrorScope !== undefined &&
    !(STATIC_ERROR_SCOPES as readonly string[]).includes(String(response.staticErrorScope))
  ) {
    throw new Error("response.staticErrorScope ist ungültig");
  }
  if (
    response.testfileStallTermination !== undefined &&
    !(TESTFILE_STALL_TERMINATIONS as readonly string[]).includes(
      String(response.testfileStallTermination),
    )
  ) {
    throw new Error("response.testfileStallTermination ist ungültig");
  }
  if (
    response.moduleClosureFeedback !== undefined &&
    !(MODULE_CLOSURE_FEEDBACKS as readonly string[]).includes(
      String(response.moduleClosureFeedback),
    )
  ) {
    throw new Error("response.moduleClosureFeedback ist ungültig");
  }
  if (
    response.postPassWorkspace !== undefined &&
    !(POST_PASS_WORKSPACES as readonly string[]).includes(String(response.postPassWorkspace))
  ) {
    throw new Error("response.postPassWorkspace ist ungültig");
  }
  if (
    response.closureImportContext !== undefined &&
    !(CLOSURE_IMPORT_CONTEXTS as readonly string[]).includes(String(response.closureImportContext))
  ) {
    throw new Error("response.closureImportContext ist ungültig");
  }
  if (
    response.snapshotFeedback !== undefined &&
    !(SNAPSHOT_FEEDBACKS as readonly string[]).includes(String(response.snapshotFeedback))
  ) {
    throw new Error("response.snapshotFeedback ist ungültig");
  }
  if (
    response.resolutionFeedback !== undefined &&
    !(RESOLUTION_FEEDBACKS as readonly string[]).includes(String(response.resolutionFeedback))
  ) {
    throw new Error("response.resolutionFeedback ist ungültig");
  }
  if (
    response.dependencyInterfaceFeedback !== undefined &&
    !(DEPENDENCY_INTERFACE_FEEDBACKS as readonly string[]).includes(
      String(response.dependencyInterfaceFeedback),
    )
  ) {
    throw new Error("response.dependencyInterfaceFeedback ist ungültig");
  }
  if (
    response.typecheckScope !== undefined &&
    !(TYPECHECK_SCOPES as readonly string[]).includes(String(response.typecheckScope))
  ) {
    throw new Error("response.typecheckScope ist ungültig");
  }
  if (
    response.workspaceFidelity !== undefined &&
    !(WORKSPACE_FIDELITIES as readonly string[]).includes(String(response.workspaceFidelity))
  ) {
    throw new Error("response.workspaceFidelity ist ungültig");
  }
  if (
    response.jsxExtensionRename !== undefined &&
    !(JSX_EXTENSION_RENAMES as readonly string[]).includes(String(response.jsxExtensionRename))
  ) {
    throw new Error("response.jsxExtensionRename ist ungültig");
  }
  if (
    response.helperFiles !== undefined &&
    !(HELPER_FILES as readonly string[]).includes(String(response.helperFiles))
  ) {
    throw new Error("response.helperFiles ist ungültig");
  }
  if (
    response.repairResponseFormat !== undefined &&
    !(REPAIR_RESPONSE_FORMATS as readonly string[]).includes(String(response.repairResponseFormat))
  ) {
    throw new Error("response.repairResponseFormat ist ungültig");
  }
  if (
    response.preAnalysis !== undefined &&
    !(PRE_ANALYSES as readonly string[]).includes(String(response.preAnalysis))
  ) {
    throw new Error("response.preAnalysis ist ungültig");
  }
  if (
    response.preAnalysisTestVisibility !== undefined &&
    !(PRE_ANALYSIS_TEST_VISIBILITIES as readonly string[]).includes(
      String(response.preAnalysisTestVisibility),
    )
  ) {
    throw new Error("response.preAnalysisTestVisibility ist ungültig");
  }
  if (response.format !== "full-files" && response.format !== "search-replace") {
    throw new Error("response.format ist ungültig");
  }
  const repairEdits = response.repairResponseFormat === "search-replace";

  const importRewrite = (() => {
    if (response.importRewrite === null) return null;
    const rewrite = record(response.importRewrite, "response.importRewrite");
    assertExactKeys(
      rewrite,
      ["aliases", "modulePaths", "preservedExtensions", "fallbackExtensions"],
      "response.importRewrite",
    );
    if (!Array.isArray(rewrite.aliases) || !Array.isArray(rewrite.fallbackExtensions)) {
      throw new Error("response.importRewrite enthält ungültige Listen");
    }
    const aliases = rewrite.aliases.map((value, index) => {
      const item = record(value, `response.importRewrite.aliases[${index}]`);
      assertExactKeys(item, ["prefix", "target"], `response.importRewrite.aliases[${index}]`);
      return {
        prefix: string(item.prefix, `response.importRewrite.aliases[${index}].prefix`),
        target: relativePath(item.target, `response.importRewrite.aliases[${index}].target`, true),
      };
    });
    const fallbackExtensions = rewrite.fallbackExtensions.map((value, index) => {
      const item = record(value, `response.importRewrite.fallbackExtensions[${index}]`);
      assertExactKeys(item, ["from", "to"], `response.importRewrite.fallbackExtensions[${index}]`);
      return {
        from: string(item.from, `response.importRewrite.fallbackExtensions[${index}].from`),
        to:
          item.to === ""
            ? ""
            : string(item.to, `response.importRewrite.fallbackExtensions[${index}].to`),
      };
    });
    return {
      aliases,
      modulePaths: pathList(rewrite.modulePaths, "response.importRewrite.modulePaths"),
      preservedExtensions: stringList(
        rewrite.preservedExtensions,
        "response.importRewrite.preservedExtensions",
      ),
      fallbackExtensions,
    };
  })();

  const prompt = record(source.prompt, "prompt");
  assertExactKeys(
    prompt,
    [
      "system",
      "initial",
      "retryStatic",
      "retryAssertion",
      "preAnalysisSystem",
      "preAnalysisInstruction",
      "preAnalysisPlacebo",
      "retrySystem",
      ...CONVERSATION_PROMPT_FIELDS,
      ...ADVISOR_PROMPT_FIELDS,
    ],
    "prompt",
  );
  if (toolLoop && (prompt.retryStatic !== undefined || prompt.retryAssertion !== undefined)) {
    throw new Error(
      "prompt.retryStatic/retryAssertion sind bei solverMode=tool-loop nicht zulässig",
    );
  }
  if (repairEdits !== (prompt.retrySystem !== undefined)) {
    throw new Error(
      "prompt.retrySystem und response.repairResponseFormat=search-replace gehören zusammen",
    );
  }
  for (const field of CONVERSATION_PROMPT_FIELDS) {
    if (conversation !== (prompt[field] !== undefined)) {
      throw new Error(`prompt.${field} und response.repairContext=conversation gehören zusammen`);
    }
  }
  for (const field of ADVISOR_PROMPT_FIELDS) {
    if (advisor !== (prompt[field] !== undefined)) {
      throw new Error(`prompt.${field} and response.advisorModel belong together`);
    }
  }
  if (advisor) {
    for (const { field, placeholder, compiled } of ADVISOR_PROMPT_REQUIREMENTS) {
      if (!compiled && !String(prompt[field]).includes(`{{${placeholder}}}`)) {
        throw new Error(`prompt.${field} requires {{${placeholder}}}`);
      }
    }
  }
  const parsedPrompt = {
    system: string(prompt.system, "prompt.system"),
    initial: string(prompt.initial, "prompt.initial"),
    retryStatic: toolLoop ? "" : string(prompt.retryStatic, "prompt.retryStatic"),
    retryAssertion: toolLoop ? "" : string(prompt.retryAssertion, "prompt.retryAssertion"),
    ...Object.fromEntries(
      (
        [
          "preAnalysisSystem",
          "preAnalysisInstruction",
          "preAnalysisPlacebo",
          "retrySystem",
          ...CONVERSATION_PROMPT_FIELDS,
          ...ADVISOR_PROMPT_FIELDS,
        ] as const
      )
        .filter((field) => prompt[field] !== undefined)
        .map((field) => [field, string(prompt[field], `prompt.${field}`)]),
    ),
  };
  if (!toolLoop) {
    for (const [name, template] of [
      ["retryStatic", parsedPrompt.retryStatic],
      ["retryAssertion", parsedPrompt.retryAssertion],
    ] as const) {
      if (!template.includes("{{CURRENT_FILES}}")) {
        throw new Error(`prompt.${name} benötigt {{CURRENT_FILES}}`);
      }
    }
    if (!parsedPrompt.retryStatic.includes("{{ERROR}}")) {
      throw new Error("prompt.retryStatic benötigt {{ERROR}}");
    }
    if (!parsedPrompt.retryAssertion.includes("{{FAILURES}}")) {
      throw new Error("prompt.retryAssertion benötigt {{FAILURES}}");
    }
  }
  const packagesRequirement =
    INSTALLED_PACKAGES_REQUIREMENT[
      (response.installedPackages as InstalledPackages | undefined) ?? DEFAULT_INSTALLED_PACKAGES
    ];
  if (
    packagesRequirement &&
    !parsedPrompt[packagesRequirement.field].includes(`{{${packagesRequirement.placeholder}}}`)
  ) {
    throw new Error(
      `response.installedPackages=prompt requires {{${packagesRequirement.placeholder}}} in prompt.${packagesRequirement.field}`,
    );
  }

  const staging = source.staging === undefined ? undefined : parseStaging(source.staging);
  if (staging) {
    if (toolLoop || !conversation || !repairEdits) {
      throw new Error(
        "staging requires the round-based solver with response.repairContext=conversation and response.repairResponseFormat=search-replace",
      );
    }
    const staged = staging.stages.flatMap((stage) => stage.files);
    if (
      staged.length !== allowedFiles.length ||
      staged.some((file) => !allowedFiles.includes(file))
    ) {
      throw new Error("staging.stages[].files must partition allowedFiles");
    }
    for (const stage of staging.stages) {
      if (
        packagesRequirement &&
        stage.initial !== undefined &&
        !stage.initial.includes(`{{${packagesRequirement.placeholder}}}`)
      ) {
        throw new Error(
          `response.installedPackages=prompt requires {{${packagesRequirement.placeholder}}} in staging.stages[${stage.index - 1}].initial`,
        );
      }
    }
  }

  const tests = record(source.tests, "tests");
  assertExactKeys(
    tests,
    [
      "runner",
      "files",
      "timeoutMs",
      "packageRoot",
      "plan",
      "preScripts",
      "postPass",
      "typecheck",
      "languageClass",
      "typecheckSkipped",
    ],
    "tests",
  );
  if (tests.typecheck !== undefined && tests.typecheckSkipped !== undefined) {
    throw new Error("tests.typecheck and tests.typecheckSkipped exclude each other");
  }
  if (
    (tests.typecheck !== undefined || tests.typecheckSkipped !== undefined) !==
    (tests.languageClass !== undefined)
  ) {
    throw new Error("tests.languageClass belongs with tests.typecheck or tests.typecheckSkipped");
  }
  if (!["vitest", "jest", "mocha"].includes(String(tests.runner))) {
    throw new Error("tests.runner ist ungültig");
  }
  if (response.versionBuild !== undefined && tests.postPass !== true) {
    throw new Error("response.versionBuild requires tests.postPass");
  }

  const qualification = record(source.qualification, "qualification");
  assertExactKeys(
    qualification,
    ["kind", "artifactPath", "artifactSha256", "protectedFiles"],
    "qualification",
  );
  if (qualification.kind !== "freeze" && qualification.kind !== "eligibility") {
    throw new Error("qualification.kind ist ungültig");
  }
  const artifactSha256 = string(qualification.artifactSha256, "qualification.artifactSha256");
  if (!SHA256.test(artifactSha256)) throw new Error("qualification.artifactSha256 ist ungültig");
  if (!Array.isArray(qualification.protectedFiles) || qualification.protectedFiles.length === 0) {
    throw new Error("qualification.protectedFiles muss eine nichtleere Liste sein");
  }
  const protectedFiles = qualification.protectedFiles.map((value, index) => {
    const item = record(value, `qualification.protectedFiles[${index}]`);
    assertExactKeys(
      item,
      ["path", "sha256", "normalization"],
      `qualification.protectedFiles[${index}]`,
    );
    const sha256 = string(item.sha256, `qualification.protectedFiles[${index}].sha256`);
    if (!SHA256.test(sha256)) {
      throw new Error(`qualification.protectedFiles[${index}].sha256 ist ungültig`);
    }
    if (item.normalization !== "bytes" && item.normalization !== "text") {
      throw new Error(`qualification.protectedFiles[${index}].normalization ist ungültig`);
    }
    return {
      path: relativePath(item.path, `qualification.protectedFiles[${index}].path`),
      sha256,
      normalization: item.normalization as "bytes" | "text",
    };
  });

  return {
    schemaVersion: MIGRATION_TASK_SCHEMA,
    taskId,
    stage: source.stage as MigrationTaskManifest["stage"],
    objective: {
      source: technology(objective.source, "objective.source"),
      target: technology(objective.target, "objective.target"),
    },
    entry: parsedEntry,
    workspace: {
      layerPath: relativePath(workspace.layerPath, "workspace.layerPath"),
      dependencyKey: string(workspace.dependencyKey, "workspace.dependencyKey"),
      packageRoot: relativePath(workspace.packageRoot, "workspace.packageRoot", true),
      initialization,
      ...(environmentStubs
        ? {
            environmentStubs: {
              packages: stringList(
                environmentStubs.packages,
                "workspace.environmentStubs.packages",
              ),
              modules: stringList(environmentStubs.modules, "workspace.environmentStubs.modules"),
            },
          }
        : {}),
    },
    sourceFiles,
    allowedFiles,
    response: {
      format: response.format,
      allowFullFileFallback: boolean(
        response.allowFullFileFallback,
        "response.allowFullFileFallback",
      ),
      allowAdditionalStyleFiles: boolean(
        response.allowAdditionalStyleFiles,
        "response.allowAdditionalStyleFiles",
      ),
      importRewrite,
      ...(response.importExtensionRewrite === undefined ||
      response.importExtensionRewrite === DEFAULT_IMPORT_EXTENSION_REWRITE
        ? {}
        : { importExtensionRewrite: response.importExtensionRewrite as ImportExtensionRewrite }),
      ...(response.editMatching === undefined || response.editMatching === DEFAULT_EDIT_MATCHING
        ? {}
        : { editMatching: response.editMatching as EditMatching }),
      ...(response.degenerationReroll === undefined ||
      response.degenerationReroll === DEFAULT_DEGENERATION_REROLL
        ? {}
        : { degenerationReroll: response.degenerationReroll as DegenerationReroll }),
      ...(response.staticErrorScope === undefined ||
      response.staticErrorScope === DEFAULT_STATIC_ERROR_SCOPE
        ? {}
        : { staticErrorScope: response.staticErrorScope as StaticErrorScope }),
      ...(response.testfileStallTermination === undefined ||
      response.testfileStallTermination === DEFAULT_TESTFILE_STALL_TERMINATION
        ? {}
        : {
            testfileStallTermination: response.testfileStallTermination as TestfileStallTermination,
          }),
      ...(response.moduleClosureFeedback === undefined ||
      response.moduleClosureFeedback === DEFAULT_MODULE_CLOSURE_FEEDBACK
        ? {}
        : { moduleClosureFeedback: response.moduleClosureFeedback as ModuleClosureFeedback }),
      ...(response.postPassWorkspace === undefined ||
      response.postPassWorkspace === DEFAULT_POST_PASS_WORKSPACE
        ? {}
        : { postPassWorkspace: response.postPassWorkspace as PostPassWorkspace }),
      ...(response.closureImportContext === undefined ||
      response.closureImportContext === DEFAULT_CLOSURE_IMPORT_CONTEXT
        ? {}
        : { closureImportContext: response.closureImportContext as ClosureImportContext }),
      ...(response.snapshotFeedback === undefined ||
      response.snapshotFeedback === DEFAULT_SNAPSHOT_FEEDBACK
        ? {}
        : { snapshotFeedback: response.snapshotFeedback as SnapshotFeedback }),
      ...(response.resolutionFeedback === undefined ||
      response.resolutionFeedback === DEFAULT_RESOLUTION_FEEDBACK
        ? {}
        : { resolutionFeedback: response.resolutionFeedback as ResolutionFeedback }),
      ...(response.dependencyInterfaceFeedback === undefined ||
      response.dependencyInterfaceFeedback === DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK
        ? {}
        : {
            dependencyInterfaceFeedback:
              response.dependencyInterfaceFeedback as DependencyInterfaceFeedback,
          }),
      ...(response.typecheckScope === undefined ||
      response.typecheckScope === DEFAULT_TYPECHECK_SCOPE
        ? {}
        : { typecheckScope: response.typecheckScope as TypecheckScope }),
      ...(response.workspaceFidelity === undefined ||
      response.workspaceFidelity === DEFAULT_WORKSPACE_FIDELITY
        ? {}
        : { workspaceFidelity: response.workspaceFidelity as WorkspaceFidelity }),
      ...(response.jsxExtensionRename === undefined ||
      response.jsxExtensionRename === DEFAULT_JSX_EXTENSION_RENAME
        ? {}
        : { jsxExtensionRename: response.jsxExtensionRename as JsxExtensionRename }),
      ...(response.helperFiles === undefined || response.helperFiles === DEFAULT_HELPER_FILES
        ? {}
        : { helperFiles: response.helperFiles as HelperFiles }),
      ...(response.repairResponseFormat === undefined ||
      response.repairResponseFormat === DEFAULT_REPAIR_RESPONSE_FORMAT
        ? {}
        : { repairResponseFormat: response.repairResponseFormat as RepairResponseFormat }),
      ...(response.preAnalysis === undefined || response.preAnalysis === DEFAULT_PRE_ANALYSIS
        ? {}
        : { preAnalysis: response.preAnalysis as PreAnalysis }),
      ...(response.preAnalysisTestVisibility === undefined ||
      response.preAnalysisTestVisibility === DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY
        ? {}
        : {
            preAnalysisTestVisibility:
              response.preAnalysisTestVisibility as PreAnalysisTestVisibility,
          }),
      ...(response.solverMode === undefined || response.solverMode === DEFAULT_SOLVER_MODE
        ? {}
        : { solverMode: response.solverMode as SolverMode }),
      ...(toolLoop
        ? {
            agentToolOutputMaxChars:
              response.agentToolOutputMaxChars === undefined
                ? DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS
                : integer(response.agentToolOutputMaxChars, "response.agentToolOutputMaxChars", 1),
          }
        : {}),
      ...(response.agentCheckBudget === undefined ||
      response.agentCheckBudget === DEFAULT_AGENT_CHECK_BUDGET
        ? {}
        : { agentCheckBudget: response.agentCheckBudget as AgentCheckBudget }),
      ...(checkRounds
        ? { agentMaxTurns: integer(response.agentMaxTurns, "response.agentMaxTurns", 1) }
        : {}),
      ...(response.agentFinishGuard === undefined ||
      response.agentFinishGuard === DEFAULT_AGENT_FINISH_GUARD
        ? {}
        : { agentFinishGuard: response.agentFinishGuard as AgentFinishGuard }),
      ...(response.agentFinishTool === undefined ||
      response.agentFinishTool === DEFAULT_AGENT_FINISH_TOOL
        ? {}
        : { agentFinishTool: response.agentFinishTool as AgentFinishTool }),
      ...(response.stagedRepairContext === undefined ||
      response.stagedRepairContext === DEFAULT_STAGED_REPAIR_CONTEXT
        ? {}
        : { stagedRepairContext: response.stagedRepairContext as StagedRepairContext }),
      ...(response.agentTestBudget === undefined ||
      response.agentTestBudget === DEFAULT_AGENT_TEST_BUDGET
        ? {}
        : { agentTestBudget: response.agentTestBudget as AgentTestBudget }),
      ...(response.agentMissingOutputHint === undefined ||
      response.agentMissingOutputHint === DEFAULT_AGENT_MISSING_OUTPUT_HINT
        ? {}
        : { agentMissingOutputHint: response.agentMissingOutputHint as AgentMissingOutputHint }),
      ...(response.repairContext === undefined || response.repairContext === DEFAULT_REPAIR_CONTEXT
        ? {}
        : { repairContext: response.repairContext as RepairContext }),
      ...(response.failureContextFiles === undefined ||
      response.failureContextFiles === DEFAULT_FAILURE_CONTEXT_FILES
        ? {}
        : { failureContextFiles: response.failureContextFiles as FailureContextFiles }),
      ...(response.failureStackFrames === undefined ||
      response.failureStackFrames === DEFAULT_FAILURE_STACK_FRAMES
        ? {}
        : { failureStackFrames: response.failureStackFrames as FailureStackFrames }),
      ...(response.stagnationTermination === undefined ||
      response.stagnationTermination === DEFAULT_STAGNATION_TERMINATION
        ? {}
        : { stagnationTermination: response.stagnationTermination as StagnationTermination }),
      ...(response.editErrorFeedback === undefined ||
      response.editErrorFeedback === DEFAULT_EDIT_ERROR_FEEDBACK
        ? {}
        : { editErrorFeedback: response.editErrorFeedback as EditErrorFeedback }),
      ...(response.noEditFeedback === undefined ||
      response.noEditFeedback === DEFAULT_NO_EDIT_FEEDBACK
        ? {}
        : { noEditFeedback: response.noEditFeedback as NoEditFeedback }),
      ...(response.collectionErrorLocation === undefined ||
      response.collectionErrorLocation === DEFAULT_COLLECTION_ERROR_LOCATION
        ? {}
        : {
            collectionErrorLocation: response.collectionErrorLocation as CollectionErrorLocation,
          }),
      ...(response.installedPackages === undefined ||
      response.installedPackages === DEFAULT_INSTALLED_PACKAGES
        ? {}
        : { installedPackages: response.installedPackages as InstalledPackages }),
      ...(response.versionBuild === undefined || response.versionBuild === DEFAULT_VERSION_BUILD
        ? {}
        : { versionBuild: response.versionBuild as VersionBuild }),
      ...(response.testRunTimeoutMs === undefined
        ? {}
        : {
            testRunTimeoutMs: testRunTimeoutMs(
              response.testRunTimeoutMs,
              "response.testRunTimeoutMs",
            ),
          }),
      ...(response.testRunStallMs === undefined
        ? {}
        : { testRunStallMs: testRunStallMs(response.testRunStallMs, "response.testRunStallMs") }),
      ...(response.environmentStubs === undefined ||
      response.environmentStubs === DEFAULT_ENVIRONMENT_STUBS
        ? {}
        : { environmentStubs: response.environmentStubs as EnvironmentStubs }),
      ...(response.advisorModel === undefined
        ? {}
        : { advisorModel: advisorModel(response.advisorModel, "response.advisorModel") }),
      ...(response.advisorTrigger === undefined
        ? {}
        : { advisorTrigger: advisorTrigger(response.advisorTrigger, "response.advisorTrigger") }),
    },
    prompt: parsedPrompt,
    ...(staging ? { staging } : {}),
    tests: {
      runner: tests.runner as MigrationTestRunner,
      files: pathList(tests.files, "tests.files", false),
      timeoutMs: integer(tests.timeoutMs, "tests.timeoutMs", 1),
      packageRoot: relativePath(tests.packageRoot, "tests.packageRoot", true),
      plan: jsonRecord(tests.plan, "tests.plan"),
      preScripts: stringList(tests.preScripts, "tests.preScripts"),
      postPass: boolean(tests.postPass, "tests.postPass"),
      ...(tests.typecheck === undefined ? {} : { typecheck: parseTaskTypecheck(tests.typecheck) }),
      ...(tests.languageClass === undefined
        ? {}
        : {
            languageClass: enumValue(
              tests.languageClass,
              MIGRATION_TASK_LANGUAGE_CLASSES,
              "tests.languageClass",
            ),
          }),
      ...(tests.typecheckSkipped === undefined
        ? {}
        : {
            typecheckSkipped: enumValue(
              tests.typecheckSkipped,
              MIGRATION_TASK_TYPECHECK_SKIPS,
              "tests.typecheckSkipped",
            ),
          }),
    },
    qualification: {
      kind: qualification.kind,
      artifactPath: relativePath(qualification.artifactPath, "qualification.artifactPath"),
      artifactSha256,
      protectedFiles,
    },
    provenance: jsonRecord(source.provenance, "provenance"),
  };
}

function parseConfiguration(value: unknown, label: string): MigrationPlanCell["configuration"] {
  const configuration = jsonRecord(value, label);
  const llm = {
    ...(Object.fromEntries(
      LLM_RUN_CONFIG_KEYS.filter((key) => configuration[key] !== undefined).map((key) => [
        key,
        configuration[key],
      ]),
    ) as unknown as LlmRunConfig),
    model: string(configuration.model, `${label}.model`),
  };
  try {
    validateLlmRunConfig(llm);
  } catch (error) {
    throw new Error(`${label}: ${(error as Error).message}`);
  }
  return { ...configuration, ...llm };
}

export function parseMigrationPlan(value: unknown): MigrationPlan {
  const source = record(value, "Migration-Plan");
  if (source.schemaVersion !== MIGRATION_PLAN_SCHEMA) {
    throw new Error(`Migration-Plan benötigt schemaVersion=${MIGRATION_PLAN_SCHEMA}`);
  }
  assertExactKeys(
    source,
    ["schemaVersion", "matrixId", "createdAt", "execution", "tasks", "cells", "provenance"],
    "Migration-Plan",
  );
  const matrixId = string(source.matrixId, "matrixId");
  if (!ID.test(matrixId)) throw new Error("matrixId ist ungültig");
  const createdAt = string(source.createdAt, "createdAt");
  if (!Number.isFinite(Date.parse(createdAt))) throw new Error("createdAt ist kein ISO-Zeitpunkt");

  const execution = record(source.execution, "execution");
  assertExactKeys(
    execution,
    ["repetitions", "concurrency", "ordering", "seed", "stopOnFailure", "scheduling"],
    "execution",
  );
  if (execution.ordering !== "cell-major" && execution.ordering !== "task-major-rotating") {
    throw new Error("execution.ordering ist ungültig");
  }
  if (
    execution.scheduling !== undefined &&
    !(MIGRATION_SCHEDULINGS as readonly unknown[]).includes(execution.scheduling)
  ) {
    throw new Error(`execution.scheduling muss ${MIGRATION_SCHEDULINGS.join(" oder ")} sein`);
  }

  if (!Array.isArray(source.tasks) || source.tasks.length === 0) {
    throw new Error("tasks muss eine nichtleere Liste sein");
  }
  const tasks = source.tasks.map((value, index) => {
    const task = record(value, `tasks[${index}]`);
    assertExactKeys(task, ["taskPath"], `tasks[${index}]`);
    return { taskPath: relativePath(task.taskPath, `tasks[${index}].taskPath`) };
  });
  if (new Set(tasks.map((task) => task.taskPath)).size !== tasks.length) {
    throw new Error("tasks enthält doppelte taskPath-Werte");
  }

  if (!Array.isArray(source.cells) || source.cells.length === 0) {
    throw new Error("cells muss eine nichtleere Liste sein");
  }
  const ids = new Set<string>();
  const experimentIds = new Set<string>();
  const cells = source.cells.map((value, index) => {
    const cell = record(value, `cells[${index}]`);
    assertExactKeys(
      cell,
      ["id", "experimentId", "title", "description", "tags", "promptPrefix", "configuration"],
      `cells[${index}]`,
    );
    const id = string(cell.id, `cells[${index}].id`);
    const experimentId = string(cell.experimentId, `cells[${index}].experimentId`);
    if (!ID.test(id) || ids.has(id)) throw new Error(`cells[${index}].id ist ungültig/doppelt`);
    if (!ID.test(experimentId) || experimentIds.has(experimentId)) {
      throw new Error(`cells[${index}].experimentId ist ungültig/doppelt`);
    }
    ids.add(id);
    experimentIds.add(experimentId);
    return {
      id,
      experimentId,
      title: string(cell.title, `cells[${index}].title`),
      description: string(cell.description, `cells[${index}].description`),
      tags: stringList(cell.tags, `cells[${index}].tags`),
      promptPrefix:
        cell.promptPrefix === null
          ? null
          : string(cell.promptPrefix, `cells[${index}].promptPrefix`),
      configuration: parseConfiguration(cell.configuration, `cells[${index}].configuration`),
    };
  });

  return {
    schemaVersion: MIGRATION_PLAN_SCHEMA,
    matrixId,
    createdAt,
    execution: {
      repetitions: integer(execution.repetitions, "execution.repetitions", 1),
      concurrency: integer(execution.concurrency, "execution.concurrency", 1),
      ordering: execution.ordering,
      seed: string(execution.seed, "execution.seed"),
      ...(execution.stopOnFailure === undefined
        ? {}
        : { stopOnFailure: boolean(execution.stopOnFailure, "execution.stopOnFailure") }),
      ...(execution.scheduling === undefined
        ? {}
        : { scheduling: execution.scheduling as MigrationScheduling }),
    },
    tasks,
    cells,
    provenance: jsonRecord(source.provenance, "provenance"),
  };
}

export function loadMigrationPlan(
  bundleRoot: string,
  planPath: string,
): {
  plan: MigrationPlan;
  tasks: Array<{ path: string; manifest: MigrationTaskManifest }>;
} {
  const absolutePlan = resolveInside(bundleRoot, planPath, "Migration-Plan");
  const plan = parseMigrationPlan(JSON.parse(fs.readFileSync(absolutePlan, "utf8")));
  const tasks = plan.tasks.map((reference) => {
    const taskPath = resolveInside(bundleRoot, reference.taskPath, "Migration-Task");
    const manifest = parseMigrationTask(JSON.parse(fs.readFileSync(taskPath, "utf8")));
    resolveInside(
      bundleRoot,
      manifest.workspace.layerPath,
      `${manifest.taskId}: workspace.layerPath`,
    );
    resolveInside(
      bundleRoot,
      manifest.qualification.artifactPath,
      `${manifest.taskId}: qualification`,
    );
    for (const source of manifest.sourceFiles) {
      resolveInside(bundleRoot, source.path, `${manifest.taskId}: sourceFiles`);
    }
    for (const initialization of manifest.workspace.initialization) {
      resolveInside(bundleRoot, initialization.sourcePath, `${manifest.taskId}: Initialisierung`);
    }
    return { path: reference.taskPath, manifest };
  });
  if (new Set(tasks.map((task) => task.manifest.taskId)).size !== tasks.length) {
    throw new Error("Migration-Plan enthält doppelte taskId-Werte");
  }
  return { plan, tasks };
}
