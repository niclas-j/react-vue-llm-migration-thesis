import { enumValue, integer } from "./schema.js";

/** Experiment factor: whether the migration runs in one pass or in stages along the import graph
 *  (files without imports from the unit first, the entry last), one fresh conversation per stage.
 *  Decision: decisions/staged-migration-conversation.md. */
export const MIGRATION_STRATEGIES = ["single-pass", "staged"] as const;
export type MigrationStrategy = (typeof MIGRATION_STRATEGIES)[number];
export const DEFAULT_MIGRATION_STRATEGY: MigrationStrategy = "single-pass";

/** Strategies of earlier harness states; their experiment definitions remain as records only. */
export const REMOVED_MIGRATION_STRATEGIES = ["staged-deps"] as const;

export class RemovedMigrationStrategyError extends Error {
  constructor(readonly strategy: string) {
    super(
      `harness.migrationStrategy=${strategy}: strategy ${strategy} was removed (successor: staged, see decisions/staged-migration-conversation.md)`,
    );
    this.name = "RemovedMigrationStrategyError";
  }
}

export function assertMigrationStrategyNotRemoved(value: unknown): void {
  if ((REMOVED_MIGRATION_STRATEGIES as readonly unknown[]).includes(value)) {
    throw new RemovedMigrationStrategyError(String(value));
  }
}

/** Upper bound of the number of stages of `staged`; deeper import graphs merge their middle
 *  levels. */
export const STAGED_MAX_STAGES_MIN = 2;
export const STAGED_MAX_STAGES_MAX = 10;
export const DEFAULT_STAGED_MAX_STAGES = 4;

export function stagedMaxStages(value: unknown, label: string): number {
  if (
    !Number.isInteger(value) ||
    Number(value) < STAGED_MAX_STAGES_MIN ||
    Number(value) > STAGED_MAX_STAGES_MAX
  ) {
    throw new Error(
      `${label} must be an integer between ${STAGED_MAX_STAGES_MIN} and ${STAGED_MAX_STAGES_MAX}`,
    );
  }
  return Number(value);
}

/** What a stage of `staged` gets for repairing files of earlier stages: with `earlier-sources` a
 *  stage is also shown the source files of the migrated target files it is shown, and the heading
 *  above those target files asks for a correction there. */
export const STAGED_REPAIR_CONTEXTS = ["none", "earlier-sources"] as const;
export type StagedRepairContext = (typeof STAGED_REPAIR_CONTEXTS)[number];
export const DEFAULT_STAGED_REPAIR_CONTEXT: StagedRepairContext = "none";

/** Ob die Zieldateien nach jeder angewandten Modellantwort auf ihre relativen Importe normalisiert
 *  werden. Die Framework-Migration benennt Zieldateien um (`.tsx`→`.vue`, `.vue`→`.tsx`); Modelle
 *  übernehmen die Quellpfade und erzeugen so TS2307. Gilt für beide Migrationsstrategien. */
export const IMPORT_EXTENSION_REWRITES = ["off", "on"] as const;
export type ImportExtensionRewrite = (typeof IMPORT_EXTENSION_REWRITES)[number];
export const DEFAULT_IMPORT_EXTENSION_REWRITE: ImportExtensionRewrite = "off";

/** Wie ein SEARCH-Block im Zieltext gesucht wird: `exact` ist das Altverhalten (exaktes
 *  Substring-Matching), `tolerant` erlaubt bei null exakten Treffern eine gestufte Suche
 *  (Stufe 1 rechts getrimmt, Stufe 2 einrückungsfrei), jeweils nur bei genau einem Treffer.
 *  Gilt für beide Migrationsstrategien. */
export const EDIT_MATCHINGS = ["exact", "tolerant"] as const;
export type EditMatching = (typeof EDIT_MATCHINGS)[number];
export const DEFAULT_EDIT_MATCHING: EditMatching = "exact";

/** Ob eine als degeneriert erkannte Antwort (Längenabbruch an maxOutputTokens) genau einmal je
 *  Runde unverändert neu angefragt wird, bevor die bestehende Cap-Behandlung greift. Der Reroll
 *  verbraucht kein n. Gilt für beide Migrationsstrategien. */
export const DEGENERATION_REROLLS = ["off", "once"] as const;
export type DegenerationReroll = (typeof DEGENERATION_REROLLS)[number];
export const DEFAULT_DEGENERATION_REROLL: DegenerationReroll = "off";

/** Wie viel der statischen Fehlerliste eine Static-Retry-Runde sieht: die vollständige Liste oder
 *  nur die Fehler der ersten betroffenen Datei. Gilt für beide Migrationsstrategien. */
export const STATIC_ERROR_SCOPES = ["full", "first-file"] as const;
export type StaticErrorScope = (typeof STATIC_ERROR_SCOPES)[number];
export const DEFAULT_STATIC_ERROR_SCOPE: StaticErrorScope = "full";

/** Ob die Reparaturschleife abbricht, sobald die vollständige tsc-Diagnoseliste unverändert bleibt
 *  und ausschließlich Dateien betrifft, die das Modell nicht ausgeben darf. Der Lauf endet dann als
 *  regulärer statischer Fail, nur früher. Gilt für beide Migrationsstrategien. */
export const TESTFILE_STALL_TERMINATIONS = ["off", "on"] as const;
export type TestfileStallTermination = (typeof TESTFILE_STALL_TERMINATIONS)[number];
export const DEFAULT_TESTFILE_STALL_TERMINATION: TestfileStallTermination = "off";

/** Ob unauflösbare relative Importe der Modellausgabe als deterministische Zeilen im Feedback der
 *  nächsten Reparaturrunde erscheinen. Reine Modul-Auflösung, kein Datensatzwissen. */
export const MODULE_CLOSURE_FEEDBACKS = ["off", "on"] as const;
export type ModuleClosureFeedback = (typeof MODULE_CLOSURE_FEEDBACKS)[number];
export const DEFAULT_MODULE_CLOSURE_FEEDBACK: ModuleClosureFeedback = "off";

/** In welchem Baum der Post-Pass-Build läuft: `shared` ist das Altverhalten (der Job-Arbeitsbaum,
 *  in dem frühere Post-Pass-Läufe Artefakte wie `dist/` oder generierte `*.vue.js` hinterlassen),
 *  `fresh` baut je Runde einen frischen Klon und spiegelt den Kandidatenstand hinein — dieselbe
 *  Ausgangslage, die die Baseline schon immer gemessen hat. */
