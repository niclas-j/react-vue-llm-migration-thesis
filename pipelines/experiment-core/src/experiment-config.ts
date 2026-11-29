import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { hashFile, readJsonFile, sha256Bytes } from "./fs.js";
import {
  assertExactKeys,
  boolean,
  enumValue,
  integer,
  record,
  relativePath,
  sha256Hex,
} from "./schema.js";
import {
  LLM_SAMPLING_KEYS,
  validateLlmRunConfig,
  type LlmRunConfig,
  type LlmSamplingConfig,
} from "./config.js";
import { MIGRATION_DIRECTIONS } from "./migration-direction.js";
import { assertProviderSupportsToolCalling } from "./llm.js";
import {
  DEFAULT_TEST_VISIBILITY,
  TEST_VISIBILITIES,
  TEST_VISIBILITY_REQUIREMENT,
  type TestVisibility,
} from "./test-visibility.js";
import { PRE_ANALYSIS_REQUIREMENT } from "./pre-analysis.js";
import {
  HARNESS_STRATEGY_KEYS,
  STAGED_PROMPT_REQUIREMENTS,
  assertMigrationStrategyNotRemoved,
  assertPreAnalysisTestVisibility,
  assertStagedTestVisibility,
  resolveMigrationStrategy,
  type MigrationStrategy,
  type PreAnalysis,
  type PreAnalysisTestVisibility,
  type ImportExtensionRewrite,
  type EditMatching,
  type PostPassWorkspace,
  type ClosureImportContext,
  type SnapshotFeedback,
  type ResolutionFeedback,
  type DependencyInterfaceFeedback,
  type TypecheckScope,
  DEFAULT_TYPECHECK_SCOPE,
  type VersionTypecheck,
  type VersionBuild,
  type WorkspaceFidelity,
  type DegenerationReroll,
  type StaticErrorScope,
  type TestfileStallTermination,
  type ModuleClosureFeedback,
  type JsxExtensionRename,
  type HelperFiles,
  type RepairResponseFormat,
  type AgentCheckBudget,
  type AgentFinishGuard,
  type AgentFinishTool,
  type StagedRepairContext,
  type AgentTestBudget,
  type AgentMissingOutputHint,
  type SolverMode,
  type RepairContext,
  type FailureContextFiles,
  type FailureStackFrames,
  type StagnationTermination,
  type EditErrorFeedback,
  type NoEditFeedback,
  type CollectionErrorLocation,
  type InstalledPackages,
  type EnvironmentStubs,
  INSTALLED_PACKAGES_REQUIREMENT,
  DEFAULT_INSTALLED_PACKAGES,
  ADVISOR_PROMPT_FIELDS,
  ADVISOR_PROMPT_REQUIREMENTS,
  HARNESS_DEFAULTS_V1,
  HARNESS_DEFAULTS_V2,
  type HarnessDefaults,
} from "./migration-strategy.js";
import type { MigrationCorpus } from "./migration-lifecycle.js";
import {
  CONVERSATION_PROMPT_FIELDS,
  MIGRATION_SCHEDULINGS,
  type MigrationPlan,
} from "./migration-task.js";
import { safeName } from "./identifiers.js";

export type ModelAgnosticTuning = Omit<LlmRunConfig, "provider" | "model">;

export const MIGRATION_PROMPT_SCHEMAS = {
  "version-migration-prompt-v1": "version",
  "version-migration-prompt-v2": "version",
  "framework-migration-prompt-v1": "framework",
  "framework-agent-prompt-v1": "framework",
} as const;

/** Promptschema des Agentenmodus (`harness.solverMode=tool-loop`): nur System- und Initialprompt,
 *  Reparaturrunden steuert das Modell selbst über Werkzeugaufrufe. */
export const AGENT_PROMPT_SCHEMA = "framework-agent-prompt-v1" as const;

export type MigrationPromptSchema = keyof typeof MIGRATION_PROMPT_SCHEMAS;
export type MigrationPromptStrand = (typeof MIGRATION_PROMPT_SCHEMAS)[MigrationPromptSchema];

interface MigrationPromptProfileBase {
  name: string;
  description: string;
  system: string;
  initial: string;
  retryStatic: string;
  retryAssertion: string;
  /** Opening message of a stage conversation; used only with `migrationStrategy: "staged"`. */
  stagedInitial?: string;
  /** Nur für `preAnalysis: "brief"`; fehlen bei allen bestehenden Profilen. */
  preAnalysisSystem?: string;
  preAnalysisInstruction?: string;
  /** Nur für `preAnalysis: "placebo"`. */
  preAnalysisPlacebo?: string;
  /** Nur für `repairResponseFormat: "search-replace"`: Systemprompt der Reparaturrunden. Das Feld
   *  kennzeichnet zugleich die Vorlage als Edit-Vorlage; fehlt bei allen bestehenden Profilen. */
  retrySystem?: string;
  /** Nur für `repairContext: "conversation"`: Rückmeldevorlagen des Gesprächsmodus und die
   *  einmalige Edit-Formatanweisung; fehlen bei allen bestehenden Profilen. */
  retryConversationStatic?: string;
  retryConversationAssertion?: string;
  conversationEditFormat?: string;
  /** Only for `harness.advisorModel`: system prompt and request of the advisor call and the block
   *  that hands its diagnosis to the worker. */
  advisorSystem?: string;
  advisorRequest?: string;
  advisorHandover?: string;
  sourcePath: string;
  sourceSha256: string;
}

export interface VersionMigrationPromptProfile extends MigrationPromptProfileBase {
  schemaVersion: "version-migration-prompt-v1" | "version-migration-prompt-v2";
}

export interface FrameworkMigrationPromptProfile extends MigrationPromptProfileBase {
  schemaVersion: "framework-migration-prompt-v1" | typeof AGENT_PROMPT_SCHEMA;
}

/** Beide Stränge tragen dieselbe Feldstruktur; unterschieden wird ausschließlich über die
 *  schemaVersion, damit ein Versionsprompt nie eine Framework-Richtung fährt (und umgekehrt). */
export type MigrationPromptProfile =
  | VersionMigrationPromptProfile
  | FrameworkMigrationPromptProfile;

export function migrationPromptStrand(profile: MigrationPromptProfile): MigrationPromptStrand {
  return MIGRATION_PROMPT_SCHEMAS[profile.schemaVersion];
}