export const POST_PASS_WORKSPACES = ["shared", "fresh"] as const;
export type PostPassWorkspace = (typeof POST_PASS_WORKSPACES)[number];
export const DEFAULT_POST_PASS_WORKSPACE: PostPassWorkspace = "shared";

/** Ob der Initialprompt nennt, welche Dateien außerhalb der Closure aus Closure-Dateien
 *  importieren. Das Before-Overlay der Closure kann solche Importe per Konstruktion baumeln
 *  lassen, ohne dass das Modell die importierende Datei je sieht. Reine Modul-Auflösung.
 *  `missing-exports` markiert zusätzlich die importierten Namen, die die Closure-Datei im
 *  Before-Stand nicht exportiert — `on` allein las sich als „bleibt auflösbar". */
export const CLOSURE_IMPORT_CONTEXTS = ["off", "on", "missing-exports"] as const;
export type ClosureImportContext = (typeof CLOSURE_IMPORT_CONTEXTS)[number];
export const DEFAULT_CLOSURE_IMPORT_CONTEXT: ClosureImportContext = "off";

/** Was eine Reparaturrunde nach einem vitest-Snapshot-Mismatch sieht: `message` ist das
 *  Altverhalten (nur „Snapshot `<name>` mismatched"), `diff` hängt den aus dem stderr des
 *  Testlaufs extrahierten Expected/Received-Block an. Ohne ihn trägt die Meldung keinerlei
 *  Hinweis auf die Abweichung; jest liefert den Diff bereits im Report und bleibt unberührt.
 *  Gilt für beide Migrationsstrategien. */
export const SNAPSHOT_FEEDBACKS = ["message", "diff"] as const;
export type SnapshotFeedback = (typeof SNAPSHOT_FEEDBACKS)[number];
export const DEFAULT_SNAPSHOT_FEEDBACK: SnapshotFeedback = "message";

export const RESOLUTION_FEEDBACKS = ["off", "on"] as const;
export type ResolutionFeedback = (typeof RESOLUTION_FEEDBACKS)[number];
export const DEFAULT_RESOLUTION_FEEDBACK: ResolutionFeedback = "off";
export const DEPENDENCY_INTERFACE_FEEDBACKS = [
  "off",
  "after-round-1",
  "after-round-2",
  "after-round-3",
] as const;
export type DependencyInterfaceFeedback = (typeof DEPENDENCY_INTERFACE_FEEDBACKS)[number];
export const DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK: DependencyInterfaceFeedback = "off";

/** Welche Typecheck-Diagnosen über Bestehen und Reparatur-Feedback entscheiden: alle (`all`) oder
 *  nur die in Dateien, die das Modell schreibt (`solution-files`). Diagnosen in Testdateien und
 *  vorgegebenen Dateien werden dann protokolliert, aber nicht gewertet; Diagnosen ohne
 *  Dateizuordnung zählen weiter. `solution-linked` wertet zusätzlich Diagnosen außerhalb der
 *  Lösungsdateien (ohne node_modules), die per Port-Regel `haengtAnStubSymbol` an einem Import oder
 *  Bezeichner aus einer Lösungsdatei hängen (decisions/typecheck-scope-loesungsdateien.md).
 *  Gilt für beide Migrationsstrategien und den Agentenmodus. */
export const TYPECHECK_SCOPES = ["all", "solution-files", "solution-linked"] as const;
export type TypecheckScope = (typeof TYPECHECK_SCOPES)[number];
export const DEFAULT_TYPECHECK_SCOPE: TypecheckScope = "all";

/** Version strand only. `post-pass`: the typecheck runs once after the passing round (today's
 *  behaviour). `per-round`: the compiled typecheck plan (`tests.typecheck`) runs as a pre-script of
 *  every round, scoped by `typecheckScope`. */
export const VERSION_TYPECHECKS = ["post-pass", "per-round"] as const;
export type VersionTypecheck = (typeof VERSION_TYPECHECKS)[number];
export const DEFAULT_VERSION_TYPECHECK: VersionTypecheck = "post-pass";

/** Version strand only. `gate`: the post-pass checks after the passing round decide the outcome
 *  (today's behaviour). `record`: they run once and are recorded with `counted: false`; the run
 *  outcome stays the round evaluation. */
export const VERSION_BUILDS = ["gate", "record"] as const;
export type VersionBuild = (typeof VERSION_BUILDS)[number];
export const DEFAULT_VERSION_BUILD: VersionBuild = "gate";

/** Modellsicht gleich Arbeitsbaum: `on` meldet im nächsten Rundenfeedback jede vom Modell
 *  ausgegebene, aber verworfene Datei (nicht unter den erlaubten Zieldateien) und zeigt im Prompt
 *  die vorgegebenen Hilfsmodule in der Fassung des Arbeitsbaums (Importe mit Zielendungen) statt
 *  der Rohquelle. Im Agentenmodus wirkt nur die Prompt-Seite: dort gibt es keine verworfenen
 *  Antwortdateien, write_file lehnt einen unzulässigen Pfad sofort ab. */
export const WORKSPACE_FIDELITIES = ["off", "on"] as const;
export type WorkspaceFidelity = (typeof WORKSPACE_FIDELITIES)[number];
export const DEFAULT_WORKSPACE_FIDELITY: WorkspaceFidelity = "off";

/** Ob eine vom Modell als `.ts` gelieferte Datei mit JSX-Inhalt deterministisch nach `.tsx`
 *  umbenannt wird. Nur bei Ziel react. */
export const JSX_EXTENSION_RENAMES = ["off", "on"] as const;
export type JsxExtensionRename = (typeof JSX_EXTENSION_RENAMES)[number];
export const DEFAULT_JSX_EXTENSION_RENAME: JsxExtensionRename = "off";

/** Ob das Modell im Format `full-files` zusätzlich zu den erwarteten Zieldateien neue Hilfsdateien
 *  ausgeben darf (Typdeklarationen, Kontext-Module, Hilfskomponenten). Bei `on` werden sie in den
 *  Arbeitsbaum geschrieben und in Typecheck und Tests einbezogen, statt als unerwartet zu verfallen;
 *  bestehende Dateien außerhalb der erlaubten Liste bleiben unantastbar. */
export const HELPER_FILES = ["off", "on"] as const;
export type HelperFiles = (typeof HELPER_FILES)[number];
export const DEFAULT_HELPER_FILES: HelperFiles = "off";

/** In welchem Format Reparaturrunden der Framework-Migration antworten: `full-files` ist das
 *  Altverhalten (jede Runde gibt alle Zieldateien vollständig aus), `search-replace` erwartet ab der
 *  ersten Reparaturrunde SEARCH/REPLACE-Edits auf dem aktuellen Arbeitsbaum im Markerformat des
 *  Versionsstrangs; die Erstantwort (je Stufe) bleibt `full-files`. Nur Framework-Strang. */
export const REPAIR_RESPONSE_FORMATS = ["full-files", "search-replace"] as const;
export type RepairResponseFormat = (typeof REPAIR_RESPONSE_FORMATS)[number];
export const DEFAULT_REPAIR_RESPONSE_FORMAT: RepairResponseFormat = "full-files";

/** Ob dem Hauptlauf ein Migrationsplan vorangestellt wird: `brief` erzeugt ihn in einem einzelnen
 *  vorgelagerten LLM-Call zur konkreten Aufgabe, `placebo` setzt an derselben Promptstelle einen
 *  generischen, aufgabenunabhängigen Leitfaden ein (Kontrollarm).
 *  Spezifikation: decisions/notizen/2026-08-30-preanalysis-spezifikation.md. */
export const PRE_ANALYSES = ["off", "brief", "placebo"] as const;
export type PreAnalysis = (typeof PRE_ANALYSES)[number];
export const DEFAULT_PRE_ANALYSIS: PreAnalysis = "off";

/** Ob der Voranalyse-Call zusätzlich die Zieltests sieht (derselbe Block wie testVisibility=always). */
export const PRE_ANALYSIS_TEST_VISIBILITIES = ["none", "always"] as const;
export type PreAnalysisTestVisibility = (typeof PRE_ANALYSIS_TEST_VISIBILITIES)[number];
export const DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY: PreAnalysisTestVisibility = "none";

/** Wie das Modell die Migration löst: `single-shot` ist das Altverhalten (Antwort als Dateiblöcke,
 *  Reparaturrunden durch den Harness), `tool-loop` ist der Agentenmodus: das Modell ruft Werkzeuge
 *  (Dateien lesen/schreiben, Typecheck, Tests, Abschluss) selbst auf. Nur Framework-Strang. */
export const SOLVER_MODES = ["single-shot", "tool-loop"] as const;
export type SolverMode = (typeof SOLVER_MODES)[number];
export const DEFAULT_SOLVER_MODE: SolverMode = "single-shot";
export const DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS = 20_000;

/** Wie Reparaturrunden des rundenbasierten Lösers ihren Kontext bekommen: `stateless` ist das
 *  Altverhalten (jede Runde ein eigener Call aus System und vollständigem Reparaturprompt, Protokoll
 *  08/A5), `conversation` führt eine anhängende Nachrichtenliste über alle Runden; jede Rückmeldung
 *  enthält nur Neues (Diagnose, geänderte Zieldateien, noch nicht gezeigte Tests). Nur Framework-
 *  Strang, Einzeldurchgang mit SEARCH/REPLACE-Reparatur. Siehe decisions/repair-context-gespraech.md. */
export const REPAIR_CONTEXTS = ["stateless", "conversation"] as const;
export type RepairContext = (typeof REPAIR_CONTEXTS)[number];
export const DEFAULT_REPAIR_CONTEXT: RepairContext = "stateless";

/** Ob eine Rückmeldung im Gesprächsmodus zusätzlich die Arbeitsbaumdateien zeigt, auf die
 *  Diagnosen und Stacktraces zeigen (Ausschnitt), und bei Modul-nicht-gefunden die installierten
 *  Pakete. Nur mit `repairContext=conversation`. */
export const FAILURE_CONTEXT_FILES = ["off", "on"] as const;
export type FailureContextFiles = (typeof FAILURE_CONTEXT_FILES)[number];
export const DEFAULT_FAILURE_CONTEXT_FILES: FailureContextFiles = "off";

/** Whether a failed test's feedback names the stack frames of working-tree files (never test
 *  files, never node_modules). See decisions/failure-stack-frames.md. */
export const FAILURE_STACK_FRAMES = ["off", "workspace"] as const;
export type FailureStackFrames = (typeof FAILURE_STACK_FRAMES)[number];
export const DEFAULT_FAILURE_STACK_FRAMES: FailureStackFrames = "off";

/** Whether two consecutive identical output-contract errors (rejected answers) end the run
 *  (`on`, legacy behaviour) or the run continues until its budget (`off`). Round-based solver only.
 *  See decisions/base-feedback-realism.md. */
export const STAGNATION_TERMINATIONS = ["on", "off"] as const;
export type StagnationTermination = (typeof STAGNATION_TERMINATIONS)[number];
export const DEFAULT_STAGNATION_TERMINATION: StagnationTermination = "on";

/** How much the feedback after a rejected answer (failed SEARCH/REPLACE edit, missing output)
 *  says: `minimal` is the bare error message, `detailed` adds the failing SEARCH text, the state of
 *  the working tree, the current content of the edit target and the open diagnosis of the last
 *  check. Only with `repairContext=conversation`. */
export const EDIT_ERROR_FEEDBACKS = ["minimal", "detailed"] as const;
export type EditErrorFeedback = (typeof EDIT_ERROR_FEEDBACKS)[number];
export const DEFAULT_EDIT_ERROR_FEEDBACK: EditErrorFeedback = "minimal";

/** Whether the feedback after an answer without any edit or file block adds a fixed paragraph:
 *  a no-edit answer leaves the tree unchanged, costs a round, and no further information exists.
 *  Only with `repairContext=conversation`. */
export const NO_EDIT_FEEDBACKS = ["off", "nudge"] as const;
export type NoEditFeedback = (typeof NO_EDIT_FEEDBACKS)[number];
export const DEFAULT_NO_EDIT_FEEDBACK: NoEditFeedback = "off";

/** Whether a collection error (test file fails to load) names the stack location and the code
 *  frame of the console output when the error comes from a module the test file loads. */
export const COLLECTION_ERROR_LOCATIONS = ["off", "on"] as const;
export type CollectionErrorLocation = (typeof COLLECTION_ERROR_LOCATIONS)[number];
export const DEFAULT_COLLECTION_ERROR_LOCATION: CollectionErrorLocation = "off";

/** Whether the initial prompt lists the packages installed in the target project
 *  (`{{INSTALLED_PACKAGES_BLOCK}}`). */