/** Promptdatei laden und prüfen — geteilt von der Ordner-Config (v1) und `experiment.json`. */
export function loadMigrationPromptProfile(promptSourcePath: string): MigrationPromptProfile {
  if (!existsSync(promptSourcePath)) {
    throw new Error(`Promptdatei der Experimentkonfiguration fehlt: ${promptSourcePath}`);
  }
  let promptRaw: unknown;
  try {
    promptRaw = readJsonFile(promptSourcePath);
  } catch (error) {
    throw new Error(`Promptprofil ist kein gültiges JSON: ${promptSourcePath}`, { cause: error });
  }
  const promptDefinition = record(promptRaw, "Promptprofil");
  assertExactKeys(
    promptDefinition,
    [
      "schemaVersion",
      "name",
      "description",
      "system",
      "initial",
      "retryStatic",
      "retryAssertion",
      "stagedInitial",
      "preAnalysisSystem",
      "preAnalysisInstruction",
      "preAnalysisPlacebo",
      "retrySystem",
      ...CONVERSATION_PROMPT_FIELDS,
      ...ADVISOR_PROMPT_FIELDS,
    ],
    "Promptprofil",
  );
  const promptSchema = promptDefinition.schemaVersion as MigrationPromptSchema;
  if (!Object.hasOwn(MIGRATION_PROMPT_SCHEMAS, String(promptSchema))) {
    throw new Error(`Promptprofil hat eine unbekannte schemaVersion: ${promptSourcePath}`);
  }
  const promptName = safeName(promptDefinition.name, "Promptname", 128);
  if (typeof promptDefinition.description !== "string" || !promptDefinition.description.trim()) {
    throw new Error("Promptprofil benötigt eine Beschreibung");
  }
  if (promptSchema === AGENT_PROMPT_SCHEMA) {
    return loadAgentPromptProfile(promptDefinition, promptName, promptSourcePath);
  }
  for (const field of ["system", "initial", "retryStatic", "retryAssertion"] as const) {
    if (typeof promptDefinition[field] !== "string" || !promptDefinition[field].trim()) {
      throw new Error(`Promptprofil benötigt ${field}`);
    }
  }
  const requiredPlaceholders: Record<
    Exclude<MigrationPromptSchema, typeof AGENT_PROMPT_SCHEMA>,
    Record<string, string[]>
  > = {
    "version-migration-prompt-v1": {
      system: ["FRAMEWORK", "FROM_MAJOR", "TO_MAJOR"],
      initial: [
        "FRAMEWORK",
        "FROM_MAJOR",
        "TO_MAJOR",
        "STAGE",
        "ENTRY_FILE",
        "ENTRY_SYMBOL",
        "DEPENDENCY_BLOCK",
        "SOURCE_BLOCKS",
        "EXPORTS_BLOCK",
        "SYNTHESIZED_TESTS_BLOCK",
      ],
      retryStatic: ["ERROR", "CURRENT_FILES"],
      retryAssertion: ["FAILURES", "CURRENT_FILES"],
    },
    "version-migration-prompt-v2": {
      system: ["FRAMEWORK", "FROM_MAJOR", "TO_MAJOR"],
      initial: [
        "FRAMEWORK",
        "FROM_MAJOR",
        "TO_MAJOR",
        "DEPENDENCY_BLOCK",
        "SOURCE_BLOCKS",
        "EXPORTS_BLOCK",
      ],
      retryStatic: ["ERROR", "ERROR_KIND", "CURRENT_FILES"],
      retryAssertion: ["FAILURES", "CURRENT_FILES"],
    },
    "framework-migration-prompt-v1": {
      system: ["SOURCE_FRAMEWORK", "TARGET_FRAMEWORK", "TARGET_IMPORT_NOTE"],
      // O3_TESTS_BLOCK ist bewusst optional: Sichtbarkeit der Quell-Tests ist seit den
      // framework20x2-Experimenten eine Promptprofil-Entscheidung (Angleichung an den
      // Version-Strang, testVisibility als einziger Sichtbarkeitsfaktor).
      initial: ["AGNOSTIC_BLOCK", "COUPLED_DEPS_BLOCK", "SOURCE_MODULES_BLOCK", "FILE_SPECS"],
      retryStatic: ["ERROR", "ERROR_KIND", "CURRENT_FILES", "SOURCE_MODULES_BLOCK", "FILE_SPECS"],
      retryAssertion: ["FAILURES", "CURRENT_FILES", "SOURCE_MODULES_BLOCK", "FILE_SPECS"],
    },
  };
  // Eine Edit-Vorlage listet in den Reparaturrunden keine vollständig auszugebenden Dateien.
  const editVorlage = promptDefinition.retrySystem !== undefined;
  const entbehrlich: Readonly<Record<string, readonly string[]>> = editVorlage
    ? REPAIR_EDIT_OPTIONAL_PLACEHOLDERS
    : {};
  for (const [field, placeholders] of Object.entries(requiredPlaceholders[promptSchema])) {
    const template = promptDefinition[field] as string;
    const missing = placeholders.filter(
      (placeholder) =>
        !templateHasPlaceholder(template, placeholder) &&
        !entbehrlich[field]?.includes(placeholder),
    );
    if (missing.length) {
      throw new Error(`Promptprofil ${field} benötigt Platzhalter: ${missing.join(", ")}`);
    }
  }
  for (const field of [
    "stagedInitial",
    "preAnalysisSystem",
    "preAnalysisInstruction",
    "preAnalysisPlacebo",
    "retrySystem",
    ...CONVERSATION_PROMPT_FIELDS,
    ...ADVISOR_PROMPT_FIELDS,
  ] as const) {
    if (promptDefinition[field] === undefined) continue;
    if (typeof promptDefinition[field] !== "string" || !promptDefinition[field].trim()) {
      throw new Error(`Promptprofil benötigt ${field}`);
    }
    if (
      promptSchema !== "framework-migration-prompt-v1" &&
      !(promptSchema === "version-migration-prompt-v2" && VERSION_V2_PROMPT_FIELDS.has(field))
    ) {
      throw new Error(`Promptprofil ${field} ist nur im Framework-Strang zulässig`);
    }
  }
  if (editVorlage) {
    const retrySystem = promptDefinition.retrySystem as string;
    const fehlend = [
      ...requiredPlaceholders[promptSchema].system.map((placeholder) => `{{${placeholder}}}`),
      ...REPAIR_EDIT_MARKERS,
    ].filter((teil) => !retrySystem.includes(teil));
    if (fehlend.length) {
      throw new Error(`Promptprofil retrySystem benötigt: ${fehlend.join(", ")}`);
    }
  }
  assertConversationPromptFields(promptDefinition);
  const promptSourceSha256 = hashFile(promptSourcePath);
  return {
    schemaVersion: promptSchema,
    name: promptName,
    description: promptDefinition.description,
    system: promptDefinition.system as string,
    initial: promptDefinition.initial as string,
    retryStatic: promptDefinition.retryStatic as string,
    retryAssertion: promptDefinition.retryAssertion as string,
    ...(promptDefinition.stagedInitial === undefined
      ? {}
      : { stagedInitial: promptDefinition.stagedInitial as string }),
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
        .filter((field) => promptDefinition[field] !== undefined)
        .map((field) => [field, promptDefinition[field] as string]),
    ),
    sourcePath: promptSourcePath,
    sourceSha256: promptSourceSha256,
  };
}

/** Repair-edit, conversation and advisor fields of a v2 version profile; staged and pre-analysis
 *  fields stay framework-only. */
const VERSION_V2_PROMPT_FIELDS: ReadonlySet<string> = new Set([
  "retrySystem",
  ...CONVERSATION_PROMPT_FIELDS,
  ...ADVISOR_PROMPT_FIELDS,
]);

/** `{{ERROR_SUMMARY}}` (a full sentence per error kind) may stand in for the raw `{{ERROR_KIND}}`. */
const PLACEHOLDER_ALTERNATIVES: Readonly<Record<string, readonly string[]>> = {
  ERROR_KIND: ["ERROR_SUMMARY"],
};

export function templateHasPlaceholder(template: string, placeholder: string): boolean {
  return [placeholder, ...(PLACEHOLDER_ALTERNATIVES[placeholder] ?? [])].some((name) =>
    template.includes(`{{${name}}}`),
  );
}

/** Pflichtplatzhalter der Rückmeldevorlagen. Bewusst ohne Quellmodule und Gesamtstand: das Gespräch
 *  trägt sie bereits, die Rückmeldung zeigt nur Neues. */
export const CONVERSATION_PROMPT_PLACEHOLDERS = {
  retryConversationStatic: [
    "ERROR",
    "ERROR_KIND",
    "CONTEXT_FILES_BLOCK",
    "CHANGED_FILES_BLOCK",
    "EDIT_FORMAT_BLOCK",
  ],
  retryConversationAssertion: [
    "FAILURES",
    "FAILING_TEST_SOURCES",
    "CONTEXT_FILES_BLOCK",
    "CHANGED_FILES_BLOCK",
    "EDIT_FORMAT_BLOCK",
  ],
} as const;