export const INSTALLED_PACKAGES_MODES = ["off", "prompt"] as const;
export type InstalledPackages = (typeof INSTALLED_PACKAGES_MODES)[number];
export const DEFAULT_INSTALLED_PACKAGES: InstalledPackages = "off";

/** Whether the installed-packages block of the initial prompt also names the imports the test
 *  environment replaces by stubs and the placeholder modules of the working tree. Only with
 *  `installedPackages=prompt`. */
export const ENVIRONMENT_STUBS_MODES = ["off", "prompt"] as const;
export type EnvironmentStubs = (typeof ENVIRONMENT_STUBS_MODES)[number];
export const DEFAULT_ENVIRONMENT_STUBS: EnvironmentStubs = "off";

/** Bounds of `harness.testRunTimeoutMs`, the time limit of a test run of the model's solution. */
export const TEST_RUN_TIMEOUT_MS_MIN = 1_000;
export const TEST_RUN_TIMEOUT_MS_MAX = 600_000;

export function testRunTimeoutMs(value: unknown, label: string): number {
  if (
    !Number.isInteger(value) ||
    Number(value) < TEST_RUN_TIMEOUT_MS_MIN ||
    Number(value) > TEST_RUN_TIMEOUT_MS_MAX
  ) {
    throw new Error(
      `${label} must be an integer between ${TEST_RUN_TIMEOUT_MS_MIN} and ${TEST_RUN_TIMEOUT_MS_MAX} (milliseconds)`,
    );
  }
  return Number(value);
}

/** Bounds of `harness.testRunStallMs`: a test run of the model's solution ends as soon as one of
 *  its live node processes has not written its heartbeat for this long (blocked event loop). */
export const TEST_RUN_STALL_MS_MIN = 5_000;
export const TEST_RUN_STALL_MS_MAX = 600_000;

export function testRunStallMs(value: unknown, label: string): number {
  if (
    !Number.isInteger(value) ||
    Number(value) < TEST_RUN_STALL_MS_MIN ||
    Number(value) > TEST_RUN_STALL_MS_MAX
  ) {
    throw new Error(
      `${label} must be an integer between ${TEST_RUN_STALL_MS_MIN} and ${TEST_RUN_STALL_MS_MAX} (milliseconds)`,
    );
  }
  return Number(value);
}

/** Bounds and default of `harness.advisorTrigger`: the number of consecutive checks with the same
 *  result after which the advisor model is asked once per run. */
export const ADVISOR_TRIGGER_MIN = 2;
export const ADVISOR_TRIGGER_MAX = 10;
export const DEFAULT_ADVISOR_TRIGGER = 3;

export function advisorModel(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw new Error(`${label} must be a model id without surrounding whitespace`);
  }
  return value;
}

export function advisorTrigger(value: unknown, label: string): number {
  if (
    !Number.isInteger(value) ||
    Number(value) < ADVISOR_TRIGGER_MIN ||
    Number(value) > ADVISOR_TRIGGER_MAX
  ) {
    throw new Error(
      `${label} must be an integer between ${ADVISOR_TRIGGER_MIN} and ${ADVISOR_TRIGGER_MAX}`,
    );
  }
  return Number(value);
}

/** Prompt fields of the advisor (`harness.advisorModel`); a profile may carry them without using
 *  the option, the option requires all three. */
export const ADVISOR_PROMPT_FIELDS = [
  "advisorSystem",
  "advisorRequest",
  "advisorHandover",
] as const;
export type AdvisorPromptField = (typeof ADVISOR_PROMPT_FIELDS)[number];

/** Placeholders without which the advisor would diagnose blind or its advice would not reach the
 *  worker. */
export const ADVISOR_PROMPT_REQUIREMENTS: ReadonlyArray<{
  field: AdvisorPromptField;
  placeholder: string;
  /** Filled when the task is compiled, so a task manifest no longer carries it. */
  compiled?: true;
}> = [
  { field: "advisorRequest", placeholder: "CHECK_OUTPUT" },
  { field: "advisorRequest", placeholder: "SOURCE_MODULES_BLOCK", compiled: true },
  { field: "advisorRequest", placeholder: "CURRENT_FILES" },
  { field: "advisorHandover", placeholder: "ADVICE" },
];

/** Placeholders the runner fills at the advisor call (`renderAdvisorRequest`/`renderAdvisorHandover`);
 *  task compilation leaves them literal. */
export const ADVISOR_RUNTIME_PLACEHOLDERS: Readonly<Record<AdvisorPromptField, readonly string[]>> =
  {
    advisorSystem: [],
    advisorRequest: [
      "INSTALLED_PACKAGES_BLOCK",
      "REPEAT_COUNT",
      "CHECK_OUTPUT",
      "VISIBLE_TESTS_BLOCK",
      "CURRENT_FILES",
      "ATTEMPTS_BLOCK",
    ],
    advisorHandover: ["ADVICE"],
  };

/** Placeholder without which `installedPackages=prompt` would silently have no effect. */
export const INSTALLED_PACKAGES_REQUIREMENT: Record<
  InstalledPackages,
  { field: "initial"; placeholder: string } | null
> = {
  off: null,
  prompt: { field: "initial", placeholder: "INSTALLED_PACKAGES_BLOCK" },
};

/** Was budgetN im Agentenmodus begrenzt: `turns` (Altverhalten) die Modell-Turns, `rounds` die
 *  Prüfrunden wie im rundenbasierten Modus: jeder Aufruf von run_typecheck oder run_tests
 *  verbraucht eine; die Turns begrenzt dann `agentMaxTurns`. Siehe decisions/agent-pruefbudget.md. */
export const AGENT_CHECK_BUDGETS = ["turns", "rounds"] as const;
export type AgentCheckBudget = (typeof AGENT_CHECK_BUDGETS)[number];
export const DEFAULT_AGENT_CHECK_BUDGET: AgentCheckBudget = "turns";
export const DEFAULT_AGENT_MAX_TURNS = 50;

/** Whether the agent may end a run with `finish` on a state that is not green while a check round
 *  and a test run remain. `on` refuses such a call, so the agent uses its budget under the stop
 *  rule of the round-based solver. See decisions/agent-finish-guard.md. */
export const AGENT_FINISH_GUARDS = ["off", "on"] as const;
export type AgentFinishGuard = (typeof AGENT_FINISH_GUARDS)[number];
export const DEFAULT_AGENT_FINISH_GUARD: AgentFinishGuard = "off";

/** Whether the agent has the `finish` tool. With `off` a run ends only by a green state, a used-up
 *  budget or the turn limit, as the round-based solver does. See decisions/agent-auto-stop.md. */