function assertConversationPromptFields(promptDefinition: Record<string, unknown>): void {
  const present = CONVERSATION_PROMPT_FIELDS.filter(
    (field) => promptDefinition[field] !== undefined,
  );
  if (!present.length) return;
  if (present.length !== CONVERSATION_PROMPT_FIELDS.length) {
    throw new Error(
      `Promptprofil benötigt die Gesprächsfelder ${CONVERSATION_PROMPT_FIELDS.join(", ")} gemeinsam`,
    );
  }
  if (promptDefinition.retrySystem === undefined) {
    throw new Error("Promptprofil mit Gesprächsfeldern muss eine Edit-Vorlage (retrySystem) sein");
  }
  for (const [field, placeholders] of Object.entries(CONVERSATION_PROMPT_PLACEHOLDERS)) {
    const template = promptDefinition[field] as string;
    const missing = placeholders.filter(
      (placeholder) => !templateHasPlaceholder(template, placeholder),
    );
    if (missing.length) {
      throw new Error(`Promptprofil ${field} benötigt Platzhalter: ${missing.join(", ")}`);
    }
  }
  const editFormat = promptDefinition.conversationEditFormat as string;
  const fehlend = REPAIR_EDIT_MARKERS.filter((marker) => !editFormat.includes(marker));
  if (fehlend.length) {
    throw new Error(`Promptprofil conversationEditFormat benötigt: ${fehlend.join(", ")}`);
  }
}

/** Faktor und Vorlage müssen zusammenpassen: ohne Gesprächsvorlage fehlten die Rückmeldetexte, eine
 *  Gesprächsvorlage im zustandslosen Modus wäre ein stiller Fehlarm. */
export function assertPromptSupportsRepairContext(
  promptProfile: MigrationPromptProfile,
  repairContext: RepairContext,
): void {
  const conversationTemplate = promptProfile.retryConversationStatic !== undefined;
  if (repairContext === "conversation" && !conversationTemplate) {
    throw new Error(
      `harness.repairContext=conversation benötigt die Felder ${CONVERSATION_PROMPT_FIELDS.join(", ")} im Promptprofil ${promptProfile.name}`,
    );
  }
  if (repairContext !== "conversation" && conversationTemplate) {
    throw new Error(
      `Promptprofil ${promptProfile.name} ist eine Gesprächsvorlage und benötigt harness.repairContext=conversation`,
    );
  }
}

/** Pflichtplatzhalter des Agentenprompts; `FILE_SPECS` entfällt, weil die erlaubten Zieldateien im
 *  Umgebungsblock stehen. */
const AGENT_PROMPT_PLACEHOLDERS = {
  system: ["SOURCE_FRAMEWORK", "TARGET_FRAMEWORK", "TARGET_IMPORT_NOTE"],
  initial: [
    "AGNOSTIC_BLOCK",
    "COUPLED_DEPS_BLOCK",
    "SOURCE_MODULES_BLOCK",
    "AGENT_ENVIRONMENT_BLOCK",
  ],
} as const;

function loadAgentPromptProfile(
  promptDefinition: Record<string, unknown>,
  promptName: string,
  promptSourcePath: string,
): MigrationPromptProfile {
  assertExactKeys(
    promptDefinition,
    ["schemaVersion", "name", "description", "system", "initial"],
    "Promptprofil",
  );
  for (const [field, placeholders] of Object.entries(AGENT_PROMPT_PLACEHOLDERS)) {
    const template = promptDefinition[field];
    if (typeof template !== "string" || !template.trim()) {
      throw new Error(`Promptprofil benötigt ${field}`);
    }
    const missing = placeholders.filter((placeholder) => !template.includes(`{{${placeholder}}}`));
    if (missing.length) {
      throw new Error(`Promptprofil ${field} benötigt Platzhalter: ${missing.join(", ")}`);
    }
  }
  return {
    schemaVersion: AGENT_PROMPT_SCHEMA,
    name: promptName,
    description: promptDefinition.description as string,
    system: promptDefinition.system as string,
    initial: promptDefinition.initial as string,
    retryStatic: "",
    retryAssertion: "",
    sourcePath: promptSourcePath,
    sourceSha256: hashFile(promptSourcePath),
  };
}

/** Agentenmodus und Agentenprompt gehören zusammen: ein Einzelschuss-Prompt hätte keine
 *  Werkzeuganweisung, ein Agentenprompt keine Reparaturvorlagen. */
export function assertPromptSupportsSolverMode(
  promptProfile: MigrationPromptProfile,
  solverMode: SolverMode,
): void {
  const agentPrompt = promptProfile.schemaVersion === AGENT_PROMPT_SCHEMA;
  if (solverMode === "tool-loop" && !agentPrompt) {
    throw new Error(
      `harness.solverMode=tool-loop benötigt ein Promptprofil mit schemaVersion ${AGENT_PROMPT_SCHEMA} (geladen: ${promptProfile.name})`,
    );
  }
  if (solverMode !== "tool-loop" && agentPrompt) {
    throw new Error(
      `Promptprofil ${promptProfile.name} ist ein Agentenprompt (${AGENT_PROMPT_SCHEMA}) und benötigt harness.solverMode=tool-loop`,
    );
  }
}

/** Platzhalter, die in den Reparaturvorlagen einer Edit-Vorlage (`retrySystem` gesetzt) entfallen
 *  dürfen: dort fordert keine Runde die vollständige Dateiliste an. */
const REPAIR_EDIT_OPTIONAL_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  retryStatic: ["FILE_SPECS"],
  retryAssertion: ["FILE_SPECS"],
};

/** Ohne die Markerbeschreibung wüsste das Modell nicht, in welchem Format der Runner Edits liest. */
const REPAIR_EDIT_MARKERS = ["// === EDIT: ", "<<<<<<< SEARCH", ">>>>>>> REPLACE"] as const;

const MIGRATION_DIRECTION_BY_ID = new Map(
  MIGRATION_DIRECTIONS.map((direction) => [direction.canonical, direction] as const),
);

/** Ein Datensatz fährt genau einen Strang; gemischte Version-/Framework-Korpora sind nicht planbar,
 *  weil Promptvertrag, Taskkompilierung und Dependency-Vertrag je Strang verschieden sind. */
export function datasetStrand(corpus: Pick<MigrationCorpus, "selected">): MigrationPromptStrand {
  const strands = new Set(
    corpus.selected.map((selected) => {
      const definition = MIGRATION_DIRECTION_BY_ID.get(selected.direction);
      if (!definition) throw new Error(`Unbekannte Richtung: ${selected.direction}`);
      return definition.strand;
    }),
  );
  if (strands.size > 1) {
    throw new Error(
      `Gemischte Version- und Framework-Richtungen sind in einem Experiment nicht planbar: ${[...new Set(corpus.selected.map((selected) => selected.direction))].sort().join(", ")}`,
    );
  }
  const [strand] = strands;
  if (!strand) throw new Error("Korpus enthält keine gezogenen Symbole");
  return strand;
}

/** Der Promptvertrag muss zum Strang des Datensatzes passen — in beide Richtungen. */
export function assertPromptStrandMatches(
  promptProfile: MigrationPromptProfile,
  strand: MigrationPromptStrand,
  directions: readonly string[],
): void {
  const promptStrand = migrationPromptStrand(promptProfile);
  if (promptStrand === strand) return;
  const erwartet =
    strand === "framework" ? "Framework-Promptkonfiguration" : "Versionsmigrationsprompt";
  const geladen = promptStrand === "framework" ? "Framework-Prompt" : "Versionsmigrationsprompt";
  throw new Error(
    `Experimentkonfiguration ${promptProfile.name} enthält einen ${geladen}; ${[...new Set(directions)].sort().join(", ")} benötigt eine vollständige ${erwartet}`,
  );
}

/** Ohne den passenden Platzhalter liefe ein Experiment still ohne den Faktor `testVisibility`. */
export function assertPromptSupportsTestVisibility(
  promptProfile: MigrationPromptProfile,
  testVisibility: TestVisibility,
): void {
  const requirement = TEST_VISIBILITY_REQUIREMENT[testVisibility];
  if (!requirement) return;
  if (!promptProfile[requirement.field].includes(`{{${requirement.placeholder}}}`)) {
    throw new Error(
      `harness.testVisibility=${testVisibility} benötigt den Platzhalter {{${requirement.placeholder}}} im ${requirement.field}-Template des Promptprofils ${promptProfile.name}`,
    );
  }
}

/** Ohne den Platzhalter liefe ein Experiment still ohne den Faktor `closureImportContext`. */
export function assertPromptSupportsClosureImportContext(
  promptProfile: MigrationPromptProfile,
  closureImportContext: ClosureImportContext,
): void {
  if (closureImportContext === "off") return;
  if (!promptProfile.initial.includes("{{CLOSURE_IMPORTS_BLOCK}}")) {
    throw new Error(
      `harness.closureImportContext=${closureImportContext} benötigt den Platzhalter {{CLOSURE_IMPORTS_BLOCK}} im initial-Template des Promptprofils ${promptProfile.name}`,
    );
  }
}

/** Without the placeholder an experiment would silently run without the factor `installedPackages`. */
export function assertPromptSupportsInstalledPackages(
  promptProfile: MigrationPromptProfile,
  installedPackages: InstalledPackages,
): void {
  const requirement = INSTALLED_PACKAGES_REQUIREMENT[installedPackages];
  if (!requirement) return;
  if (!promptProfile[requirement.field].includes(`{{${requirement.placeholder}}}`)) {
    throw new Error(
      `harness.installedPackages=${installedPackages} benötigt den Platzhalter {{${requirement.placeholder}}} im ${requirement.field}-Template des Promptprofils ${promptProfile.name}`,
    );
  }
}

/** Pflichtfelder je Voranalyse-Modus; ohne sie liefe der Faktor still ins Leere. */
const PRE_ANALYSIS_PROMPT_FIELDS: Record<
  PreAnalysis,
  ReadonlyArray<"preAnalysisSystem" | "preAnalysisInstruction" | "preAnalysisPlacebo">
> = {
  off: [],
  brief: ["preAnalysisSystem", "preAnalysisInstruction"],
  placebo: ["preAnalysisPlacebo"],
};

/** Ohne Promptfelder und Platzhalter liefe ein Experiment still ohne den Faktor `preAnalysis`. */
export function assertPromptSupportsPreAnalysis(
  promptProfile: MigrationPromptProfile,
  preAnalysis: PreAnalysis,
): void {
  const requirement = PRE_ANALYSIS_REQUIREMENT[preAnalysis];
  if (!requirement) return;
  if (migrationPromptStrand(promptProfile) !== "framework") {
    throw new Error(
      `harness.preAnalysis=${preAnalysis} ist nur im Framework-Strang zulässig (Promptprofil ${promptProfile.name})`,
    );
  }
  for (const field of PRE_ANALYSIS_PROMPT_FIELDS[preAnalysis]) {
    if (promptProfile[field] === undefined) {
      throw new Error(
        `harness.preAnalysis=${preAnalysis} benötigt das Feld ${field} im Promptprofil ${promptProfile.name}`,
      );
    }
  }
  if (!promptProfile[requirement.field].includes(`{{${requirement.placeholder}}}`)) {
    throw new Error(
      `harness.preAnalysis=${preAnalysis} benötigt den Platzhalter {{${requirement.placeholder}}} im ${requirement.field}-Template des Promptprofils ${promptProfile.name}`,
    );
  }
}

/** Faktor und Vorlage müssen zusammenpassen: Edit-Runden mit der Anweisung „alle Dateien erneut
 *  ausgeben" wären ebenso ein stiller Fehlarm wie Vollausgabe-Runden mit Edit-Anweisung. */
export function assertPromptSupportsRepairResponseFormat(
  promptProfile: MigrationPromptProfile,
  repairResponseFormat: RepairResponseFormat,
): void {
  const editVorlage = promptProfile.retrySystem !== undefined;
  if (
    repairResponseFormat === "search-replace" &&
    promptProfile.schemaVersion === "version-migration-prompt-v1"
  ) {
    throw new Error(
      "harness.repairResponseFormat=search-replace wird im Versionsstrang nur mit einem Promptprofil version-migration-prompt-v2 unterstützt",
    );
  }
  if (repairResponseFormat === "search-replace" && !editVorlage) {
    throw new Error(
      `harness.repairResponseFormat=search-replace benötigt das Feld retrySystem im Promptprofil ${promptProfile.name}`,
    );
  }
  if (repairResponseFormat !== "search-replace" && editVorlage) {
    throw new Error(
      `Promptprofil ${promptProfile.name} ist eine Edit-Vorlage (retrySystem) und benötigt harness.repairResponseFormat=search-replace`,
    );
  }
}

/** The per-round typecheck plan is compiled only for version tasks; the framework strand keeps its
 *  own typecheck. In the version strand the scope only matters for the per-round typecheck. */
export function assertStrandSupportsVersionTypecheck(
  promptProfile: MigrationPromptProfile,
  versionTypecheck: VersionTypecheck | undefined,
  typecheckScope: TypecheckScope,
): void {
  const strand = migrationPromptStrand(promptProfile);
  if (strand !== "version") {
    if (versionTypecheck !== undefined && versionTypecheck !== "post-pass") {
      throw new Error(
        `harness.versionTypecheck=${versionTypecheck} is only available in the version strand (prompt profile ${promptProfile.name})`,
      );
    }
    return;
  }
  if (versionTypecheck !== "per-round" && typecheckScope !== DEFAULT_TYPECHECK_SCOPE) {
    throw new Error(
      `harness.typecheckScope=${typecheckScope} requires harness.versionTypecheck=per-round in the version strand (prompt profile ${promptProfile.name})`,
    );
  }
}

/** The post-pass build exists only in the version strand. */
export function assertStrandSupportsVersionBuild(
  promptProfile: MigrationPromptProfile,
  versionBuild: VersionBuild | undefined,
): void {
  if (
    migrationPromptStrand(promptProfile) !== "version" &&
    versionBuild !== undefined &&
    versionBuild !== "gate"
  ) {
    throw new Error(
      `harness.versionBuild=${versionBuild} is only available in the version strand (prompt profile ${promptProfile.name})`,
    );
  }
}