export const AGENT_FINISH_TOOLS = ["on", "off"] as const;
export type AgentFinishTool = (typeof AGENT_FINISH_TOOLS)[number];
export const DEFAULT_AGENT_FINISH_TOOL: AgentFinishTool = "on";

/** What budgetM limits in the agent solver. `runs`: every run_tests call. `states`: only filtered
 *  calls; an unfiltered call runs once per solution state and is repeated from the stored result. */
export const AGENT_TEST_BUDGETS = ["runs", "states"] as const;
export type AgentTestBudget = (typeof AGENT_TEST_BUDGETS)[number];
export const DEFAULT_AGENT_TEST_BUDGET: AgentTestBudget = "runs";

/** When a check reply names the target files that are not written yet. `green`: only on a state
 *  with green tests and typecheck. `always`: in every run_typecheck and run_tests reply. */
export const AGENT_MISSING_OUTPUT_HINTS = ["green", "always"] as const;
export type AgentMissingOutputHint = (typeof AGENT_MISSING_OUTPUT_HINTS)[number];
export const DEFAULT_AGENT_MISSING_OUTPUT_HINT: AgentMissingOutputHint = "green";

/** Environment factors of the round-based solver that the agent solver applies as well: limits and
 *  feedback of a test run, the prompt-side view of the working tree and the normalisation the
 *  harness performs before every check. See decisions/agent-environment-parity.md. */
export const TOOL_LOOP_ENVIRONMENT_KEYS = [
  "testRunTimeoutMs",
  "testRunStallMs",
  "failureStackFrames",
  "collectionErrorLocation",
  "workspaceFidelity",
  "installedPackages",
  "environmentStubs",
  "importExtensionRewrite",
  "jsxExtensionRename",
  "moduleClosureFeedback",
] as const;

/** Harness-Schlüssel, die im Agentenmodus gesetzt werden dürfen; alle übrigen Faktoren steuern
 *  Antwortformat oder Reparaturrunden des Einzelschuss-Modus und werden abgelehnt. */
export const TOOL_LOOP_HARNESS_KEYS = [
  "testVisibility",
  "solverMode",
  "agentToolOutputMaxChars",
  "agentCheckBudget",
  "agentMaxTurns",
  "agentFinishGuard",
  "agentFinishTool",
  "agentTestBudget",
  "agentMissingOutputHint",
  "helperFiles",
  "typecheckScope",
  ...TOOL_LOOP_ENVIRONMENT_KEYS,
] as const;

const PRE_ANALYSIS_NOT_IMPLEMENTED_NOTE =
  "noch nicht implementiert, siehe decisions/notizen/2026-08-30-preanalysis-spezifikation.md";

/** Die Voranalyse ist bisher nur für den Einzeldurchgang mit unveränderter Entry-Quelle gebaut;
 *  `tests-only` ersetzt den Entry-Quelltext und bräuchte einen eigenen Voranalyse-Kontext. */
export function assertPreAnalysisTestVisibility(
  preAnalysis: PreAnalysis,
  testVisibility: string,
): void {
  if (preAnalysis === DEFAULT_PRE_ANALYSIS || testVisibility !== "tests-only") return;
  throw new Error(
    `harness.preAnalysis=${preAnalysis} mit harness.testVisibility=tests-only ist ${PRE_ANALYSIS_NOT_IMPLEMENTED_NOTE}`,
  );
}

/** The stage prompts show the source modules of a stage through blocks of their own; the entry
 *  source is not replaced there in the arm `tests-only`. */
export function assertStagedTestVisibility(
  migrationStrategy: MigrationStrategy,
  testVisibility: string,
): void {
  if (migrationStrategy !== "staged" || testVisibility !== "tests-only") return;
  throw new Error(
    "harness.migrationStrategy=staged is not available with harness.testVisibility=tests-only: the stage prompts do not replace the entry source",
  );
}

export const HARNESS_STAGED_KEYS = [
  "migrationStrategy",
  "stagedMaxStages",
  "stagedRepairContext",
] as const;

/** Alle im `harness`-Block zulässigen Strategie-Schlüssel; `importExtensionRewrite`,
 *  `editMatching`, `degenerationReroll`, `staticErrorScope`, `testfileStallTermination`,
 *  `moduleClosureFeedback`, `postPassWorkspace`, `closureImportContext`, `snapshotFeedback`,
 *  `typecheckScope`, `workspaceFidelity`, `jsxExtensionRename`, `helperFiles`, `repairResponseFormat`, `preAnalysis`,
 *  `preAnalysisTestVisibility`, `repairContext`, `failureContextFiles`, `failureStackFrames`, `stagnationTermination`,
 *  `editErrorFeedback`, `noEditFeedback`, `collectionErrorLocation`, `installedPackages`, `environmentStubs`, `testRunTimeoutMs`, `testRunStallMs`, `advisorModel` und `advisorTrigger` gelten strategieunabhängig und stehen deshalb nicht in HARNESS_STAGED_KEYS. */
export const HARNESS_STRATEGY_KEYS = [
  ...HARNESS_STAGED_KEYS,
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
  "environmentStubs",
  "testRunTimeoutMs",
  "testRunStallMs",
  "advisorModel",
  "advisorTrigger",
  "versionTypecheck",
  "versionBuild",
] as const;

/** Prompt fields of the staged strategy; a profile may carry them without using the strategy. */
export const STAGED_PROMPT_FIELDS = ["stagedInitial"] as const;
export type StagedPromptField = (typeof STAGED_PROMPT_FIELDS)[number];

/** Placeholders without which a part of the stage context would silently drop out of the prompt. */
export const STAGED_PROMPT_REQUIREMENTS: ReadonlyArray<{
  field: StagedPromptField;
  placeholder: string;
}> = [
  { field: "stagedInitial", placeholder: "STAGE_PLAN_BLOCK" },
  { field: "stagedInitial", placeholder: "STAGE_SOURCE_MODULES_BLOCK" },
  { field: "stagedInitial", placeholder: "STAGE_FILE_SPECS" },
  { field: "stagedInitial", placeholder: "MIGRATED_FILES_BLOCK" },
  { field: "stagedInitial", placeholder: "STAGE_USERS_BLOCK" },
  { field: "stagedInitial", placeholder: "VISIBLE_TESTS_BLOCK" },
];