/** Without the stage template a staged experiment would run without any stage information. */
export function assertPromptSupportsMigrationStrategy(
  promptProfile: MigrationPromptProfile,
  strategy: MigrationStrategy,
  installedPackages: InstalledPackages = DEFAULT_INSTALLED_PACKAGES,
): void {
  if (strategy !== "staged") return;
  if (migrationPromptStrand(promptProfile) !== "framework") {
    throw new Error(
      `harness.migrationStrategy=staged is only available in the framework strand (prompt profile ${promptProfile.name})`,
    );
  }
  const packages = INSTALLED_PACKAGES_REQUIREMENT[installedPackages];
  for (const requirement of [
    ...STAGED_PROMPT_REQUIREMENTS,
    ...(packages ? [{ field: "stagedInitial" as const, placeholder: packages.placeholder }] : []),
  ]) {
    const template = promptProfile[requirement.field];
    if (template === undefined) {
      throw new Error(
        `harness.migrationStrategy=staged requires the field ${requirement.field} in the prompt profile ${promptProfile.name}`,
      );
    }
    if (!template.includes(`{{${requirement.placeholder}}}`)) {
      throw new Error(
        `harness.migrationStrategy=staged requires the placeholder {{${requirement.placeholder}}} in the field ${requirement.field} of the prompt profile ${promptProfile.name}`,
      );
    }
  }
}

/** Without the advisor templates the advisor call would have neither request nor hand-over. */
export function assertPromptSupportsAdvisor(
  promptProfile: MigrationPromptProfile,
  advisorModel: string | undefined,
): void {
  if (advisorModel === undefined) return;
  for (const field of ADVISOR_PROMPT_FIELDS) {
    if (promptProfile[field] === undefined) {
      throw new Error(
        `harness.advisorModel requires the fields ${ADVISOR_PROMPT_FIELDS.join(", ")} in the prompt profile ${promptProfile.name}`,
      );
    }
  }
  for (const { field, placeholder } of ADVISOR_PROMPT_REQUIREMENTS) {
    if (!promptProfile[field]!.includes(`{{${placeholder}}}`)) {
      throw new Error(
        `harness.advisorModel requires the placeholder {{${placeholder}}} in the field ${field} of the prompt profile ${promptProfile.name}`,
      );
    }
  }
}

export const EXPERIMENT_CONFIG_SCHEMAS = ["experiment-config-v1", "experiment-config-v2"] as const;
export type ExperimentConfigSchema = (typeof EXPERIMENT_CONFIG_SCHEMAS)[number];
export const EXPERIMENT_CONFIG_SCHEMA_V1 = "experiment-config-v1" as const;
export const EXPERIMENT_CONFIG_SCHEMA = "experiment-config-v2" as const;

const HARNESS_DEFAULTS_BY_SCHEMA: Record<ExperimentConfigSchema, HarnessDefaults> = {
  "experiment-config-v1": HARNESS_DEFAULTS_V1,
  "experiment-config-v2": HARNESS_DEFAULTS_V2,
};
export const EXPERIMENT_CONFIG_FILE = "experiment.json";

export const EXPERIMENT_ORDERINGS = ["cell-major", "task-major-rotating"] as const;
export type ExperimentOrdering = (typeof EXPERIMENT_ORDERINGS)[number];

export type ExperimentTreatment = Pick<LlmRunConfig, "provider" | "model">;
export type ExperimentTuning = Pick<
  LlmRunConfig,
  | "temperature"
  | "thinking"
  | "reasoningEffort"
  | "reasoningMaxTokens"
  | "sendSamplingWithThinking"
  | "reasoningMode"
  | "chatTemplateReasoningEffort"
  | "providerRouting"
  | "maxOutputTokens"
  | "budgetN"
  | "budgetM"
  | "topP"
  | "topK"
  | "presencePenalty"
  | "samplingSeed"
>;
export type ExperimentExecution = MigrationPlan["execution"] &
  Pick<
    LlmRunConfig,
    | "requestTimeoutMs"
    | "llmMaxAttempts"
    | "llmBackoffBaseMs"
    | "llmBackoffMaxMs"
    | "llmRetryMaxWaitMs"
    | "llmBackoffJitter"
  > & {
    stopOnFailure: boolean;
    /** Fehlt das Feld, läuft das Experiment über alle Tasks des Datensatz-Bundles. */
    taskSubset?: readonly string[];
    /** Negative Auswahl: diese Task-IDs werden schon beim Planen aus dem Korpus genommen. */
    excludedTasks?: readonly string[];
    /** Continuation by replay: every run of the experiment continues the recorded run of the
     *  bundle with this content hash. Absent means a regular experiment. */
    replay?: ExperimentReplayReference;
  };

export interface ExperimentReplayReference {
  bundleSha256: string;
  /** Name of the experiment whose effective runs are continued. */
  sourceExperiment: string;
}

export interface ExperimentConfigDefinition {
  schemaVersion: ExperimentConfigSchema;
  name: string;
  description: string;
  /** bundleSha256 === null heißt: noch an kein konkretes Datensatz-Bundle gebunden. */
  dataset: { id: string; bundleSha256: string | null };
  prompt: { path: string; sha256: string };
  treatment: ExperimentTreatment;
  tuning: ExperimentTuning;
  execution: ExperimentExecution;
  /** Fehlt der Block, gilt `none`; die Datei bleibt dann byteidentisch zu bestehenden Konfigurationen. */
  harness?: {
    testVisibility: TestVisibility;
    migrationStrategy?: MigrationStrategy;
    stagedMaxStages?: number;
    stagedRepairContext?: StagedRepairContext;
    importExtensionRewrite?: ImportExtensionRewrite;
    editMatching?: EditMatching;
    degenerationReroll?: DegenerationReroll;
    staticErrorScope?: StaticErrorScope;
    testfileStallTermination?: TestfileStallTermination;
    moduleClosureFeedback?: ModuleClosureFeedback;
    postPassWorkspace?: PostPassWorkspace;
    closureImportContext?: ClosureImportContext;
    snapshotFeedback?: SnapshotFeedback;
    resolutionFeedback?: ResolutionFeedback;
    dependencyInterfaceFeedback?: DependencyInterfaceFeedback;
    typecheckScope?: TypecheckScope;
    workspaceFidelity?: WorkspaceFidelity;
    jsxExtensionRename?: JsxExtensionRename;
    helperFiles?: HelperFiles;
    repairResponseFormat?: RepairResponseFormat;
    preAnalysis?: PreAnalysis;
    preAnalysisTestVisibility?: PreAnalysisTestVisibility;
    solverMode?: SolverMode;
    agentToolOutputMaxChars?: number;
    agentCheckBudget?: AgentCheckBudget;
    agentMaxTurns?: number;
    agentFinishGuard?: AgentFinishGuard;
    agentFinishTool?: AgentFinishTool;
    agentTestBudget?: AgentTestBudget;
    agentMissingOutputHint?: AgentMissingOutputHint;
    repairContext?: RepairContext;
    failureContextFiles?: FailureContextFiles;
    failureStackFrames?: FailureStackFrames;
    stagnationTermination?: StagnationTermination;
    editErrorFeedback?: EditErrorFeedback;
    noEditFeedback?: NoEditFeedback;
    collectionErrorLocation?: CollectionErrorLocation;
    installedPackages?: InstalledPackages;
    environmentStubs?: EnvironmentStubs;
    testRunTimeoutMs?: number;
    testRunStallMs?: number;
    advisorModel?: string;
    advisorTrigger?: number;
    versionTypecheck?: VersionTypecheck;
    versionBuild?: VersionBuild;
  };
}

export interface ExperimentConfigProfile extends ExperimentConfigDefinition {
  /** Effektive Sichtbarkeit inklusive Default. */
  testVisibility: TestVisibility;
  /** Effektive Migrationsstrategie inklusive Defaults. */
  migrationStrategy: MigrationStrategy;
  stagedMaxStages: number;
  stagedRepairContext: StagedRepairContext;
  importExtensionRewrite: ImportExtensionRewrite;
  editMatching: EditMatching;
  degenerationReroll: DegenerationReroll;
  staticErrorScope: StaticErrorScope;
  testfileStallTermination: TestfileStallTermination;
  moduleClosureFeedback: ModuleClosureFeedback;
  postPassWorkspace: PostPassWorkspace;
  closureImportContext: ClosureImportContext;
  snapshotFeedback: SnapshotFeedback;
  resolutionFeedback: ResolutionFeedback;
  dependencyInterfaceFeedback: DependencyInterfaceFeedback;
  typecheckScope: TypecheckScope;
  workspaceFidelity: WorkspaceFidelity;
  jsxExtensionRename: JsxExtensionRename;
  helperFiles: HelperFiles;
  repairResponseFormat: RepairResponseFormat;
  preAnalysis: PreAnalysis;
  preAnalysisTestVisibility: PreAnalysisTestVisibility;
  solverMode: SolverMode;
  agentToolOutputMaxChars: number;
  agentCheckBudget: AgentCheckBudget;
  agentMaxTurns: number;
  agentFinishGuard: AgentFinishGuard;
  agentFinishTool: AgentFinishTool;
  agentTestBudget: AgentTestBudget;
  agentMissingOutputHint: AgentMissingOutputHint;
  repairContext: RepairContext;
  failureContextFiles: FailureContextFiles;
  failureStackFrames: FailureStackFrames;
  stagnationTermination: StagnationTermination;
  editErrorFeedback: EditErrorFeedback;
  noEditFeedback: NoEditFeedback;
  collectionErrorLocation: CollectionErrorLocation;
  installedPackages: InstalledPackages;
  environmentStubs: EnvironmentStubs;
  testRunTimeoutMs?: number;
  testRunStallMs?: number;
  advisorModel?: string;
  advisorTrigger?: number;
  versionTypecheck?: VersionTypecheck;
  versionBuild?: VersionBuild;
  sourcePath: string;
  configSha256: string;
  promptSha256: string;
  promptProfile: MigrationPromptProfile;
}

export interface ExperimentIdentity {
  experimentId: string;
  configSha256: string;
  promptSha256: string;
}

/** Feldreihenfolge der geschriebenen experiment.json — Konverter und Loader teilen sie, damit
 *  gleicher Input byteidentische Dateien und damit denselben configSha256 ergibt. */
export const EXPERIMENT_CONFIG_KEYS = [
  "schemaVersion",
  "name",
  "description",
  "dataset",
  "prompt",
  "treatment",
  "tuning",
  "execution",
  "harness",
] as const;

const EXPERIMENT_TUNING_KEYS = [
  "temperature",
  "thinking",
  "reasoningEffort",
  "reasoningMaxTokens",
  "sendSamplingWithThinking",
  "reasoningMode",
  "chatTemplateReasoningEffort",
  "providerRouting",
  "maxOutputTokens",
  "budgetN",
  "budgetM",
  ...LLM_SAMPLING_KEYS,
] as const;

const EXPERIMENT_EXECUTION_KEYS = [
  "repetitions",
  "concurrency",
  "ordering",
  "seed",
  "requestTimeoutMs",
  "llmMaxAttempts",
  "llmBackoffBaseMs",
  "llmBackoffMaxMs",
  "llmRetryMaxWaitMs",
  "llmBackoffJitter",
  "stopOnFailure",
  "scheduling",
  "taskSubset",
  "excludedTasks",
  "replay",
] as const;

function replayReference(value: unknown): ExperimentReplayReference | undefined {
  if (value === undefined) return undefined;
  const replay = record(value, "execution.replay");
  assertExactKeys(replay, ["bundleSha256", "sourceExperiment"], "execution.replay");
  return {
    bundleSha256: sha256Hex(replay.bundleSha256, "execution.replay.bundleSha256"),
    sourceExperiment: safeName(replay.sourceExperiment, "execution.replay.sourceExperiment", 128),
  };
}

/** Prüft eine Task-ID-Liste (`execution.taskSubset`, `execution.excludedTasks`); die Reihenfolge
 *  bleibt unverändert, weil sie in den Config-Hash eingeht. */
function taskIdList(value: unknown, feld: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const fehler = (grund: string) =>
    new Error(`${feld} muss eine nicht-leere Liste eindeutiger Task-IDs sein: ${grund}`);
  if (!Array.isArray(value)) throw fehler("kein Array");
  if (value.length === 0) throw fehler("leere Liste");
  const gesehen = new Set<string>();
  for (const [index, eintrag] of value.entries()) {
    if (typeof eintrag !== "string" || !eintrag.trim() || eintrag.trim() !== eintrag) {
      throw fehler(`leerer Eintrag an Position ${index}`);
    }
    if (gesehen.has(eintrag)) throw fehler(`Duplikat ${eintrag}`);
    gesehen.add(eintrag);
  }
  return value as readonly string[];
}

const LLM_RETRY_POLICY_KEYS = ["llmBackoffMaxMs", "llmRetryMaxWaitMs", "llmBackoffJitter"] as const;

/** Nur gesetzte Retry-Härtungsfelder; fehlen sie, bleibt die Konfiguration samt Hash byteidentisch. */
function definedRetryPolicy(
  source: Readonly<Partial<Record<(typeof LLM_RETRY_POLICY_KEYS)[number], unknown>>>,
): Partial<Pick<LlmRunConfig, (typeof LLM_RETRY_POLICY_KEYS)[number]>> {
  return Object.fromEntries(
    LLM_RETRY_POLICY_KEYS.filter((key) => source[key] !== undefined).map((key) => [
      key,
      source[key],
    ]),
  );
}

const OPT_IN_TUNING_KEYS = [
  "sendSamplingWithThinking",
  "reasoningMode",
  "providerRouting",
  "chatTemplateReasoningEffort",
] as const satisfies readonly (keyof LlmRunConfig)[];

/** Provider-Opt-ins (OpenRouter, Z.ai, vLLM-Chat-Template) nur übernehmen, wenn gesetzt; sonst
 *  bleiben Profil und Plan unverändert. */
export function definedOptInTuning(
  source: Readonly<Partial<Record<(typeof OPT_IN_TUNING_KEYS)[number], unknown>>>,
): Partial<Pick<LlmRunConfig, (typeof OPT_IN_TUNING_KEYS)[number]>> {
  return Object.fromEntries(
    OPT_IN_TUNING_KEYS.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
  );
}

/** Übernimmt nur tatsächlich gesetzte Sampling-Felder — ein `undefined` im Manifest wäre kein
 *  gültiger JSON-Wert und würde bestehende Konfigurationen nicht mehr byteidentisch abbilden. */
function definedSampling(
  source: Readonly<Partial<Record<keyof LlmSamplingConfig, unknown>>>,
): Partial<LlmSamplingConfig> {
  return Object.fromEntries(
    LLM_SAMPLING_KEYS.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
  );
}

/**
 * Lädt eine `experiment.json` (Schema experiment-config-v1 oder -v2). Overrides außerhalb des Schemas
 * werden auf jeder Ebene abgelehnt; die Bindung an den Prompt läuft ausschließlich über den Hash.
 */