export interface MigrationStrategyConfig {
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
  /** Absent = test runs of the model's solution use `tests.timeoutMs` of the task. */
  testRunTimeoutMs?: number;
  /** Absent = no heartbeat watcher; only the time limit ends a hanging test run. */
  testRunStallMs?: number;
  /** Absent = no advisor. Model asked once per run for a diagnosis when the check repeats. */
  advisorModel?: string;
  /** Only with `advisorModel`; absent = `DEFAULT_ADVISOR_TRIGGER`. */
  advisorTrigger?: number;
  /** Absent = `DEFAULT_VERSION_TYPECHECK`; the strand check lives in the experiment-config loader. */
  versionTypecheck?: VersionTypecheck;
  /** Absent = `DEFAULT_VERSION_BUILD`; the strand check lives in the experiment-config loader. */
  versionBuild?: VersionBuild;
}

export type HarnessDefaults = Pick<MigrationStrategyConfig, "editMatching" | "resolutionFeedback">;

export const HARNESS_DEFAULTS_V1: HarnessDefaults = {
  editMatching: DEFAULT_EDIT_MATCHING,
  resolutionFeedback: DEFAULT_RESOLUTION_FEEDBACK,
};

export const HARNESS_DEFAULTS_V2: HarnessDefaults = {
  editMatching: "tolerant",
  resolutionFeedback: "on",
};

/** Effektive Strategie inklusive Defaults; ohne `harness`-Block und mit den v1-Defaults gilt exakt
 *  das Altverhalten. */
export function resolveMigrationStrategy(
  harness: Readonly<Record<string, unknown>> | undefined,
  defaults: HarnessDefaults = HARNESS_DEFAULTS_V1,
): MigrationStrategyConfig {
  assertMigrationStrategyNotRemoved(harness?.migrationStrategy);
  const migrationStrategy =
    harness?.migrationStrategy === undefined
      ? DEFAULT_MIGRATION_STRATEGY
      : enumValue(harness.migrationStrategy, MIGRATION_STRATEGIES, "harness.migrationStrategy");
  const staged = migrationStrategy === "staged";
  if (!staged && harness?.stagedMaxStages !== undefined) {
    throw new Error(
      "harness.stagedMaxStages is only allowed with harness.migrationStrategy=staged",
    );
  }
  const maxStages =
    harness?.stagedMaxStages === undefined
      ? DEFAULT_STAGED_MAX_STAGES
      : stagedMaxStages(harness.stagedMaxStages, "harness.stagedMaxStages");
  if (!staged && harness?.stagedRepairContext !== undefined) {
    throw new Error(
      "harness.stagedRepairContext is only allowed with harness.migrationStrategy=staged",
    );
  }
  const stagedRepairContext =
    harness?.stagedRepairContext === undefined
      ? DEFAULT_STAGED_REPAIR_CONTEXT
      : enumValue(
          harness.stagedRepairContext,
          STAGED_REPAIR_CONTEXTS,
          "harness.stagedRepairContext",
        );
  const importExtensionRewrite =
    harness?.importExtensionRewrite === undefined
      ? DEFAULT_IMPORT_EXTENSION_REWRITE
      : enumValue(
          harness.importExtensionRewrite,
          IMPORT_EXTENSION_REWRITES,
          "harness.importExtensionRewrite",
        );
  const editMatching =
    harness?.editMatching === undefined
      ? defaults.editMatching
      : enumValue(harness.editMatching, EDIT_MATCHINGS, "harness.editMatching");
  const degenerationReroll =
    harness?.degenerationReroll === undefined
      ? DEFAULT_DEGENERATION_REROLL
      : enumValue(harness.degenerationReroll, DEGENERATION_REROLLS, "harness.degenerationReroll");
  const staticErrorScope =
    harness?.staticErrorScope === undefined
      ? DEFAULT_STATIC_ERROR_SCOPE
      : enumValue(harness.staticErrorScope, STATIC_ERROR_SCOPES, "harness.staticErrorScope");
  const testfileStallTermination =
    harness?.testfileStallTermination === undefined
      ? DEFAULT_TESTFILE_STALL_TERMINATION
      : enumValue(
          harness.testfileStallTermination,
          TESTFILE_STALL_TERMINATIONS,
          "harness.testfileStallTermination",
        );
  const moduleClosureFeedback =
    harness?.moduleClosureFeedback === undefined
      ? DEFAULT_MODULE_CLOSURE_FEEDBACK
      : enumValue(
          harness.moduleClosureFeedback,
          MODULE_CLOSURE_FEEDBACKS,
          "harness.moduleClosureFeedback",
        );
  const postPassWorkspace =
    harness?.postPassWorkspace === undefined
      ? DEFAULT_POST_PASS_WORKSPACE
      : enumValue(harness.postPassWorkspace, POST_PASS_WORKSPACES, "harness.postPassWorkspace");
  const closureImportContext =
    harness?.closureImportContext === undefined
      ? DEFAULT_CLOSURE_IMPORT_CONTEXT
      : enumValue(
          harness.closureImportContext,
          CLOSURE_IMPORT_CONTEXTS,
          "harness.closureImportContext",
        );
  const snapshotFeedback =
    harness?.snapshotFeedback === undefined
      ? DEFAULT_SNAPSHOT_FEEDBACK
      : enumValue(harness.snapshotFeedback, SNAPSHOT_FEEDBACKS, "harness.snapshotFeedback");
  const resolutionFeedback =
    harness?.resolutionFeedback === undefined
      ? defaults.resolutionFeedback
      : enumValue(harness.resolutionFeedback, RESOLUTION_FEEDBACKS, "harness.resolutionFeedback");
  const dependencyInterfaceFeedback =
    harness?.dependencyInterfaceFeedback === undefined
      ? DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK
      : enumValue(
          harness.dependencyInterfaceFeedback,
          DEPENDENCY_INTERFACE_FEEDBACKS,
          "harness.dependencyInterfaceFeedback",
        );
  const typecheckScope =
    harness?.typecheckScope === undefined
      ? DEFAULT_TYPECHECK_SCOPE
      : enumValue(harness.typecheckScope, TYPECHECK_SCOPES, "harness.typecheckScope");
  const workspaceFidelity =
    harness?.workspaceFidelity === undefined
      ? DEFAULT_WORKSPACE_FIDELITY
      : enumValue(harness.workspaceFidelity, WORKSPACE_FIDELITIES, "harness.workspaceFidelity");
  const jsxExtensionRename =
    harness?.jsxExtensionRename === undefined
      ? DEFAULT_JSX_EXTENSION_RENAME
      : enumValue(harness.jsxExtensionRename, JSX_EXTENSION_RENAMES, "harness.jsxExtensionRename");
  const helperFiles =
    harness?.helperFiles === undefined
      ? DEFAULT_HELPER_FILES
      : enumValue(harness.helperFiles, HELPER_FILES, "harness.helperFiles");
  const repairResponseFormat =
    harness?.repairResponseFormat === undefined
      ? DEFAULT_REPAIR_RESPONSE_FORMAT
      : enumValue(
          harness.repairResponseFormat,
          REPAIR_RESPONSE_FORMATS,
          "harness.repairResponseFormat",
        );
  const preAnalysis =
    harness?.preAnalysis === undefined
      ? DEFAULT_PRE_ANALYSIS
      : enumValue(harness.preAnalysis, PRE_ANALYSES, "harness.preAnalysis");
  if (preAnalysis !== "brief" && harness?.preAnalysisTestVisibility !== undefined) {
    throw new Error(
      "harness.preAnalysisTestVisibility ist nur bei harness.preAnalysis=brief zulässig",
    );
  }
  const preAnalysisTestVisibility =
    harness?.preAnalysisTestVisibility === undefined
      ? DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY
      : enumValue(
          harness.preAnalysisTestVisibility,
          PRE_ANALYSIS_TEST_VISIBILITIES,
          "harness.preAnalysisTestVisibility",
        );
  if (preAnalysis !== DEFAULT_PRE_ANALYSIS && staged) {
    throw new Error(
      `harness.preAnalysis=${preAnalysis} is not available with harness.migrationStrategy=staged`,
    );
  }
  const solverMode =
    harness?.solverMode === undefined
      ? DEFAULT_SOLVER_MODE
      : enumValue(harness.solverMode, SOLVER_MODES, "harness.solverMode");
  if (staged && solverMode !== "single-shot") {
    throw new Error(
      `harness.migrationStrategy=staged requires harness.solverMode=single-shot (set: ${solverMode})`,
    );
  }
  if (solverMode === "tool-loop") {
    const allowed: readonly string[] = TOOL_LOOP_HARNESS_KEYS;
    for (const [key, value] of Object.entries(harness ?? {})) {
      if (value !== undefined && !allowed.includes(key)) {
        throw new Error(
          `harness.${key} ist mit harness.solverMode=tool-loop nicht zulässig (erlaubt: ${TOOL_LOOP_HARNESS_KEYS.join(", ")})`,
        );
      }
    }
  } else {
    for (const key of [
      "agentToolOutputMaxChars",
      "agentCheckBudget",
      "agentMaxTurns",
      "agentFinishGuard",
      "agentFinishTool",
      "agentTestBudget",
      "agentMissingOutputHint",
    ] as const) {
      if (harness?.[key] !== undefined) {
        throw new Error(`harness.${key} ist nur bei harness.solverMode=tool-loop zulässig`);
      }
    }
  }
  const agentCheckBudget =
    harness?.agentCheckBudget === undefined
      ? DEFAULT_AGENT_CHECK_BUDGET
      : enumValue(harness.agentCheckBudget, AGENT_CHECK_BUDGETS, "harness.agentCheckBudget");
  if (agentCheckBudget !== "rounds" && harness?.agentMaxTurns !== undefined) {
    throw new Error("harness.agentMaxTurns ist nur bei harness.agentCheckBudget=rounds zulässig");
  }
  const agentMaxTurns =
    harness?.agentMaxTurns === undefined
      ? DEFAULT_AGENT_MAX_TURNS
      : integer(harness.agentMaxTurns, "harness.agentMaxTurns", 1);
  const agentFinishGuard =
    harness?.agentFinishGuard === undefined
      ? DEFAULT_AGENT_FINISH_GUARD
      : enumValue(harness.agentFinishGuard, AGENT_FINISH_GUARDS, "harness.agentFinishGuard");
  if (agentFinishGuard === "on" && agentCheckBudget !== "rounds") {
    throw new Error(
      "harness.agentFinishGuard=on ist nur bei harness.agentCheckBudget=rounds zulässig",
    );
  }
  const agentFinishTool =
    harness?.agentFinishTool === undefined
      ? DEFAULT_AGENT_FINISH_TOOL
      : enumValue(harness.agentFinishTool, AGENT_FINISH_TOOLS, "harness.agentFinishTool");
  if (agentFinishTool === "off" && agentCheckBudget !== "rounds") {
    throw new Error(
      "harness.agentFinishTool=off ist nur bei harness.agentCheckBudget=rounds zulässig",
    );
  }
  if (agentFinishTool === "off" && agentFinishGuard === "on") {
    throw new Error(
      "harness.agentFinishTool=off ist nicht zusammen mit harness.agentFinishGuard=on zulässig",
    );
  }
  const agentTestBudget =
    harness?.agentTestBudget === undefined
      ? DEFAULT_AGENT_TEST_BUDGET
      : enumValue(harness.agentTestBudget, AGENT_TEST_BUDGETS, "harness.agentTestBudget");
  if (agentTestBudget === "states" && agentCheckBudget !== "rounds") {
    throw new Error(
      "harness.agentTestBudget=states ist nur bei harness.agentCheckBudget=rounds zulässig",
    );
  }
  const agentMissingOutputHint =
    harness?.agentMissingOutputHint === undefined
      ? DEFAULT_AGENT_MISSING_OUTPUT_HINT
      : enumValue(
          harness.agentMissingOutputHint,
          AGENT_MISSING_OUTPUT_HINTS,
          "harness.agentMissingOutputHint",
        );
  const agentToolOutputMaxChars =
    harness?.agentToolOutputMaxChars === undefined
      ? DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS
      : integer(harness.agentToolOutputMaxChars, "harness.agentToolOutputMaxChars", 1);
  const repairContext =
    harness?.repairContext === undefined
      ? DEFAULT_REPAIR_CONTEXT
      : enumValue(harness.repairContext, REPAIR_CONTEXTS, "harness.repairContext");
  if (staged && repairContext !== "conversation") {
    throw new Error(
      `harness.migrationStrategy=staged requires harness.repairContext=conversation (set: ${repairContext})`,
    );
  }
  if (staged && repairResponseFormat !== "search-replace") {
    throw new Error(
      `harness.migrationStrategy=staged requires harness.repairResponseFormat=search-replace (set: ${repairResponseFormat})`,
    );
  }
  if (repairContext === "conversation") {
    if (repairResponseFormat !== "search-replace") {
      throw new Error(
        "harness.repairContext=conversation benötigt harness.repairResponseFormat=search-replace",
      );
    }
  }
  const failureContextFiles =
    harness?.failureContextFiles === undefined
      ? DEFAULT_FAILURE_CONTEXT_FILES
      : enumValue(
          harness.failureContextFiles,
          FAILURE_CONTEXT_FILES,
          "harness.failureContextFiles",
        );
  if (failureContextFiles === "on" && repairContext !== "conversation") {
    throw new Error(
      "harness.failureContextFiles=on setzt harness.repairContext=conversation voraus",
    );
  }
  const failureStackFrames =
    harness?.failureStackFrames === undefined
      ? DEFAULT_FAILURE_STACK_FRAMES
      : enumValue(harness.failureStackFrames, FAILURE_STACK_FRAMES, "harness.failureStackFrames");
  const stagnationTermination =
    harness?.stagnationTermination === undefined
      ? DEFAULT_STAGNATION_TERMINATION
      : enumValue(
          harness.stagnationTermination,
          STAGNATION_TERMINATIONS,
          "harness.stagnationTermination",
        );
  const editErrorFeedback =
    harness?.editErrorFeedback === undefined
      ? DEFAULT_EDIT_ERROR_FEEDBACK
      : enumValue(harness.editErrorFeedback, EDIT_ERROR_FEEDBACKS, "harness.editErrorFeedback");
  if (editErrorFeedback === "detailed" && repairContext !== "conversation") {
    throw new Error(
      "harness.editErrorFeedback=detailed setzt harness.repairContext=conversation voraus",
    );
  }
  const noEditFeedback =
    harness?.noEditFeedback === undefined
      ? DEFAULT_NO_EDIT_FEEDBACK
      : enumValue(harness.noEditFeedback, NO_EDIT_FEEDBACKS, "harness.noEditFeedback");
  if (noEditFeedback === "nudge" && repairContext !== "conversation") {
    throw new Error("harness.noEditFeedback=nudge requires harness.repairContext=conversation");
  }
  const collectionErrorLocation =
    harness?.collectionErrorLocation === undefined
      ? DEFAULT_COLLECTION_ERROR_LOCATION
      : enumValue(
          harness.collectionErrorLocation,
          COLLECTION_ERROR_LOCATIONS,
          "harness.collectionErrorLocation",
        );
  const installedPackages =
    harness?.installedPackages === undefined
      ? DEFAULT_INSTALLED_PACKAGES
      : enumValue(harness.installedPackages, INSTALLED_PACKAGES_MODES, "harness.installedPackages");
  const environmentStubs =
    harness?.environmentStubs === undefined
      ? DEFAULT_ENVIRONMENT_STUBS
      : enumValue(harness.environmentStubs, ENVIRONMENT_STUBS_MODES, "harness.environmentStubs");
  if (environmentStubs === "prompt" && installedPackages !== "prompt") {
    throw new Error(
      "harness.environmentStubs=prompt setzt harness.installedPackages=prompt voraus",
    );
  }
  const versionTypecheck =
    harness?.versionTypecheck === undefined
      ? undefined
      : enumValue(harness.versionTypecheck, VERSION_TYPECHECKS, "harness.versionTypecheck");
  if (versionTypecheck === "per-round" && typecheckScope === "all") {
    throw new Error(
      "harness.versionTypecheck=per-round requires harness.typecheckScope=solution-files or solution-linked: with all, unrelated repository errors would fail every round",
    );
  }
  const versionBuild =
    harness?.versionBuild === undefined
      ? undefined
      : enumValue(harness.versionBuild, VERSION_BUILDS, "harness.versionBuild");
  if (harness?.advisorTrigger !== undefined && harness.advisorModel === undefined) {
    throw new Error("harness.advisorTrigger is only allowed with harness.advisorModel");
  }
  if (harness?.advisorModel !== undefined) {
    // solverMode=tool-loop already rejected the key above.
    if (repairContext !== "conversation") {
      throw new Error(
        `harness.advisorModel requires harness.repairContext=conversation (set: ${repairContext})`,
      );
    }
    if (staged) {
      throw new Error(
        "harness.advisorModel is not available with harness.migrationStrategy=staged",
      );
    }
  }
  return {
    migrationStrategy,
    stagedMaxStages: maxStages,
    stagedRepairContext,
    importExtensionRewrite,
    // Im Agentenmodus wirken die Schema-Defaults der Reparaturrunden nicht; neutral halten, damit
    // task.json und Plan-Zelle keinen Faktor vortäuschen.
    editMatching: solverMode === "tool-loop" ? DEFAULT_EDIT_MATCHING : editMatching,
    degenerationReroll,
    staticErrorScope,
    testfileStallTermination,
    moduleClosureFeedback,
    postPassWorkspace,
    closureImportContext,
    snapshotFeedback,
    resolutionFeedback:
      solverMode === "tool-loop" ? DEFAULT_RESOLUTION_FEEDBACK : resolutionFeedback,
    dependencyInterfaceFeedback,
    typecheckScope,
    workspaceFidelity,
    jsxExtensionRename,
    helperFiles,
    repairResponseFormat,
    preAnalysis,
    preAnalysisTestVisibility,
    solverMode,
    agentToolOutputMaxChars,
    agentCheckBudget,
    agentMaxTurns,
    agentFinishGuard,
    agentFinishTool,
    agentTestBudget,
    agentMissingOutputHint,
    repairContext,
    failureContextFiles,
    failureStackFrames,
    stagnationTermination,
    editErrorFeedback,
    noEditFeedback,
    collectionErrorLocation,
    installedPackages,
    environmentStubs,
    ...(harness?.testRunTimeoutMs === undefined
      ? {}
      : {
          testRunTimeoutMs: testRunTimeoutMs(harness.testRunTimeoutMs, "harness.testRunTimeoutMs"),
        }),
    ...(harness?.testRunStallMs === undefined
      ? {}
      : { testRunStallMs: testRunStallMs(harness.testRunStallMs, "harness.testRunStallMs") }),
    ...(harness?.advisorModel === undefined
      ? {}
      : { advisorModel: advisorModel(harness.advisorModel, "harness.advisorModel") }),
    ...(harness?.advisorTrigger === undefined
      ? {}
      : { advisorTrigger: advisorTrigger(harness.advisorTrigger, "harness.advisorTrigger") }),
    ...(versionTypecheck === undefined ? {} : { versionTypecheck }),
    ...(versionBuild === undefined ? {} : { versionBuild }),
  };
}