export function loadExperimentConfigFile(filePath: string): ExperimentConfigProfile {
  if (!existsSync(filePath)) throw new Error(`Experimentkonfiguration fehlt: ${filePath}`);
  const bytes = readFileSync(filePath);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`Experimentkonfiguration ist kein gültiges JSON: ${filePath}`, {
      cause: error,
    });
  }
  const definition = record(raw, "Experimentkonfiguration");
  assertExactKeys(definition, EXPERIMENT_CONFIG_KEYS, "Experimentkonfiguration");
  if (!(EXPERIMENT_CONFIG_SCHEMAS as readonly unknown[]).includes(definition.schemaVersion)) {
    throw new Error(`Experimentkonfiguration hat eine unbekannte schemaVersion: ${filePath}`);
  }
  const schemaVersion = definition.schemaVersion as ExperimentConfigSchema;
  const name = safeName(definition.name, "Experimentname", 128);
  if (typeof definition.description !== "string" || !definition.description.trim()) {
    throw new Error("Experimentkonfiguration benötigt eine Beschreibung");
  }

  const dataset = record(definition.dataset, "dataset");
  assertExactKeys(dataset, ["id", "bundleSha256"], "dataset");
  const datasetId = safeName(dataset.id, "dataset.id", 128);
  const bundleSha256 =
    dataset.bundleSha256 === null ? null : sha256Hex(dataset.bundleSha256, "dataset.bundleSha256");

  // Before the prompt profile: a definition of a removed strategy carries prompt fields that no
  // longer exist and would otherwise fail on those instead of on the strategy.
  if (typeof definition.harness === "object" && definition.harness !== null) {
    assertMigrationStrategyNotRemoved(
      (definition.harness as Record<string, unknown>).migrationStrategy,
    );
  }

  const prompt = record(definition.prompt, "prompt");
  assertExactKeys(prompt, ["path", "sha256"], "prompt");
  const promptRelativePath = relativePath(prompt.path, "prompt.path");
  const promptSha256 = sha256Hex(prompt.sha256, "prompt.sha256");
  const promptSourcePath = path.resolve(path.dirname(filePath), promptRelativePath);
  const promptProfile = loadMigrationPromptProfile(promptSourcePath);
  if (promptProfile.sourceSha256 !== promptSha256) {
    throw new Error(
      `prompt.sha256 passt nicht zur Promptdatei: erwartet ${promptSha256}, gelesen ${promptProfile.sourceSha256}`,
    );
  }

  const treatment = record(definition.treatment, "treatment");
  assertExactKeys(treatment, ["provider", "model"], "treatment");
  const tuning = record(definition.tuning, "tuning");
  assertExactKeys(tuning, EXPERIMENT_TUNING_KEYS, "tuning");
  const harness =
    definition.harness === undefined ? undefined : record(definition.harness, "harness");
  if (harness) assertExactKeys(harness, ["testVisibility", ...HARNESS_STRATEGY_KEYS], "harness");
  const testVisibility =
    harness && harness.testVisibility !== undefined
      ? enumValue(harness.testVisibility, TEST_VISIBILITIES, "harness.testVisibility")
      : DEFAULT_TEST_VISIBILITY;
  const strategy = resolveMigrationStrategy(harness, HARNESS_DEFAULTS_BY_SCHEMA[schemaVersion]);
  assertPromptSupportsSolverMode(promptProfile, strategy.solverMode);
  if (strategy.solverMode === "tool-loop" && testVisibility !== DEFAULT_TEST_VISIBILITY) {
    throw new Error(
      `harness.testVisibility=${testVisibility} ist mit harness.solverMode=tool-loop nicht zulässig: die Testdateien sind dort über read_file lesbar`,
    );
  }
  assertPromptSupportsTestVisibility(promptProfile, testVisibility);
  assertPromptSupportsMigrationStrategy(
    promptProfile,
    strategy.migrationStrategy,
    strategy.installedPackages,
  );
  assertStagedTestVisibility(strategy.migrationStrategy, testVisibility);
  assertPreAnalysisTestVisibility(strategy.preAnalysis, testVisibility);
  assertPromptSupportsPreAnalysis(promptProfile, strategy.preAnalysis);
  assertPromptSupportsClosureImportContext(promptProfile, strategy.closureImportContext);
  assertPromptSupportsRepairResponseFormat(promptProfile, strategy.repairResponseFormat);
  assertPromptSupportsRepairContext(promptProfile, strategy.repairContext);
  assertPromptSupportsInstalledPackages(promptProfile, strategy.installedPackages);
  assertPromptSupportsAdvisor(promptProfile, strategy.advisorModel);
  assertStrandSupportsVersionTypecheck(
    promptProfile,
    strategy.versionTypecheck,
    strategy.typecheckScope,
  );
  assertStrandSupportsVersionBuild(promptProfile, strategy.versionBuild);

  const execution = record(definition.execution, "execution");
  assertExactKeys(execution, EXPERIMENT_EXECUTION_KEYS, "execution");
  if (!(EXPERIMENT_ORDERINGS as readonly unknown[]).includes(execution.ordering)) {
    throw new Error(`execution.ordering muss ${EXPERIMENT_ORDERINGS.join(" oder ")} sein`);
  }
  if (typeof execution.seed !== "string" || !execution.seed.trim()) {
    throw new Error("execution.seed muss gesetzt sein");
  }
  const subset = taskIdList(execution.taskSubset, "execution.taskSubset");
  const excluded = taskIdList(execution.excludedTasks, "execution.excludedTasks");
  if (subset !== undefined && excluded !== undefined) {
    const schnitt = excluded.filter((taskId) => subset.includes(taskId));
    if (schnitt.length) {
      throw new Error(
        `execution.excludedTasks überschneidet sich mit execution.taskSubset: ${schnitt.join(", ")}`,
      );
    }
  }
  const replay = replayReference(execution.replay);
  if (replay && strategy.solverMode === "tool-loop") {
    throw new Error("execution.replay is not available with harness.solverMode=tool-loop");
  }
  if (replay && strategy.migrationStrategy === "staged") {
    throw new Error("execution.replay is not available with harness.migrationStrategy=staged");
  }
  if (replay && strategy.repairContext !== "conversation") {
    throw new Error(
      `execution.replay requires harness.repairContext=conversation (set: ${strategy.repairContext})`,
    );
  }
  if (replay && strategy.advisorModel !== undefined) {
    throw new Error("execution.replay is not available with harness.advisorModel");
  }
  // Wertebereiche von Treatment, tuning und den LLM-Feldern der execution kommen aus derselben
  // Prüfung wie in loadMigrationConfig; nur repetitions/concurrency/ordering/seed sind Planfelder.
  const llm = {
    provider: treatment.provider,
    model: treatment.model,
    temperature: tuning.temperature,
    maxOutputTokens: tuning.maxOutputTokens,
    thinking: tuning.thinking,
    reasoningEffort: tuning.reasoningEffort,
    ...(tuning.reasoningMaxTokens === undefined
      ? {}
      : { reasoningMaxTokens: tuning.reasoningMaxTokens }),
    ...definedOptInTuning(tuning),
    budgetN: tuning.budgetN,
    budgetM: tuning.budgetM,
    ...definedSampling(tuning),
    requestTimeoutMs: execution.requestTimeoutMs,
    llmMaxAttempts: execution.llmMaxAttempts,
    llmBackoffBaseMs: execution.llmBackoffBaseMs,
    ...definedRetryPolicy(execution),
  } as LlmRunConfig;
  validateLlmRunConfig(llm);
  if (strategy.solverMode === "tool-loop") {
    assertProviderSupportsToolCalling(llm.provider, llm.thinking);
  }
  // The advisor runs on the treatment's provider with the same tuning.
  if (strategy.advisorModel !== undefined) {
    validateLlmRunConfig({ ...llm, model: strategy.advisorModel });
  }

  return {
    schemaVersion,
    name,
    description: definition.description,
    dataset: { id: datasetId, bundleSha256 },
    prompt: { path: promptRelativePath, sha256: promptSha256 },
    treatment: { provider: llm.provider, model: llm.model },
    tuning: {
      temperature: llm.temperature,
      thinking: llm.thinking,
      reasoningEffort: llm.reasoningEffort,
      ...(llm.reasoningMaxTokens === undefined
        ? {}
        : { reasoningMaxTokens: llm.reasoningMaxTokens }),
      ...definedOptInTuning(llm),
      maxOutputTokens: llm.maxOutputTokens,
      budgetN: llm.budgetN,
      budgetM: llm.budgetM,
      ...definedSampling(llm),
    },
    execution: {
      repetitions: integer(execution.repetitions, "execution.repetitions", 1),
      concurrency: integer(execution.concurrency, "execution.concurrency", 1),
      ordering: execution.ordering as ExperimentOrdering,
      seed: execution.seed,
      requestTimeoutMs: llm.requestTimeoutMs,
      llmMaxAttempts: llm.llmMaxAttempts,
      llmBackoffBaseMs: llm.llmBackoffBaseMs,
      ...definedRetryPolicy(llm),
      stopOnFailure:
        execution.stopOnFailure === undefined
          ? true
          : boolean(execution.stopOnFailure, "execution.stopOnFailure"),
      ...(execution.scheduling === undefined
        ? {}
        : {
            scheduling: enumValue(
              execution.scheduling,
              MIGRATION_SCHEDULINGS,
              "execution.scheduling",
            ),
          }),
      ...(subset === undefined ? {} : { taskSubset: subset }),
      ...(excluded === undefined ? {} : { excludedTasks: excluded }),
      ...(replay === undefined ? {} : { replay }),
    },
    ...(harness
      ? {
          harness: {
            testVisibility,
            ...(harness.migrationStrategy === undefined
              ? {}
              : { migrationStrategy: strategy.migrationStrategy }),
            ...(harness.stagedMaxStages === undefined
              ? {}
              : { stagedMaxStages: strategy.stagedMaxStages }),
            ...(harness.stagedRepairContext === undefined
              ? {}
              : { stagedRepairContext: strategy.stagedRepairContext }),
            ...(harness.importExtensionRewrite === undefined
              ? {}
              : { importExtensionRewrite: strategy.importExtensionRewrite }),
            ...(harness.editMatching === undefined ? {} : { editMatching: strategy.editMatching }),
            ...(harness.degenerationReroll === undefined
              ? {}
              : { degenerationReroll: strategy.degenerationReroll }),
            ...(harness.staticErrorScope === undefined
              ? {}
              : { staticErrorScope: strategy.staticErrorScope }),
            ...(harness.testfileStallTermination === undefined
              ? {}
              : { testfileStallTermination: strategy.testfileStallTermination }),
            ...(harness.moduleClosureFeedback === undefined
              ? {}
              : { moduleClosureFeedback: strategy.moduleClosureFeedback }),
            ...(harness.postPassWorkspace === undefined
              ? {}
              : { postPassWorkspace: strategy.postPassWorkspace }),
            ...(harness.closureImportContext === undefined
              ? {}
              : { closureImportContext: strategy.closureImportContext }),
            ...(harness.snapshotFeedback === undefined
              ? {}
              : { snapshotFeedback: strategy.snapshotFeedback }),
            ...(harness.resolutionFeedback === undefined
              ? {}
              : { resolutionFeedback: strategy.resolutionFeedback }),
            ...(harness.dependencyInterfaceFeedback === undefined
              ? {}
              : { dependencyInterfaceFeedback: strategy.dependencyInterfaceFeedback }),
            ...(harness.typecheckScope === undefined
              ? {}
              : { typecheckScope: strategy.typecheckScope }),
            ...(harness.workspaceFidelity === undefined
              ? {}
              : { workspaceFidelity: strategy.workspaceFidelity }),
            ...(harness.jsxExtensionRename === undefined
              ? {}
              : { jsxExtensionRename: strategy.jsxExtensionRename }),
            ...(harness.helperFiles === undefined ? {} : { helperFiles: strategy.helperFiles }),
            ...(harness.repairResponseFormat === undefined
              ? {}
              : { repairResponseFormat: strategy.repairResponseFormat }),
            ...(harness.preAnalysis === undefined ? {} : { preAnalysis: strategy.preAnalysis }),
            ...(harness.preAnalysisTestVisibility === undefined
              ? {}
              : { preAnalysisTestVisibility: strategy.preAnalysisTestVisibility }),
            ...(harness.solverMode === undefined ? {} : { solverMode: strategy.solverMode }),
            ...(harness.agentToolOutputMaxChars === undefined
              ? {}
              : { agentToolOutputMaxChars: strategy.agentToolOutputMaxChars }),
            ...(harness.agentCheckBudget === undefined
              ? {}
              : { agentCheckBudget: strategy.agentCheckBudget }),
            ...(harness.agentMaxTurns === undefined
              ? {}
              : { agentMaxTurns: strategy.agentMaxTurns }),
            ...(harness.agentFinishGuard === undefined
              ? {}
              : { agentFinishGuard: strategy.agentFinishGuard }),
            ...(harness.agentFinishTool === undefined
              ? {}
              : { agentFinishTool: strategy.agentFinishTool }),
            ...(harness.agentTestBudget === undefined
              ? {}
              : { agentTestBudget: strategy.agentTestBudget }),
            ...(harness.agentMissingOutputHint === undefined
              ? {}
              : { agentMissingOutputHint: strategy.agentMissingOutputHint }),
            ...(harness.repairContext === undefined
              ? {}
              : { repairContext: strategy.repairContext }),
            ...(harness.failureContextFiles === undefined
              ? {}
              : { failureContextFiles: strategy.failureContextFiles }),
            ...(harness.failureStackFrames === undefined
              ? {}
              : { failureStackFrames: strategy.failureStackFrames }),
            ...(harness.stagnationTermination === undefined
              ? {}
              : { stagnationTermination: strategy.stagnationTermination }),
            ...(harness.editErrorFeedback === undefined
              ? {}
              : { editErrorFeedback: strategy.editErrorFeedback }),
            ...(harness.noEditFeedback === undefined
              ? {}
              : { noEditFeedback: strategy.noEditFeedback }),
            ...(harness.collectionErrorLocation === undefined
              ? {}
              : { collectionErrorLocation: strategy.collectionErrorLocation }),
            ...(harness.installedPackages === undefined
              ? {}
              : { installedPackages: strategy.installedPackages }),
            ...(harness.environmentStubs === undefined
              ? {}
              : { environmentStubs: strategy.environmentStubs }),
            ...(strategy.testRunTimeoutMs === undefined
              ? {}
              : { testRunTimeoutMs: strategy.testRunTimeoutMs }),
            ...(strategy.testRunStallMs === undefined
              ? {}
              : { testRunStallMs: strategy.testRunStallMs }),
            ...(strategy.advisorModel === undefined ? {} : { advisorModel: strategy.advisorModel }),
            ...(strategy.advisorTrigger === undefined
              ? {}
              : { advisorTrigger: strategy.advisorTrigger }),
            ...(strategy.versionTypecheck === undefined
              ? {}
              : { versionTypecheck: strategy.versionTypecheck }),
            ...(strategy.versionBuild === undefined ? {} : { versionBuild: strategy.versionBuild }),
          },
        }
      : {}),
    testVisibility,
    ...strategy,
    sourcePath: filePath,
    configSha256: sha256Bytes(bytes),
    promptSha256,
    promptProfile,
  };
}

export function experimentIdentity(profile: ExperimentConfigProfile): ExperimentIdentity {
  return {
    experimentId: `${profile.name}-${profile.configSha256.slice(0, 12)}`,
    configSha256: profile.configSha256,
    promptSha256: profile.promptSha256,
  };
}
