import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS,
  DEFAULT_AGENT_MAX_TURNS,
  InfrastructureError,
  assertProviderSupportsToolCalling,
  createToolLoopProgress,
  Logger,
  createLlm,
  createReplaySession,
  effectiveReasoningEffortInEnvironment,
  effectiveTemperature,
  fatalErrorExcerpt,
  ASSERTION_FAILURE_SUMMARY,
  errorSummary,
  finalizeRun,
  formatResourceLine,
  hashFile,
  isForkPressure,
  killProcessesUnder,
  LlmProviderTerminalError,
  loadMigrationPlan,
  parseFiles,
  pidBudgetShare,
  readHarnessEnvironment,
  readProcessTable,
  readResourceSnapshot,
  renderMigrationPromptTemplate,
  replayConfigurationIssues,
  resumeRunKey,
  runMigrationEngine,
  runStagedMigration,
  importSpecifiers,
  resolveWithinBundle,
  runTerminal,
  runWorkerPool,
  scopeStaticErrors,
  sha256,
  snapshotArtifacts,
  stripFences,
  containsFencedBlock,
  summarizeLlmRetries,
  TERMINAL_KINDS,
  vllmStartupFailures,
  renderModuleClosureBlock,
  renderRejectedFilesBlock,
  renderUnparsedEditsBlock,
  resolutionHints,
  renderResolutionBlock,
  writeFilesTransactionally,
  writeJsonAtomic,
  type AdvisorRequest,
  type AssertionRoundEvaluation,
  DEFAULT_ADVISOR_TRIGGER,
  type DegenerationRerollEvent,
  type ImportRewriteRecord,
  type Llm,
  type ReplayRun,
  type ReplaySession,
  type MigrationEngineResult,
  type MigrationEngineRound,
  type MigrationPlanCell,
  type MigrationRoundPhase,
  type MigrationScheduling,
  type MigrationTaskManifest,
  type RoundEvaluation,
  type StaticRoundEvaluation,
} from "../../experiment-core/src/index.js";
import {
  DEFAULT_TEST_VISIBILITY,
  FAILING_TEST_SOURCES_INTRO,
  VISIBLE_TESTS_INTRO,
  renderTestSourceBlock,
  type TestSourceFile,
  type TestVisibility,
} from "../../experiment-core/src/test-visibility.js";
import {
  PRE_ANALYSIS_BLOCK_CAP,
  renderPreAnalysisBlock,
} from "../../experiment-core/src/pre-analysis.js";
import {
  MigrationResponseError,
  applyMigrationResponse,
  containsUnparsedPatchMarker,
  editFailureContext,
  ungeparsteBloeckeFeld,
} from "../../version-harness/src/migration-response.js";
import {
  MigrationEditError,
  applySearchReplaceEditsReported,
  editFehlerProtokoll,
  parseSearchReplaceEdits,
  stripEditFences,
  trenneEingebetteteEditKoepfe,
} from "../../version-harness/src/migration-edits.js";
import { runPostPassValidationAsync } from "../../version-harness/src/post-pass-validation.js";
import { migratedFilesBlock } from "../../harness/shared/migrate.js";
import {
  lintVueMigration,
  renderLintBlock,
  type VueLintHint,
} from "../../version-harness/src/vue-migration-lint.js";
import { resolveWithin } from "../../version-harness/src/run.js";
import {
  renderAdvisorHandover,
  renderAdvisorRequest,
  staticRepeatKey,
  testsRepeatKey,
} from "./advisor.js";
import {
  agentDiagnostics,
  agentEnvironmentBlock,
  agentReport,
  agentTranscriptJson,
  runAgentSolver,
  type AgentLiveState,
  type AgentLoopReport,
} from "./agent-solver.js";
import { reflinkDirectory } from "./copy-tree.js";
import { attachDependencyLayer } from "./dependency-layer.js";
import { FORK_PRESSURE_GATE, FORK_PRESSURE_MAX_RETRIES } from "./fork-pressure-gate.js";
import { renameJsxTsFiles, type JsxRenameRecord } from "./jsx-extension-rename.js";
import { countNotEvaluableRuns } from "./not-evaluable-runs.js";
import { applyTestsOnlyStubs } from "./tests-only-stub.js";
import {
  createSolutionChecks,
  preScriptFailureEvaluation,
  type AppliedResponse,
  type TypecheckIgnoredRound,
} from "./solution-checks.js";
import {
  STYLE_FILE,
  acceptableHelperFile,
  existsInWorkspace,
  moduleClosureHints,
  normalizeWorkspaceImports,
  rewriteImports,
} from "./workspace-files.js";
import {
  renderClosureImportsBlock,
  scanClosureImports,
  type ClosureImportMode,
  type ClosureImportScan,
} from "./closure-imports.js";
import {
  dependencyInterfaceFeedbackRound,
  renderDependencyInterfacesBlock,
  scanDependencyInterfaces,
} from "./dependency-interfaces.js";
import { runFreshPostPass } from "./post-pass-workspace.js";
import {
  FailureContextState,
  failureContextBlock,
  installedPackages,
  renderInstalledPackagesBlock,
} from "./failure-context.js";
import {
  REJECTED_ANSWER_NOTE,
  NO_EDIT_NUDGE,
  NO_EDIT_OUTPUT_MESSAGE,
  isNoEditAnswer,
  editFailureFiles,
  renderEditFailureBlock,
  renderOpenDiagnosisBlock,
  type OpenDiagnosis,
} from "./edit-error-feedback.js";
import {
  ConversationFileState,
  renderChangedFilesBlock,
  renderConversationFeedback,
} from "./repair-conversation.js";
import {
  POST_PASS_CONCURRENCY,
  POST_PASS_SEMAPHORE,
  postPassBaseline,
  shouldWaivePostPass,
  type PostPassBaseline,
} from "./post-pass-baseline.js";

export { attachDependencyLayer } from "./dependency-layer.js";
export { agentEnvironmentBlock } from "./agent-solver.js";
export {
  runPreScript,
  testEvaluation,
  type PreScriptExecution,
  type PreScriptResult,
} from "./solution-checks.js";
export {
  acceptableHelperFile,
  moduleClosureHints,
  normalizeWorkspaceImports,
} from "./workspace-files.js";

export interface MigrationJob {
  matrixId: string;
  datasetId: string | null;
  corpusSha256: string | null;
  task: MigrationTaskManifest;
  cell: MigrationPlanCell;
  repetition: number;
}

export interface RunMigrationPlanOptions {
  bundleRoot: string;
  planPath: string;
  outputRoot: string;
  workRoot: string;
  mode: "dry-run" | "run";
  dependencyRoot?: string;
  environment?: NodeJS.ProcessEnv;
  /** Fortsetzungslauf: nur diese `${taskId}#${replicate}`-Jobs laufen, die übrigen entfallen. */
  resume?: {
    keys: ReadonlySet<string>;
    sourceExperimentId: string;
    sourceResultManifestSha256: string;
  };
  /** Laufzeit-Override von `plan.execution.concurrency`; Plan und Identität bleiben unberührt. */
  concurrencyOverride?: number;
  /** Continuation by replay (`execution.replay`): the recorded run per `${taskId}#${replicate}`.
   *  Every job answers its first recorded calls from it instead of calling the model. With
   *  `rescore` (recording file next to the config) every call is answered from the recording and
   *  none reaches a provider. */
  replay?: { runs: ReadonlyMap<string, ReplayRun>; bundleSha256: string; rescore?: boolean };
}

/** Placeholder credentials for a rescoring replay: the provider client can be built, but every call
 *  is answered from the recording, so no request is ever sent with them. */
export function rescoreEnvironment(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const placeholder = "replay-without-model-calls";
  return {
    ...env,
    ANTHROPIC_API_KEY: placeholder,
    DEEPSEEK_API_KEY: placeholder,
    OPENCODE_GO_API_KEY: placeholder,
    OPENROUTER_API_KEY: placeholder,
    ZAI_API_KEY: placeholder,
    OPENAI_API_KEY: placeholder,
    OPENAI_BASE_URL: "http://replay.invalid/v1",
  };
}

export function initializeWorkspace(
  bundleRoot: string,
  workspace: string,
  task: MigrationTaskManifest,
): void {
  for (const initialization of task.workspace.initialization) {
    const source = resolveWithin(bundleRoot, initialization.sourcePath, "Initialisierungsquelle");
    const target = resolveWithin(workspace, initialization.targetPath, "Initialisierungsziel");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

function verifyQualification(
  bundleRoot: string,
  workspace: string,
  task: MigrationTaskManifest,
): void {
  const artifact = resolveWithin(
    bundleRoot,
    task.qualification.artifactPath,
    "Qualifikationsartefakt",
  );
  if (hashFile(artifact) !== task.qualification.artifactSha256) {
    throw new Error(`${task.taskId}: Qualifikationsartefakt wurde verändert`);
  }
  const changed: string[] = [];
  for (const protectedFile of task.qualification.protectedFiles) {
    const file = resolveWithin(workspace, protectedFile.path, "geschützte Datei");
    const observed = fs.existsSync(file)
      ? protectedFile.normalization === "text"
        ? sha256(fs.readFileSync(file, "utf8"))
        : hashFile(file)
      : "<fehlt>";
    if (observed !== protectedFile.sha256) changed.push(protectedFile.path);
  }
  if (changed.length) {
    throw new Error(`${task.taskId}: eingefrorener Testvertrag weicht ab: ${changed.join(", ")}`);
  }
}

function protectQualificationFiles(workspace: string, task: MigrationTaskManifest): void {
  for (const protectedFile of task.qualification.protectedFiles) {
    fs.chmodSync(resolveWithin(workspace, protectedFile.path, "geschützte Datei"), 0o444);
  }
}

function closureFiles(
  workspace: string,
  task: MigrationTaskManifest,
  files: readonly string[] = task.allowedFiles,
): Array<{ path: string; content: string | null }> {
  return files.map((file) => {
    const absolute = resolveWithin(workspace, file, "Closure-Datei");
    return {
      path: file,
      content: fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null,
    };
  });
}

function fileRole(
  task: MigrationTaskManifest,
  file: string,
  helperFiles: ReadonlySet<string>,
  styleFiles: ReadonlySet<string>,
): string {
  return file === task.entry.targetPath
    ? "ENTRY"
    : helperFiles.has(file)
      ? "HILFSDATEI"
      : styleFiles.has(file)
        ? "STYLE"
        : "CLOSURE";
}

function currentFiles(
  workspace: string,
  task: MigrationTaskManifest,
  files?: readonly string[],
  helperFiles: ReadonlySet<string> = new Set(),
  styleFiles: ReadonlySet<string> = new Set(),
): string {
  return closureFiles(workspace, task, files)
    .map((file) => {
      const role = fileRole(task, file.path, helperFiles, styleFiles);
      return `### ${role}: ${file.path}\n\`\`\`\n${file.content ?? "(fehlt)"}\n\`\`\``;
    })
    .join("\n\n");
}

/** Vollständige Dateiinhalte einer Modellantwort, wie das Modell sie geschrieben hat (FILE-Blöcke;
 *  im Erstformat mit nur einer Zieldatei auch der kopflose Codeblock). Grundlage dafür, was der
 *  Gesprächsverlauf bereits zeigt. */
export function modelFileBlocks(
  output: string,
  editRound: boolean,
  task: MigrationTaskManifest,
  renameAliases: ReadonlyMap<string, string>,
  bareBlockFallback = false,
): Map<string, string> {
  const files = applyRenameAliases(
    parseFiles(editRound ? splitRepairResponse(output).fileText : output),
    renameAliases,
  );
  if (!editRound && !files.size && task.allowedFiles.length === 1) {
    files.set(task.allowedFiles[0], `${stripFences(output)}\n`);
  } else if (editRound && bareBlockFallback && !files.size) {
    const content = bareSingleFileContent(output, task);
    if (content !== null) files.set(task.allowedFiles[0], content);
  }
  return files;
}

/** The first answer of a version task (an edit round) may, like the cross first answer, be one
 *  headless code block when the task has exactly one target file: no FILE block, no EDIT header
 *  and no SEARCH/REPLACE marker. A prose-only answer without a code fence is no block. */
function bareSingleFileContent(output: string, task: MigrationTaskManifest): string | null {
  if (task.allowedFiles.length !== 1 || containsUnparsedPatchMarker(output)) return null;
  if (!containsFencedBlock(output)) return null;
  if (parseFiles(splitRepairResponse(output).fileText).size) return null;
  const content = stripFences(output);
  return content.trim() ? `${content}\n` : null;
}

function lintHintsFor(workspace: string, task: MigrationTaskManifest): VueLintHint[] {
  if (task.objective.source.name !== "vue" || task.objective.target.name !== "vue") return [];
  return lintVueMigration(
    closureFiles(workspace, task).flatMap((file) =>
      file.content === null ? [] : [{ path: file.path, content: file.content }],
    ),
  );
}

type TestSourceMap = ReadonlyMap<string, string>;

/** Einmal auswerten, beliebig oft abrufen: Testquelltexte je Job-Versuch statt je Runde lesen. */
function memoize<T>(create: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= create());
}

/** Der Default ist hier nötig, weil Pläne vor dem Faktor `testVisibility` das Feld nicht tragen. */
function testVisibilityOf(cell: MigrationPlanCell): TestVisibility {
  return cell.configuration.testVisibility ?? DEFAULT_TEST_VISIBILITY;
}

export function isFrameworkMigration(task: MigrationTaskManifest): boolean {
  return task.objective.source.name !== task.objective.target.name;
}

/** Zieltests der Aufgabe im Arbeitsbaum; `tests.files` sind exakt die geschützten Testdateien. */
export function readTestSources(
  workspace: string,
  task: MigrationTaskManifest,
): Map<string, string> {
  const sources = new Map<string, string>();
  for (const file of [...new Set(task.tests.files)].sort()) {
    const absolute = resolveWithin(workspace, file, "Testdatei");
    if (fs.existsSync(absolute)) sources.set(file, fs.readFileSync(absolute, "utf8"));
  }
  return sources;
}

function testSources(
  sources: TestSourceMap,
  files: readonly string[] = [...sources.keys()],
): TestSourceFile[] {
  return [...new Set(files)].sort().flatMap((file) => {
    const content = sources.get(file);
    return content === undefined ? [] : [{ path: file, content }];
  });
}

export function visibleTestsBlock(sources: TestSourceMap, visibility: TestVisibility): string {
  if (visibility !== "always" && visibility !== "tests-only") return "";
  return renderTestSourceBlock(VISIBLE_TESTS_INTRO, testSources(sources));
}

/** Bei on-failure nur die fehlgeschlagenen Testdateien; ohne strukturierte Zuordnung alle. */
export function failingTestSourcesBlock(
  sources: TestSourceMap,
  task: MigrationTaskManifest,
  visibility: TestVisibility,
  failedTestFiles: readonly string[] | undefined,
): string {
  if (visibility !== "on-failure") return "";
  const known = new Set(task.tests.files);
  const failed = (failedTestFiles ?? []).filter((file) => known.has(file));
  return renderTestSourceBlock(
    FAILING_TEST_SOURCES_INTRO,
    testSources(sources, failed.length ? failed : undefined),
  );
}

function writeFileSafely(workspace: string, relative: string, content: string): void {
  const target = resolveWithin(workspace, relative, "Modellausgabe");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.migration-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, target);
}

/** Nach einer JSX-Umbenennung kennt das Modell noch den alten Pfad aus dem Prompt-Vertrag; die
 *  Ausgabe unter dem alten Namen zählt deshalb für die neue Datei. Gibt es beide, gewinnt die
 *  bereits umbenannte Fassung. */
function applyRenameAliases(
  files: Map<string, string>,
  aliases: ReadonlyMap<string, string>,
): Map<string, string> {
  for (const [from, to] of aliases) {
    if (!files.has(from)) continue;
    if (!files.has(to)) files.set(to, files.get(from)!);
    files.delete(from);
  }
  return files;
}

/** Sortiert ausgegebene FILE-Blöcke in angenommene (erlaubte Zieldateien, zusätzliche
 *  Style-Dateien, Hilfsdateien) und unerwartete; angenommene Zieldateien tragen bereits die
 *  Import-Umschreibung. */
function acceptOutputFiles(
  files: ReadonlyMap<string, string>,
  workspace: string,
  task: MigrationTaskManifest,
  allowed: ReadonlySet<string>,
  knownHelperFiles: ReadonlySet<string>,
): { accepted: Map<string, string>; unexpected: string[]; helpers: string[] } {
  const accepted = new Map<string, string>();
  const unexpected: string[] = [];
  const helpers: string[] = [];
  for (const [file, content] of files) {
    const isHelper =
      !allowed.has(file) &&
      !(task.response.allowAdditionalStyleFiles && STYLE_FILE.test(file)) &&
      task.response.helperFiles === "on" &&
      acceptableHelperFile(workspace, file, knownHelperFiles);
    if (
      insideWorkspace(workspace, file) &&
      (allowed.has(file) ||
        (task.response.allowAdditionalStyleFiles && STYLE_FILE.test(file)) ||
        isHelper)
    ) {
      if (isHelper) helpers.push(file);
      accepted.set(
        file,
        task.response.importRewrite && allowed.has(file)
          ? rewriteImports(content, file, task.response.importRewrite)
          : content,
      );
    } else {
      unexpected.push(file);
    }
  }
  return { accepted, unexpected, helpers };
}

function applyFullFiles(
  output: string,
  workspace: string,
  task: MigrationTaskManifest,
  optionalFiles: readonly string[] = [],
  renameAliases: ReadonlyMap<string, string> = new Map(),
  knownHelperFiles: ReadonlySet<string> = new Set(),
): AppliedResponse {
  const files = applyRenameAliases(parseFiles(output), renameAliases);
  if (!files.size && task.allowedFiles.length === 1) {
    files.set(task.allowedFiles[0], `${stripFences(output)}\n`);
  }
  const allowed = new Set([...task.allowedFiles, ...optionalFiles]);
  const { accepted, unexpected, helpers } = acceptOutputFiles(
    files,
    workspace,
    task,
    allowed,
    knownHelperFiles,
  );
  const missing = task.allowedFiles.filter((file) => !accepted.has(file));
  if (missing.length) {
    throw new MigrationResponseError(
      "missing-output",
      `Modellantwort lässt erwartete Dateien aus: ${missing.join(", ")}`,
      unexpected,
    );
  }
  for (const [file, content] of accepted) writeFileSafely(workspace, file, content);
  return {
    receivedFiles: [...accepted.keys()].sort(),
    unexpectedFiles: unexpected.sort(),
    mode: "full-files",
    ...(helpers.length ? { helperFiles: helpers.sort() } : {}),
  };
}

/** Ausgabepfade, die aus dem Arbeitsbaum herausführen, sind ein Modellfehler wie jeder andere
 *  unerlaubte Pfad und dürfen nicht als Harness-Ausnahme enden. */
function insideWorkspace(workspace: string, file: string): boolean {
  try {
    resolveWithin(workspace, file, "Modellausgabe");
    return true;
  } catch {
    return false;
  }
}

const REPAIR_FILE_HEADER = /^\s*\/\/\s*===\s*FILE\s*:/;
const REPAIR_EDIT_HEADER = /^\s*\/\/\s*===\s*EDIT\s*:/;
const REPAIR_FENCE_LINE = /^\s*`{3,}[\w.-]*\s*$/;

/** Teilt eine gemischte Reparaturantwort an den Kopfzeilen in ihren FILE- und ihren EDIT-Anteil,
 *  damit beide unverändert durch die bestehenden Parser laufen: `parseFiles` läse sonst einen
 *  folgenden EDIT-Block als Dateiinhalt. Eine Fence-Zeile direkt vor einer Kopfzeile gehört zum
 *  folgenden Abschnitt; Text vor der ersten Kopfzeile zählt zum EDIT-Anteil, damit kopflose
 *  Marker dort als unvollständig auffallen. */
export function splitRepairResponse(output: string): { fileText: string; editText: string } {
  const lines = trenneEingebetteteEditKoepfe(output).text.split("\n");
  const headerKind = (line: string | undefined): "file" | "edit" | null =>
    line === undefined
      ? null
      : REPAIR_FILE_HEADER.test(line)
        ? "file"
        : REPAIR_EDIT_HEADER.test(line)
          ? "edit"
          : null;
  const fileLines: string[] = [];
  const editLines: string[] = [];
  let current: "file" | "edit" = "edit";
  for (const [index, line] of lines.entries()) {
    current =
      headerKind(line) ??
      (REPAIR_FENCE_LINE.test(line) ? headerKind(lines[index + 1]) : null) ??
      current;
    (current === "file" ? fileLines : editLines).push(line);
  }
  return { fileText: fileLines.join("\n"), editText: editLines.join("\n") };
}

/** Reparaturrunde unter `repairResponseFormat=search-replace`: SEARCH/REPLACE-Edits auf dem
 *  aktuellen Arbeitsbaum, daneben FILE-Blöcke für neue Dateien oder den Vollersatz einer
 *  zulässigen Datei. Nicht genannte Dateien bleiben unverändert. Geprüft wird vollständig vor dem
 *  ersten Schreibzugriff; scheitert ein Edit, bleibt der Arbeitsbaum unberührt. */
export function applyRepairEdits(
  output: string,
  workspace: string,
  task: MigrationTaskManifest,
  optionalFiles: readonly string[] = [],
  renameAliases: ReadonlyMap<string, string> = new Map(),
  knownHelperFiles: ReadonlySet<string> = new Set(),
  knownStyleFiles: ReadonlySet<string> = new Set(),
  bareBlockFallback = false,
): AppliedResponse {
  const { fileText, editText } = splitRepairResponse(output);
  const { text: bereinigt, entfernt: fencesEntfernt } = stripEditFences(editText);
  let parsedEdits;
  try {
    parsedEdits = parseSearchReplaceEdits(bereinigt);
  } catch (error) {
    if (!(error instanceof MigrationEditError)) throw error;
    throw new MigrationResponseError(
      "invalid-edit",
      error.message,
      [],
      editFehlerProtokoll(error, "parse"),
      editFailureContext(error),
    );
  }
  if (parsedEdits.length === 0 && containsUnparsedPatchMarker(editText)) {
    throw new MigrationResponseError(
      "invalid-edit",
      "Modellantwort enthält unvollständige SEARCH/REPLACE-Marker.",
      [],
      { klasse: "marker-unvollstaendig", stage: "validate" },
      { klasse: "marker-unvollstaendig" },
    );
  }
  const edits = parsedEdits.map((edit) => ({
    ...edit,
    path: renameAliases.get(edit.path) ?? edit.path,
  }));
  const files = applyRenameAliases(parseFiles(fileText), renameAliases);
  if (bareBlockFallback && edits.length === 0 && files.size === 0) {
    const content = bareSingleFileContent(output, task);
    if (content !== null) files.set(task.allowedFiles[0], content);
  }
  const doppelt = [...new Set(edits.map((edit) => edit.path))].filter((file) => files.has(file));
  if (doppelt.length) {
    throw new MigrationResponseError(
      "invalid-edit",
      `EDIT- und FILE-Block für dieselbe Datei: ${doppelt.sort().join(", ")}`,
      [],
      { klasse: "edit-und-datei", stage: "validate", datei: doppelt[0] },
      { klasse: "edit-und-datei", files: doppelt },
    );
  }

  const allowed = new Set([...task.allowedFiles, ...optionalFiles]);
  const { accepted, unexpected, helpers } = acceptOutputFiles(
    files,
    workspace,
    task,
    allowed,
    knownHelperFiles,
  );
  const editTargets = new Set([...allowed, ...knownHelperFiles, ...knownStyleFiles]);
  const acceptedEdits = edits.filter((edit) => editTargets.has(edit.path));
  for (const edit of edits) {
    if (!editTargets.has(edit.path) && !unexpected.includes(edit.path)) unexpected.push(edit.path);
  }
  unexpected.sort();
  if (acceptedEdits.length === 0 && accepted.size === 0) {
    throw new MigrationResponseError(
      "missing-output",
      NO_EDIT_OUTPUT_MESSAGE + (unexpected.length ? `\nUnerwartet: ${unexpected.join(", ")}` : ""),
      unexpected,
    );
  }
  // Edits legen keine Dateien an: eine nach der Erstantwort fehlende Zieldatei muss als FILE-Block
  // kommen, sonst liefe die Runde mit unvollständigem Bestand in Typecheck und Tests.
  const missing = task.allowedFiles.filter(
    (file) => !accepted.has(file) && !existsInWorkspace(workspace, file),
  );
  if (missing.length) {
    throw new MigrationResponseError(
      "missing-output",
      `Modellantwort lässt erwartete Dateien aus: ${missing.join(", ")}`,
      unexpected,
    );
  }

  let application: ReturnType<typeof applySearchReplaceEditsReported> | null = null;
  if (acceptedEdits.length) {
    try {
      application = applySearchReplaceEditsReported(workspace, acceptedEdits, {
        editMatching: task.response.editMatching,
      });
    } catch (error) {
      if (!(error instanceof MigrationEditError)) throw error;
      throw new MigrationResponseError(
        "invalid-edit",
        error.message,
        unexpected,
        editFehlerProtokoll(error, "apply"),
        editFailureContext(error),
      );
    }
  }
  if (accepted.size) writeFilesTransactionally(workspace, accepted);
  if (task.response.importRewrite && application) {
    const rewritten = new Map<string, string>();
    for (const file of application.files) {
      if (!allowed.has(file)) continue;
      const content = fs.readFileSync(resolveWithin(workspace, file, "Modellausgabe"), "utf8");
      const next = rewriteImports(content, file, task.response.importRewrite);
      if (next !== content) rewritten.set(file, next);
    }
    if (rewritten.size) writeFilesTransactionally(workspace, rewritten);
  }
  return {
    receivedFiles: [...new Set([...(application?.files ?? []), ...accepted.keys()])].sort(),
    unexpectedFiles: unexpected,
    mode: application ? "search-replace" : "full-file-fallback",
    ...(application ? { angewendeteBloecke: application.angewendeteBloecke } : {}),
    ...(application && task.response.editMatching === "tolerant"
      ? { matchStufen: application.matchStufen }
      : {}),
    ...(fencesEntfernt > 0 ? { fencesEntfernt } : {}),
    ...ungeparsteBloeckeFeld(bereinigt),
    ...(accepted.size ? { ersetzteDateien: [...accepted.keys()].sort() } : {}),
    ...(helpers.length ? { helperFiles: helpers.sort() } : {}),
  };
}

/** `optionalFiles` dürfen zusätzlich ausgegeben werden, sind aber nicht gefordert: die gestufte
 *  Migration reicht darüber die Zieldateien früherer Stufen ein, die der Stufe gezeigt wurden. */
export function applyResponse(
  output: string,
  workspace: string,
  task: MigrationTaskManifest,
  optionalFiles: readonly string[] = [],
  renameAliases: ReadonlyMap<string, string> = new Map(),
  knownHelperFiles: ReadonlySet<string> = new Set(),
): AppliedResponse {
  if (task.response.format === "full-files") {
    return applyFullFiles(output, workspace, task, optionalFiles, renameAliases, knownHelperFiles);
  }
  const applied = applyMigrationResponse({
    output,
    treeDir: workspace,
    allowedFiles: [...task.allowedFiles, ...optionalFiles],
    editMatching: task.response.editMatching,
  });
  if (!task.response.allowFullFileFallback && applied.mode === "full-file-fallback") {
    throw new MigrationResponseError(
      "invalid-edit",
      "Der Task erlaubt ausschließlich SEARCH/REPLACE-Edits",
      applied.unexpected,
    );
  }
  return {
    receivedFiles: applied.receivedFiles,
    unexpectedFiles: applied.unexpected,
    mode: applied.mode,
    ...(applied.angewendeteBloecke === undefined
      ? {}
      : { angewendeteBloecke: applied.angewendeteBloecke }),
    ...(applied.matchStufen === undefined ? {} : { matchStufen: applied.matchStufen }),
    ...(applied.fencesEntfernt === undefined ? {} : { fencesEntfernt: applied.fencesEntfernt }),
    ...(applied.ungeparsteBloecke === undefined
      ? {}
      : { ungeparsteBloecke: applied.ungeparsteBloecke }),
  };
}

export function snapshotTaskArtifacts(options: {
  bundleRoot: string;
  workspace: string;
  runDir: string;
  task: MigrationTaskManifest;
  generatedFiles: Iterable<string>;
  /** Arbeitsverzeichnis des Jobs samt der dort abgelegten `rounds/<n>/response.txt`. */
  taskWork: string;
  responseFiles: readonly string[];
}) {
  const generatedFiles = [...new Set(options.generatedFiles)];
  return snapshotArtifacts({
    runDir: options.runDir,
    schemaVersion: "migration-run-artifacts-v1",
    sources: [
      ...options.task.sourceFiles.map((source) => ({
        sourceRoot: options.bundleRoot,
        sourcePath: source.path,
        targetPath: path.posix.join("code", "source", source.targetPath),
        category: "source",
      })),
      ...[...new Set([...options.task.allowedFiles, ...generatedFiles])].map((file) => ({
        sourceRoot: options.workspace,
        sourcePath: file,
        targetPath: path.posix.join("code", "result", file),
        category: "model",
      })),
      ...options.task.qualification.protectedFiles.map((file) => ({
        sourceRoot: options.workspace,
        sourcePath: file.path,
        targetPath: path.posix.join("tests", file.path),
        category: "test",
      })),
      ...options.responseFiles.map((file) => ({
        sourceRoot: options.taskWork,
        sourcePath: file,
        targetPath: file,
        category: "response",
      })),
    ],
  });
}

/** Transcript of a run with several stages: one conversation per reached stage. A one-stage plan
 *  and single-pass write `repair-conversation-transcript-v1`. */
export const STAGED_CONVERSATION_TRANSCRIPT_SCHEMA = "staged-conversation-transcript-v1";

/** tsc-Diagnosezeile: `pfad(zeile,spalte): error TSxxxx: …`. */
const TSC_DIAGNOSTIC = /^(\S[^(]*)\((\d+),(\d+)\): error\b/;

function diagnosticBlocks(output: string): Array<{ file: string; lines: string[] }> {
  const blocks: Array<{ file: string; lines: string[] }> = [];
  for (const line of output.split("\n")) {
    const match = TSC_DIAGNOSTIC.exec(line);
    if (match) blocks.push({ file: match[1].replace(/^\.\//, ""), lines: [line] });
    else blocks.at(-1)?.lines.push(line);
  }
  return blocks;
}

export interface StageDiagnostic {
  file: string;
  text: string;
}

/**
 * Splits the diagnostics of a non-final stage by where they are located: only those in `scope`
 * (the files delivered so far) count. Before the last stage the modules of the later stages are
 * missing; the sealed test files and the stubs report that although the stage is sound. `null` =
 * no diagnostic with a location found, the failure then counts unchanged (e.g. a crashed process
 * instead of type errors).
 */
export function stageScopedDiagnostics(
  output: string,
  scope: ReadonlySet<string>,
): { counted: StageDiagnostic[]; ignored: StageDiagnostic[] } | null {
  const blocks = diagnosticBlocks(output).map((block) => ({
    file: block.file,
    text: block.lines.join("\n"),
  }));
  if (!blocks.length) return null;
  return {
    counted: blocks.filter((block) => scope.has(block.file)),
    ignored: blocks.filter((block) => !scope.has(block.file)),
  };
}

/**
 * Signatur einer tsc-Diagnoseliste, die ausschließlich Dateien außerhalb der ausgebbaren betrifft;
 * sonst `null`. Zwei identische Signaturen in Folge belegen den Stall: das Modell hat einen
 * Reparaturversuch unternommen und bekommt byteweise dasselbe Feedback zurück. Bewusst enger als
 * „alle Fehler in der Testdatei" — eine dort verortete Diagnose (etwa TS2339 am Aufrufort) kann
 * durch Änderung der eigenen Dateien verschwinden; erst die Wiederholung belegt die Sackgasse.
 */
export function testfileStallKey(output: string, allowedFiles: readonly string[]): string | null {
  const blocks = diagnosticBlocks(output);
  if (!blocks.length) return null;
  const allowed = new Set(allowedFiles);
  if (blocks.some((block) => allowed.has(block.file))) return null;
  return blocks.map((block) => block.lines.join("\n")).join("\n");
}

function baselineTelemetry(baseline: PostPassBaseline): Record<string, unknown> {
  return {
    key: baseline.key,
    ok: baseline.result.ok,
    stage: baseline.result.failure?.stage ?? null,
    errorKind: baseline.result.failure?.errorKind ?? null,
    durationMs: baseline.result.checks.reduce((total, check) => total + check.durationMs, 0),
    logDir: baseline.logDir,
  };
}

/** Laufverzeichnis relativ zur Ergebniswurzel, POSIX-getrennt wie im Result-Inventar. */
export function jobRunPath(job: MigrationJob): string {
  return path.posix.join("runs", job.cell.experimentId, `r${job.repetition}`, job.task.taskId);
}

function jobDirectory(outputRoot: string, job: MigrationJob): string {
  return path.join(outputRoot, ...jobRunPath(job).split("/"));
}

function renderInitialPrompt(
  job: MigrationJob,
  workspace: string | null,
  visibleTests = "",
  preAnalysisBlock = "",
  closureImports = "",
  installedPackagesBlock = "",
): string {
  const prompt = job.cell.promptPrefix
    ? `${job.cell.promptPrefix}\n\n---\n\n${job.task.prompt.initial}`
    : job.task.prompt.initial;
  const lintBlock = workspace === null ? "" : renderLintBlock(lintHintsFor(workspace, job.task));
  return renderMigrationPromptTemplate(prompt, {
    lintBlock,
    visibleTests,
    preAnalysis: preAnalysisBlock,
    closureImports,
    installedPackages: installedPackagesBlock,
  });
}

/** Ein terminaler Providerfehler des Voranalyse-Calls beendet den Lauf wie ein Engine-Abbruch:
 *  gleiche Ergebnisform, Runde 0, kein verbrauchtes Budget. */
function providerTerminalEngineResult(error: LlmProviderTerminalError): MigrationEngineResult {
  return {
    budget: { usedN: 0, usedM: 0, nSaturated: false, mSaturated: false },
    rounds: [
      {
        round: 0,
        klasse: "statisch",
        providerError: error.finishReason,
        details: { message: error.message },
      },
    ],
    degeneration: { capsTotal: 0, capsInitial: 0, capsFolge: 0, abort: false },
    degenerationRerolls: [],
    outcome: {
      assertionPhaseReached: false,
      pass: false,
      note: TERMINAL_KINDS["provider-terminal"].note,
    },
    terminalKind: "provider-terminal",
    failureReason: "provider-terminal",
    lastError: error.message,
    stagePass: false,
  };
}

function resultConfiguration(cell: MigrationPlanCell): Record<string, unknown> {
  return {
    ...cell.configuration,
    temperatureEffective: effectiveTemperature(cell.configuration),
    reasoningEffortEffective: effectiveReasoningEffortInEnvironment(cell.configuration),
  };
}

function jobResultBase(job: MigrationJob): Record<string, unknown> {
  return {
    schemaVersion: "migration-run-result-v1",
    taskId: job.task.taskId,
    experiment: { id: job.cell.experimentId },
    dataset: { id: job.datasetId, corpusSha256: job.corpusSha256 },
    matrix: { id: job.matrixId, cellId: job.cell.id },
    repetition: job.repetition,
    stage: job.task.stage,
    objective: job.task.objective,
    entry: job.task.entry,
    config: resultConfiguration(job.cell),
    qualification: job.task.qualification,
    provenance: job.task.provenance,
  };
}

function runtimeResult(
  options: RunMigrationPlanOptions,
  startedAt: string,
  startedMs: number,
): Record<string, unknown> {
  const harness = readHarnessEnvironment(options.environment ?? {});
  return {
    mode: "container",
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    harnessGitSha: harness.gitSha,
    harnessSourceSha256: harness.sourceSha256,
    harnessDirty: harness.dirty,
  };
}

/**
 * Terminaler Eintrag für einen geplanten Lauf, der nie finalisiert wurde, weil der Gesamtlauf
 * abgebrochen ist. Dieselbe Form wie ein Infrastrukturabbruch im Lauf selbst
 * (`not-evaluable`/`retryable`), damit `resume-plan` und die Supersession ihn ohne Sonderpfad
 * aufgreifen.
 */
export function abortedJobResult(
  job: MigrationJob,
  options: {
    reason: string;
    detail: string;
    startedAt: string;
    finishedAt: string;
    harness: { gitSha: string; sourceSha256: string | null; dirty: boolean | null };
  },
): Record<string, unknown> {
  return {
    ...jobResultBase(job),
    outcome: { pass: false, assertionPhaseReached: false },
    terminal: runTerminal({
      resume: "retryable",
      outcome: "not-evaluable",
      reason: options.reason,
    }),
    failure: { reason: options.reason, detail: options.detail },
    runtime: {
      mode: "container",
      startedAt: options.startedAt,
      finishedAt: options.finishedAt,
      durationMs: Math.max(0, Date.parse(options.finishedAt) - Date.parse(options.startedAt)),
      harnessGitSha: options.harness.gitSha,
      harnessSourceSha256: options.harness.sourceSha256,
      harnessDirty: options.harness.dirty,
    },
  };
}

/** Je Job; mehr Dumps belegen dieselbe Lage und blähen nur das Result-Bundle auf. */
const MAX_PROCESS_DUMPS = 3;
const PROCESS_DUMP_LINE_LIMIT = 3_000;
const PROCESS_DUMP_CMDLINE_LIMIT = 200;

/** Abbruchgründe, hinter denen ein erschöpftes PID-Limit stecken kann. */
const FORK_PRESSURE_REASONS = new Set([
  "harness-exception",
  "process-spawn-error",
  "runner-process-error",
  "process-signal",
  "thread-exhaustion",
]);

/**
 * Ein per Signal beendeter Prozess ohne Ausgabe und ohne harnesseigenen Abbruch. Genau so
 * erscheint der Kill durch das erschöpfte PID-Kontingent: die Laufzeit stirbt, bevor sie eine
 * Diagnose schreiben kann, es gibt also keine Textsignatur zu prüfen.
 */
function silentSignalKill(execution: Record<string, any> | undefined): boolean {
  if (!execution || execution.status !== null) return false;
  if (execution.timedOut === true) return false;
  return execution.spawnErrorCode !== "ETIMEDOUT" && execution.spawnErrorCode !== "ENOBUFS";
}

/** Prüft alle Text- und Prozessfelder, in denen sich Fork-Druck eines Versuchs niederschlagen kann. */
export function forkPressureDetected(result: Record<string, any>): boolean {
  const executions: Array<Record<string, any>> = result.tests?.executions ?? [];
  const preScripts: Array<Record<string, any>> = result.tests?.preScriptExecutions ?? [];
  const postPassChecks: Array<Record<string, any>> = result.tests?.postPassChecks ?? [];
  // Nur die auslösende Ausführung zählt: preScript-Telemetrie wird ohnehin nur im Fehlerfall
  // geführt, beim Testlauf ist es der letzte Eintrag. Ein früher signalgekillter Testlauf (etwa
  // OOM durch generierten Code) darf keine poolweite Pause auslösen.
  if (
    result.terminal?.outcome === "not-evaluable" &&
    (result.terminal?.reason === "infrastructure-error" ||
      FORK_PRESSURE_REASONS.has(result.terminal?.reason)) &&
    [...preScripts, ...executions.slice(-1), ...postPassChecks.slice(-1)].some(silentSignalKill)
  ) {
    return true;
  }
  if (!FORK_PRESSURE_REASONS.has(result.terminal?.reason)) return false;
  return [
    result.failure?.detail,
    result.failure?.reason,
    ...executions.flatMap((execution) => [execution?.spawnErrorCode, execution?.stderr]),
    ...postPassChecks.map((check) => check?.message),
  ].some(isForkPressure);
}

interface JobAttempt {
  result: Record<string, any>;
  supportingFiles: Record<string, string>;
}

async function executeJobAttempt(
  options: RunMigrationPlanOptions,
  job: MigrationJob,
  jobIndex: number,
  runDir: string,
): Promise<JobAttempt> {
  const taskWork = path.join(
    options.workRoot,
    `job-${String(jobIndex).padStart(6, "0")}-${job.task.taskId}`,
  );
  const workspaceLayer = resolveWithin(
    options.bundleRoot,
    job.task.workspace.layerPath,
    "Workspace-Layer",
  );
  const workspace = path.join(taskWork, "workspace");
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const logger = new Logger();
  let result: Record<string, any>;
  let sweptProcesses = 0;
  // Verwaiste Test-Worker (tinypool-Forks) überleben ihren Runner und fressen das PID-Limit des
  // Queue-Runners auf; deshalb nach jedem Testlauf alles unter dem Job-Baum abräumen.
  const sweepTestRemains = (): void => {
    const { killed, zombies } = killProcessesUnder(taskWork);
    if (!killed.length) return;
    sweptProcesses += killed.length;
    logger.log(
      `Testlauf-Reste beendet: ${killed.length} Prozess(e)${
        zombies > 0 ? `, ${zombies} Zombie(s) im Container` : ""
      }`,
    );
  };
  let processDumps = 0;
  /** Momentaufnahme der Prozesstabelle beim Infrastrukturbefund; die Datei wandert ins Bundle. */
  const writeProcessDump = (anlass: string): void => {
    if (processDumps >= MAX_PROCESS_DUMPS) return;
    const name = `proc-dump-${(processDumps += 1)}.txt`;
    try {
      const kopf = [
        `Anlass: ${anlass}`,
        formatResourceLine(readResourceSnapshot(options.workRoot)),
        "pid ppid state threads cwd cmdline",
      ];
      const zeilen = readProcessTable()
        .sort((left, right) => left.pid - right.pid)
        .slice(0, PROCESS_DUMP_LINE_LIMIT - kopf.length)
        .map(
          (entry) =>
            `${entry.pid} ${entry.ppid} ${entry.state} ${entry.threads} ${entry.cwd ?? "-"} ${
              entry.cmdline?.slice(0, PROCESS_DUMP_CMDLINE_LIMIT) ?? "-"
            }`,
        );
      fs.writeFileSync(path.join(runDir, name), `${[...kopf, ...zeilen].join("\n")}\n`);
      logger.log(`Prozessdump: ${name}`);
    } catch (error) {
      logger.log(`Prozessdump ${name} nicht geschrieben: ${String(error)}`);
    }
  };
  const visibility = testVisibilityOf(job.cell);
  const testSourceMap = memoize(() => readTestSources(workspace, job.task));
  const visibleTests = memoize(() => visibleTestsBlock(testSourceMap(), visibility));
  // Der Lint-Block braucht die Before-Closure im Arbeitsbaum; bis dahin bleibt der Platzhalter leer.
  let initialPrompt = renderInitialPrompt(job, null);
  // Außerhalb des try, damit auch ein nicht auswertbarer Lauf seine LLM-Telemetrie behält.
  let llmTelemetry: Pick<Llm, "usage" | "callLog" | "failedCallLog"> | null = null;
  let replaySession: ReplaySession | null = null;
  const replayResultFields = () => (replaySession ? { replay: replaySession.report() } : {});
  const toolLoop = job.task.response.solverMode === "tool-loop";
  let agentLive: AgentLiveState | null = null;
  const llmResultFields = () => {
    if (!llmTelemetry) return {};
    const { usage, callLog: calls, failedCallLog: failedCalls } = llmTelemetry;
    const retries = summarizeLlmRetries([...calls, ...failedCalls]);
    return {
      llm: { usage, calls, ...(failedCalls.length ? { failedCalls } : {}) },
      ...(retries ? { llmRetries: retries } : {}),
    };
  };
  const advisorModel = job.task.response.advisorModel;
  const advisorTrigger = job.task.response.advisorTrigger ?? DEFAULT_ADVISOR_TRIGGER;
  let advisorTelemetry: Pick<Llm, "usage" | "callLog" | "failedCallLog"> | null = null;
  const advisorCalls: Array<Record<string, unknown>> = [];
  const advisorResultFields = () => {
    if (advisorModel === undefined) return {};
    const failedCalls = advisorTelemetry?.failedCallLog ?? [];
    return {
      advisor: {
        model: advisorModel,
        trigger: advisorTrigger,
        calls: advisorCalls,
        ...(advisorTelemetry
          ? {
              llm: {
                usage: advisorTelemetry.usage,
                calls: advisorTelemetry.callLog,
                ...(failedCalls.length ? { failedCalls } : {}),
              },
            }
          : {}),
      },
    };
  };
  try {
    fs.mkdirSync(taskWork, { recursive: true });
    if (fs.existsSync(workspace)) throw new Error(`Arbeitsbaum existiert bereits: ${workspace}`);
    reflinkDirectory(workspaceLayer, workspace, { writable: true });
    if (!options.dependencyRoot) {
      throw new Error("MIGRATION_DEPENDENCY_ROOT fehlt für einen echten Lauf");
    }
    await attachDependencyLayer(
      workspace,
      options.dependencyRoot,
      job.task.workspace.dependencyKey,
    );
    /** Deterministische Nachsorge der harness-eigenen Datei-Umbenennung: relative Importe, die
     *  nur wegen der Endung nicht auflösen, werden auf die vorhandene Zieldatei normalisiert.
     *  Entscheidungsprotokoll: decisions/import-extension-rewrite.md. */
    const importExtensionRewrite = job.task.response.importExtensionRewrite === "on";
    /** Degenerierte Antworten einmal je Runde unverändert neu anfragen (kostet kein n). */
    const degenerationReroll = job.task.response.degenerationReroll ?? "off";
    /** Static-Retry-Runden nur die Fehler der ersten betroffenen Datei zeigen. */
    const staticErrorScope = job.task.response.staticErrorScope ?? "full";
    /** Reparaturschleife beenden, sobald unveränderte Diagnosen nur nicht ausgebbare Dateien
     *  betreffen; der Lauf finalisiert unverändert als statischer Fail, nur früher. */
    const testfileStallTermination = job.task.response.testfileStallTermination === "on";
    /** Unauflösbare relative Importe der Modellausgabe als Feedbackzeilen der nächsten Runde. */
    const moduleClosureFeedback = job.task.response.moduleClosureFeedback === "on";
    /** Verworfene Ausgabedateien im Feedback der nächsten Runde nennen. */
    const workspaceFidelity = job.task.response.workspaceFidelity === "on";
    /** Post-Pass-Build je Runde auf einem frischen Klon statt im belegten Job-Arbeitsbaum. */
    const postPassFresh = job.task.response.postPassWorkspace === "fresh";
    /** harness.versionBuild=record: the post-pass checks are recorded, never counted. */
    const versionBuildRecord = job.task.response.versionBuild === "record";
    /** versionTypecheck=per-round compiles exactly one of `tests.typecheck` (the per-round plan)
     *  or `tests.typecheckSkipped`; either makes the post-pass typecheck redundant, only the build
     *  stays. */
    const postPassStages =
      job.task.tests.typecheck !== undefined || job.task.tests.typecheckSkipped !== undefined
        ? (["build"] as const)
        : undefined;
    /** Nicht-Closure-Dateien nennen, die aus Closure-Dateien importieren; `missing-exports`
     *  markiert darin die Namen, die die Closure-Datei derzeit nicht exportiert. */
    const closureImportContext: ClosureImportMode | null =
      job.task.response.closureImportContext === "on"
        ? "on"
        : job.task.response.closureImportContext === "missing-exports"
          ? "missing-exports"
          : null;
    const resolutionFeedback = job.task.response.resolutionFeedback === "on";
    /** `off`: a repeated output-contract error no longer ends the run; only the budget does. */
    const stagnationTermination = job.task.response.stagnationTermination !== "off";
    /** Name the failed edit, the state of the working tree and the open diagnosis. */
    const detailedEditErrors = job.task.response.editErrorFeedback === "detailed";
    /** After an answer without any edit or file block, say that it costs a round and that no
     *  further information will come. */
    const noEditNudge = job.task.response.noEditFeedback === "nudge";
    const dependencyInterfaceFeedbackAb = dependencyInterfaceFeedbackRound(
      job.task.response.dependencyInterfaceFeedback,
    );
    let letzteRunde = 0;
    /** Vom Modell als `.ts` gelieferte JSX-Dateien deterministisch nach `.tsx` umbenennen. */
    const jsxExtensionRename =
      job.task.response.jsxExtensionRename === "on" && job.task.objective.target.name === "react";
    const importRewriteTargets = new Set<string>([
      ...(job.task.response.importRewrite?.modulePaths ?? []),
      ...job.task.allowedFiles,
      ...job.task.tests.files,
    ]);
    /** Alle Pfade, die der Runner je im Job-Baum schreibt oder umbenennt. Der frische
     *  Post-Pass-Baum wird ausschließlich über diese Menge auf den Kandidatenstand gebracht —
     *  ein Verzeichnisvergleich über den ganzen Baum wäre bei zehntausenden Dateien untragbar. */
    const candidatePaths = new Set<string>([
      ...job.task.workspace.initialization.map((entry) => entry.targetPath),
      ...job.task.allowedFiles,
      ...job.task.tests.files,
      ...(job.task.response.importRewrite?.modulePaths ?? []),
    ]);
    const importRewrites: ImportRewriteRecord[] = [];
    const closureHints: Array<{ round: number; message: string }> = [];
    /** Meldungen der zuletzt angewandten Antwort; nur sie gehen in die nächste Reparaturrunde. */
    let roundClosureHints: string[] = [];
    /** Verworfene Dateien der zuletzt ausgewerteten Antwort (nur bei workspaceFidelity=on gemeldet). */
    let roundRejectedFiles: string[] = [];
    let roundUnparsedEdits: string[] = [];
    const jsxRenames: JsxRenameRecord[] = [];
    /** Ausgabepfade, die die JSX-Umbenennung ersetzt hat: alter Pfad → neuer Pfad. */
    const jsxRenamed = new Map<string, string>();
    const renamePath = (file: string): string => jsxRenamed.get(file) ?? file;
    /** Der Task mit der Buchführung der Umbenennungen; ohne Umbenennung identisch zum Manifest. */
    const effectiveTask = (): MigrationTaskManifest =>
      jsxRenamed.size
        ? {
            ...job.task,
            entry: { ...job.task.entry, targetPath: renamePath(job.task.entry.targetPath) },
            allowedFiles: job.task.allowedFiles.map(renamePath),
          }
        : job.task;
    /** Stille Wiederholungen abgestürzter Toolchain-Aufrufe; kosten weder n noch m. */
    let infrastructureRetries = 0;
    const normalizeImports = (files: readonly string[]): ImportRewriteRecord[] => {
      const round = normalizeWorkspaceImports(
        workspace,
        files,
        importRewriteTargets,
        job.task.objective.target.name,
      );
      if (!round.length) return round;
      importRewrites.push(...round);
      const dateien = new Set(round.map((rewrite) => rewrite.file)).size;
      logger.log(`Import-Normalisierung: ${round.length} Spezifizierer in ${dateien} Datei(en)`);
      return round;
    };
    /** Renames `.ts` files with JSX among `files` and keeps the bookkeeping every later step
     *  reads. `modelFiles` are the further model files whose imports follow the rename. */
    const renameJsxFiles = (
      round: number,
      files: readonly string[],
      modelFiles: readonly string[],
    ): JsxRenameRecord[] => {
      const renames = renameJsxTsFiles({
        workspace,
        round,
        files,
        // Only modules the harness may write: the frozen test files stay off limits.
        importers: new Set([
          ...effectiveTask().allowedFiles,
          ...job.task.workspace.initialization.map((entry) => entry.targetPath),
          ...modelFiles,
        ]),
      });
      for (const rename of renames) {
        jsxRenamed.set(rename.from, rename.to);
        candidatePaths.add(rename.from);
        candidatePaths.add(rename.to);
        importRewriteTargets.delete(rename.from);
        importRewriteTargets.add(rename.to);
        logger.log(`JSX in .ts: ${rename.from} → ${rename.to} umbenannt`);
      }
      jsxRenames.push(...renames);
      return renames;
    };
    if (toolLoop && job.task.tests.postPass) {
      throw new Error(
        `${job.task.taskId}: solverMode=tool-loop has no post-pass validation, but tests.postPass is set`,
      );
    }
    initializeWorkspace(options.bundleRoot, workspace, job.task);
    // Die agnostischen Module werden unverändert aus der Quelle kopiert; ihre relativen Importe
    // zeigen deshalb auf die Quellendungen der umbenannten Zieldateien.
    if (importExtensionRewrite) {
      normalizeImports(job.task.workspace.initialization.map((entry) => entry.targetPath));
    }
    verifyQualification(options.bundleRoot, workspace, job.task);
    protectQualificationFiles(workspace, job.task);
    // Erst nach der Qualifikationsprüfung: die muss den unveränderten Before-Stand sehen.
    // Nur im Versionsstrang liegt die Entry-Quelle im Arbeitsbaum. Beim Framework-Wechsel steht dort
    // der Neutral-Stub des Ziels, den Typecheck und Testsammlung brauchen; die Quelle ersetzt der
    // Task-Compiler in den Promptvorlagen.
    if (visibility === "tests-only" && !isFrameworkMigration(job.task)) {
      const stubbed = applyTestsOnlyStubs(workspace, job.task);
      logger.log(`tests-only: Entry-Quelltext ersetzt (${stubbed.join(", ")})`);
    }
    let closureImportScan: ClosureImportScan | null = null;
    let closureImportsBlock = "";
    if (closureImportContext) {
      closureImportScan = scanClosureImports({
        scanRoot: path.join(workspace, job.task.tests.packageRoot),
        pathPrefix: job.task.tests.packageRoot,
        closureFiles: job.task.allowedFiles,
        testFiles: job.task.tests.files,
        modus: closureImportContext,
      });
      closureImportsBlock = renderClosureImportsBlock(
        closureImportScan.eintraege,
        closureImportContext,
      );
      logger.log(
        `Closure-Importe: ${closureImportScan.eintraege.length} Kopplung(en) in ${closureImportScan.dateien} gescannten Datei(en)`,
      );
    }
    const initialHints = lintHintsFor(workspace, job.task);
    logger.log(`Lint: ${initialHints.length} Vue-2-Muster`);
    /** Installed packages of the target project in the initial prompt. The dependency layer is
     *  attached above, so the list reflects what the working tree can resolve. */
    const promptPackages =
      job.task.response.installedPackages === "prompt"
        ? installedPackages(workspace, job.task.tests.packageRoot)
        : null;
    const promptStubs =
      promptPackages && job.task.response.environmentStubs === "prompt"
        ? (job.task.workspace.environmentStubs ?? { packages: [], modules: [] })
        : null;
    const installedPackagesBlock = renderInstalledPackagesBlock(
      promptPackages ?? [],
      promptStubs ?? undefined,
    );
    if (promptPackages) logger.log(`Installierte Pakete im Prompt: ${promptPackages.length}`);
    initialPrompt = renderInitialPrompt(
      job,
      workspace,
      visibleTests(),
      "",
      closureImportsBlock,
      installedPackagesBlock,
    );
    if (toolLoop) {
      assertProviderSupportsToolCalling(
        job.cell.configuration.provider,
        job.cell.configuration.thinking,
      );
      const environmentBlock = agentEnvironmentBlock(
        job.task,
        job.cell.configuration.budgetN,
        job.cell.configuration.budgetM,
      );
      initialPrompt = initialPrompt.replace("{{AGENT_ENVIRONMENT_BLOCK}}", () => environmentBlock);
    }

    const rawDir = path.join(runDir, "raw");
    const llmOptions = {
      provider: job.cell.configuration.provider,
      temperature: job.cell.configuration.temperature,
      maxOutputTokens: job.cell.configuration.maxOutputTokens,
      thinking: job.cell.configuration.thinking,
      reasoningEffort: job.cell.configuration.reasoningEffort,
      reasoningMaxTokens: job.cell.configuration.reasoningMaxTokens,
      sendSamplingWithThinking: job.cell.configuration.sendSamplingWithThinking,
      reasoningMode: job.cell.configuration.reasoningMode,
      chatTemplateReasoningEffort: job.cell.configuration.chatTemplateReasoningEffort,
      providerRouting: job.cell.configuration.providerRouting,
      requestTimeoutMs: job.cell.configuration.requestTimeoutMs,
      maxAttempts: job.cell.configuration.llmMaxAttempts,
      backoffBaseMs: job.cell.configuration.llmBackoffBaseMs,
      backoffMaxMs: job.cell.configuration.llmBackoffMaxMs,
      retryMaxWaitMs: job.cell.configuration.llmRetryMaxWaitMs,
      backoffJitter: job.cell.configuration.llmBackoffJitter,
      topP: job.cell.configuration.topP,
      topK: job.cell.configuration.topK,
      presencePenalty: job.cell.configuration.presencePenalty,
      samplingSeed: job.cell.configuration.samplingSeed,
    };
    const rescore = options.replay?.rescore === true;
    const liveLlm = createLlm(
      job.cell.configuration.model,
      logger,
      llmOptions,
      rawDir,
      rescore ? rescoreEnvironment(options.environment) : options.environment,
    );
    llmTelemetry = liveLlm;
    if (advisorModel !== undefined && options.replay) {
      throw new Error(`${job.task.taskId}: replay is not available with response.advisorModel`);
    }
    // A raw directory of its own: everything that reads `raw/llm/` sees the worker's calls only.
    const advisorLlm =
      advisorModel === undefined
        ? null
        : createLlm(
            advisorModel,
            logger,
            llmOptions,
            path.join(rawDir, "advisor"),
            options.environment,
          );
    advisorTelemetry = advisorLlm;
    const recordedRun = options.replay?.runs.get(resumeRunKey(job.task.taskId, job.repetition));
    if (options.replay && !recordedRun) {
      throw new Error(`replay bundle has no recorded run for ${job.task.taskId}#${job.repetition}`);
    }
    replaySession = recordedRun ? createReplaySession(liveLlm, recordedRun, { rescore }) : null;
    const llm = replaySession?.llm ?? liveLlm;
    if (recordedRun) {
      logger.log(
        `Replay: ${recordedRun.calls} recorded call(s) of ${recordedRun.source.experimentId} are answered without a request`,
      );
    }

    /** Voranalyse vor Rundenbeginn: ein einzelner Call (brief) bzw. ein generischer Leitfaden
     *  (placebo). Beide kosten weder n noch m — das Budget zählt Engine-Runden. */
    const preAnalysisMode = job.task.response.preAnalysis ?? "off";
    const preVisibility = job.task.response.preAnalysisTestVisibility ?? "none";
    let preAnalysisTelemetry: Record<string, unknown> | null = null;
    let preAnalysisTerminal: LlmProviderTerminalError | null = null;
    if (preAnalysisMode !== "off") {
      let preAnalysisText = "";
      if (preAnalysisMode === "placebo") {
        preAnalysisText = job.task.prompt.preAnalysisPlacebo ?? "";
      } else {
        const preTests = visibleTestsBlock(
          testSourceMap(),
          preVisibility === "always" ? "always" : "none",
        );
        const kontextPrompt = renderInitialPrompt(
          job,
          workspace,
          preTests,
          "",
          closureImportsBlock,
          installedPackagesBlock,
        );
        try {
          preAnalysisText = await llm(
            job.task.prompt.preAnalysisSystem ?? "",
            `${kontextPrompt}\n\n---\n\n${job.task.prompt.preAnalysisInstruction ?? ""}`,
            "preanalysis",
          );
        } catch (error) {
          if (!(error instanceof LlmProviderTerminalError)) throw error;
          preAnalysisTerminal = error;
        }
      }
      preAnalysisTelemetry = {
        mode: preAnalysisMode,
        ...(preAnalysisMode === "brief" ? { testVisibility: preVisibility } : {}),
        chars: preAnalysisText.length,
        truncated: preAnalysisText.length > PRE_ANALYSIS_BLOCK_CAP,
      };
      logger.log(
        `Voranalyse (${preAnalysisMode}): ${preAnalysisText.length} Zeichen${
          preAnalysisTerminal ? " — terminaler Providerfehler" : ""
        }`,
      );
      initialPrompt = renderInitialPrompt(
        job,
        workspace,
        visibleTests(),
        renderPreAnalysisBlock(preAnalysisText),
        closureImportsBlock,
        installedPackagesBlock,
      );
    }
    /** Sichtbare Modellantwort je Runde, relativ zu `taskWork` und zugleich Pfad im Artefakt-
     *  Snapshot. Der Reasoning-Anteil bleibt außen vor, hier steht nur der sichtbare Output. */
    const responseFiles: string[] = [];
    const persistRoundResponse = (output: string, roundKey: string): void => {
      const relative = path.posix.join("rounds", roundKey, "response.txt");
      const target = path.join(taskWork, "rounds", roundKey, "response.txt");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, output);
      responseFiles.push(relative);
    };
    const testExecutions: Array<Record<string, unknown>> = [];
    /** Nur auffällige Toolchain-Aufrufe: gescheiterte und still wiederholte. */
    const preScriptExecutions: Array<Record<string, unknown>> = [];
    /** Bei typecheckScope=solution-files nicht gewertete Diagnosen je Runde. */
    const typecheckIgnoredDiagnostics: TypecheckIgnoredRound[] = [];
    const postPassChecks: Array<any> = [];
    let postPassBaselineTelemetry: Record<string, unknown> | null = null;
    let generatedFiles: string[] = [];
    /** Model files of the whole run; `generatedFiles` starts anew with every stage. */
    const stagedGeneratedFiles = new Set<string>();
    /** Über den gesamten Lauf akzeptierte Hilfsdateien; sie bleiben Bestandteil des Arbeitsbaums. */
    const helperFiles = new Set<string>();
    /** Reparaturrunden als SEARCH/REPLACE-Edits statt als Vollausgabe aller Zieldateien. */
    const repairEdits = job.task.response.repairResponseFormat === "search-replace";
    /** Gesprächsmodus: ein Nachrichtenverlauf über alle Runden, Rückmeldungen nur mit Neuem. */
    const conversationMode = job.task.response.repairContext === "conversation";
    const failureContext = job.task.response.failureContextFiles === "on";
    // The conversation state below belongs to one conversation: a staged run replaces it when a
    // stage opens its own.
    let conversationFiles = new ConversationFileState();
    // A version task edits files that already exist: the initial prompt shows every allowed file
    // as initialised, so only files changed since then are re-shown.
    if (conversationMode && !isFrameworkMigration(job.task)) {
      conversationFiles.noteModelFiles(
        new Map(
          closureFiles(workspace, job.task).flatMap((file) =>
            file.content === null ? [] : [[file.path, file.content] as const],
          ),
        ),
      );
    }
    let failureContextState = new FailureContextState();
    // The initial prompt already carried the list; the one-time list on module-not-found is moot.
    if (installedPackagesBlock) failureContextState.packageListShown = true;
    /** Output-contract error of the answer evaluated last; `null` when the answer was applied. */
    let roundResponseError: MigrationResponseError | null = null;
    /** Diagnosis of the last check that ran (typecheck, test collection, tests), as shown to the
     *  model. A rejected answer leaves it open; the detailed feedback repeats it. */
    let openDiagnosis: OpenDiagnosis | null = null;
    /** Testdateien, deren Quelltext das Gespräch bereits enthält (bei always im Initialprompt). */
    let shownTestFiles = new Set<string>(
      visibility === "always" || visibility === "tests-only" ? job.task.tests.files : [],
    );
    let editFormatShown = false;
    const conversationFeedbacks: Array<Record<string, unknown>> = [];
    /** Zusätzliche Style-Dateien im Arbeitsbaum; nur für Edit-Runden geführt, dort sind sie
     *  Edit-Ziel und Teil des gezeigten Dateistands. */
    const styleFiles = new Set<string>();
    /** Open relative imports of `files`, recorded for the run result. */
    const collectClosureHints = (round: number, files: readonly string[]): string[] => {
      const hints = moduleClosureHints({
        workspace,
        files,
        allowedFiles: [...effectiveTask().allowedFiles, ...helperFiles],
        target: job.task.objective.target.name,
        helperFilesAllowed: job.task.response.helperFiles === "on",
      });
      for (const message of hints) closureHints.push({ round, message });
      if (hints.length) logger.log(`Modul-Closure: ${hints.length} offene relative Importe`);
      return hints;
    };
    /** The check steps of a solution; both solvers run exactly these. */
    const checks = createSolutionChecks({
      task: job.task,
      workspace,
      taskWork,
      logger,
      sweepTestRemains,
      writeProcessDump,
      addInfrastructureRetries: (count) => {
        infrastructureRetries += count;
      },
      preScriptExecutions,
      typecheckIgnoredDiagnostics,
    });
    const staging = job.task.staging;
    type Stage = NonNullable<MigrationTaskManifest["staging"]>["stages"][number];
    /** Only a plan with several stages is driven stage by stage; a one-stage plan runs exactly
     *  like single-pass. */
    const stagedPlan = staging && staging.stages.length > 1 ? staging : null;
    const stageTelemetry = new Map<
      number,
      { shownMigratedFiles: string[]; shownTestFiles: string[]; revisedEarlierFiles: Set<string> }
    >();
    const allTestsVisible = visibility === "always" || visibility === "tests-only";
    /** Visible test files that import a file of the stage directly. */
    const stageTestFiles = (stage: Stage): string[] => {
      const targets = new Set(stage.files);
      const aliases = job.task.response.importRewrite?.aliases ?? [];
      return [...testSourceMap()]
        .filter(([file, content]) =>
          importSpecifiers(content).some(
            (specifier) => resolveWithinBundle(specifier, file, targets, aliases) !== null,
          ),
        )
        .map(([file]) => file)
        .sort();
    };
    const buildAdapter = (stage: Stage | null) => {
      const isFinalStage = stage === null || stage.index === stagedPlan!.stages.length;
      const stageLabel =
        stage === null ? "" : `Stufe ${stage.index}/${stagedPlan!.stages.length} · `;
      const scopedTask = (): MigrationTaskManifest => {
        const base = effectiveTask();
        return stage === null ? base : { ...base, allowedFiles: stage.files.map(renamePath) };
      };
      /** Migrated files of earlier stages that the opening message of the stage shows: the stage
       *  may edit them, it does not have to deliver them. */
      const shownMigratedFiles = (): string[] =>
        stage === null ? [] : stage.migratedFiles.map(renamePath);
      /** Opens the conversation of the stage: everything that describes what a conversation has
       *  seen starts anew, the working tree and the run-wide file sets carry on. */
      const openStage = (current: Stage): string => {
        const migrated = closureFiles(workspace, job.task, shownMigratedFiles()).flatMap((file) =>
          file.content === null ? [] : [{ path: file.path, content: file.content }],
        );
        const tests = !allTestsVisible
          ? []
          : isFinalStage
            ? [...testSourceMap().keys()]
            : stageTestFiles(current);
        conversationFiles = new ConversationFileState();
        conversationFiles.noteModelFiles(
          new Map(migrated.map((file) => [file.path, file.content])),
        );
        failureContextState = new FailureContextState();
        if (installedPackagesBlock) failureContextState.packageListShown = true;
        roundResponseError = null;
        openDiagnosis = null;
        editFormatShown = false;
        shownTestFiles = new Set(isFinalStage && allTestsVisible ? job.task.tests.files : tests);
        roundClosureHints = [];
        roundRejectedFiles = [];
        roundUnparsedEdits = [];
        // The style clean-up of a full answer must not remove the files of the earlier stages.
        generatedFiles = [];
        stageTelemetry.set(current.index, {
          shownMigratedFiles: migrated.map((file) => file.path),
          shownTestFiles: tests,
          revisedEarlierFiles: new Set(),
        });
        return renderMigrationPromptTemplate(
          job.cell.promptPrefix
            ? `${job.cell.promptPrefix}\n\n---\n\n${current.initial!}`
            : current.initial!,
          {
            lintBlock: renderLintBlock(lintHintsFor(workspace, job.task)),
            visibleTests: isFinalStage
              ? visibleTests()
              : renderTestSourceBlock(VISIBLE_TESTS_INTRO, testSources(testSourceMap(), tests)),
            migratedFiles: migratedFilesBlock(migrated, job.task.response.stagedRepairContext),
            closureImports: closureImportsBlock,
            installedPackages: installedPackagesBlock,
          },
        );
      };
      const openingPrompt = stage === null ? initialPrompt : openStage(stage);
      /** Error text of a static round as the feedback shows it. */
      const shownStaticError = (evaluation: StaticRoundEvaluation): string =>
        staticErrorScope === "first-file"
          ? scopeStaticErrors(evaluation.message)
          : evaluation.message;
      /** Test files whose source a failing assertion round brings into the conversation. */
      const failedTestFilesOf = (evaluation: AssertionRoundEvaluation): string[] => {
        const known = new Set(job.task.tests.files);
        const failed = (evaluation.failedTestFiles ?? []).filter((file) => known.has(file));
        return failed.length ? failed : [...testSourceMap().keys()];
      };
      return {
        systemPrompt: job.task.prompt.system,
        // Im Gesprächsmodus bleibt der Initial-Systemprompt stehen (stabiler Cache-Präfix); die
        // Edit-Formatanweisung kommt einmalig mit der ersten Rückmeldung.
        ...(repairEdits && !conversationMode
          ? { retrySystemPrompt: job.task.prompt.retrySystem }
          : {}),
        initialPrompt: openingPrompt,
        async evaluateResponse(
          output: string,
          round: number,
          phase: MigrationRoundPhase,
        ): Promise<RoundEvaluation> {
          // Die Erstantwort (je Stufe) legt die Zieldateien erst an und bleibt deshalb Vollausgabe;
          // in einer Versionsaufgabe (format search-replace) liegen sie schon vor.
          const editRound =
            repairEdits && (phase === "repair" || job.task.response.format === "search-replace");
          persistRoundResponse(output, `${round}`);
          const activeTask = scopedTask();
          const optionalFiles = shownMigratedFiles();
          const bareBlockFallback = phase === "initial" && !isFrameworkMigration(activeTask);
          if (conversationMode) {
            conversationFiles.noteModelFiles(
              modelFileBlocks(output, editRound, activeTask, jsxRenamed, bareBlockFallback),
            );
          }
          roundClosureHints = [];
          roundRejectedFiles = [];
          roundUnparsedEdits = [];
          roundResponseError = null;
          let applied: AppliedResponse;
          try {
            applied = editRound
              ? applyRepairEdits(
                  output,
                  workspace,
                  activeTask,
                  optionalFiles,
                  jsxRenamed,
                  helperFiles,
                  styleFiles,
                  bareBlockFallback,
                )
              : applyResponse(
                  output,
                  workspace,
                  activeTask,
                  optionalFiles,
                  jsxRenamed,
                  helperFiles,
                );
            for (const file of applied.helperFiles ?? []) helperFiles.add(file);
            roundRejectedFiles = [...applied.unexpectedFiles];
            roundUnparsedEdits = [...(applied.ungeparsteBloecke ?? [])];
            if (roundUnparsedEdits.length) {
              logger.log(
                `Edit-Format: ${roundUnparsedEdits.length} SEARCH-Block/Blöcke nicht geparst`,
              );
            }
            if (jsxExtensionRename) {
              const renames = renameJsxFiles(round, applied.receivedFiles, [
                ...generatedFiles,
                ...applied.receivedFiles,
              ]);
              if (renames.length) {
                applied.receivedFiles = applied.receivedFiles.map(renamePath);
                for (const rename of renames) {
                  if (stagedGeneratedFiles.delete(rename.from)) {
                    stagedGeneratedFiles.add(rename.to);
                  }
                }
              }
            }
            // Eine Edit-Runde nennt nur, was sie ändert: dort ist eine nicht genannte Style-Datei
            // nicht veraltet.
            if (job.task.response.format === "full-files" && !editRound) {
              for (const stale of generatedFiles) {
                if (
                  STYLE_FILE.test(stale) &&
                  !activeTask.allowedFiles.includes(stale) &&
                  !applied.receivedFiles.includes(stale)
                ) {
                  fs.rmSync(resolveWithin(workspace, stale, "veraltete Style-Datei"), {
                    force: true,
                  });
                  styleFiles.delete(stale);
                }
              }
            }
            generatedFiles = editRound
              ? [...new Set([...generatedFiles.map(renamePath), ...applied.receivedFiles])]
              : applied.receivedFiles;
            if (repairEdits) {
              const known = new Set([...effectiveTask().allowedFiles, ...optionalFiles]);
              for (const file of applied.receivedFiles) {
                if (STYLE_FILE.test(file) && !known.has(file) && !helperFiles.has(file)) {
                  styleFiles.add(file);
                }
              }
            }
            /** Dateien, deren Importe diese Runde zu prüfen sind: in Edit-Runden der gesamte
             *  Modellbestand, weil unberührte Dateien sonst aus der Rückmeldung fielen. */
            const roundFiles = editRound ? generatedFiles : applied.receivedFiles;
            for (const file of applied.receivedFiles) stagedGeneratedFiles.add(file);
            for (const file of applied.receivedFiles) candidatePaths.add(file);
            for (const file of optionalFiles) candidatePaths.add(file);
            for (const file of effectiveTask().allowedFiles) candidatePaths.add(file);
            if (stage !== null) {
              const revised = stageTelemetry.get(stage.index)!.revisedEarlierFiles;
              for (const file of applied.receivedFiles) {
                if (optionalFiles.includes(file)) revised.add(file);
              }
            }
            if (importExtensionRewrite) normalizeImports(roundFiles);
            if (moduleClosureFeedback) {
              roundClosureHints = collectClosureHints(round, roundFiles);
            }
          } catch (error) {
            if (!(error instanceof MigrationResponseError)) throw error;
            roundRejectedFiles = [...error.unexpected];
            roundResponseError = error;
            return {
              kind: "static",
              errorKind: error.kind,
              message: error.message,
              ...(stagnationTermination
                ? { stagnationKey: `output-contract:${error.kind}:${error.message}` }
                : {}),
              details: {
                unexpectedFiles: error.unexpected,
                ...(error.editFehler ? { editFehler: error.editFehler } : {}),
              },
            };
          }
          const preScripts = await checks.runPreScripts({
            round,
            solutionFiles: () => [
              ...effectiveTask().allowedFiles,
              ...helperFiles,
              ...generatedFiles,
              ...stagedGeneratedFiles,
            ],
            // Before the last stage the targets of the later stages are still stubs and the
            // sealed tests address modules that do not exist yet: only diagnostics located in
            // what has been delivered so far can be the fault of this stage.
            reviewFailure: (failure) => {
              const scoped = isFinalStage
                ? null
                : stageScopedDiagnostics(
                    failure.output,
                    new Set([
                      ...stagedPlan!.stages
                        .filter((delivered) => delivered.index <= stage!.index)
                        .flatMap((delivered) => delivered.files.map(renamePath)),
                      ...stagedGeneratedFiles,
                      ...helperFiles,
                      ...styleFiles,
                    ]),
                  );
              if (!scoped) return failure;
              logger.log(
                `${stageLabel}${failure.script}: ${scoped.counted.length} diagnostic(s) in delivered files, ${scoped.ignored.length} elsewhere ignored${
                  scoped.ignored.length
                    ? ` (${[...new Set(scoped.ignored.map((block) => block.file))].sort().join(", ")})`
                    : ""
                }`,
              );
              if (!scoped.counted.length) return null;
              return {
                ...failure,
                message: scoped.counted
                  .map((block) => block.text)
                  .join("\n")
                  .slice(0, 6000),
              };
            },
          });
          if (preScripts.kind !== "ok") {
            const failed = preScriptFailureEvaluation(
              preScripts,
              applied,
              preScripts.kind === "static" && testfileStallTermination
                ? testfileStallKey(preScripts.output, effectiveTask().allowedFiles)
                : null,
            );
            return failed.kind === "static" && preScripts.kind === "static"
              ? {
                  ...failed,
                  repeatKey: staticRepeatKey(failed.errorKind, failed.message, preScripts.output),
                }
              : failed;
          }
          if (!isFinalStage) return { kind: "stage-pass", details: applied };
          const tests = await checks.runTests({ applied });
          testExecutions.push({ round, ...tests.execution });
          const evaluation: RoundEvaluation =
            tests.evaluation.kind === "static"
              ? {
                  ...tests.evaluation,
                  repeatKey: staticRepeatKey(tests.evaluation.errorKind, tests.evaluation.message),
                }
              : tests.evaluation.kind === "assertion" && !tests.evaluation.pass
                ? { ...tests.evaluation, repeatKey: testsRepeatKey(tests.run) }
                : tests.evaluation;
          if (evaluation.kind === "assertion" && evaluation.pass && job.task.tests.postPass) {
            if (POST_PASS_SEMAPHORE.active() >= POST_PASS_CONCURRENCY) {
              logger.log(
                `Post-PASS wartet auf freien Build-Slot (${POST_PASS_SEMAPHORE.active()} in Arbeit)`,
              );
            }
            const queuedStart = Date.now();
            let queuedMs = 0;
            const runPostPass = () =>
              POST_PASS_SEMAPHORE.run(() => {
                queuedMs = Date.now() - queuedStart;
                const selection = {
                  ...(postPassStages === undefined ? {} : { stages: postPassStages }),
                  ...(versionBuildRecord ? { continueOnFailure: true } : {}),
                };
                return postPassFresh
                  ? runFreshPostPass({
                      taskWork,
                      workspace,
                      workspaceLayer,
                      dependencyRoot: options.dependencyRoot!,
                      dependencyKey: job.task.workspace.dependencyKey,
                      packageRoot: job.task.tests.packageRoot,
                      round,
                      logDir: runDir,
                      timeout: job.task.tests.timeoutMs,
                      candidatePaths,
                      ...selection,
                    })
                  : runPostPassValidationAsync({
                      tree: workspace,
                      packageRoot: job.task.tests.packageRoot,
                      round,
                      logDir: runDir,
                      timeout: job.task.tests.timeoutMs,
                      ...selection,
                    });
              });
            if (versionBuildRecord) {
              // Recorded only: neither a failed check nor a crashed one changes the round result.
              let recorded: Awaited<ReturnType<typeof runPostPass>>;
              try {
                recorded = await runPostPass();
              } catch (error) {
                sweepTestRemains();
                const message = error instanceof Error ? error.message : String(error);
                postPassChecks.push({
                  round,
                  counted: false,
                  ok: false,
                  infrastructureKind:
                    error instanceof InfrastructureError ? error.kind : "post-pass-exception",
                  message,
                  queuedMs,
                  ...(postPassFresh ? { workspace: "fresh" } : {}),
                });
                logger.log(`Post-PASS (recorded only) failed to run: ${message}`);
                return evaluation;
              }
              sweepTestRemains();
              const failures = recorded.failures ?? (recorded.failure ? [recorded.failure] : []);
              postPassChecks.push(
                ...recorded.checks.map((check, index) => {
                  const failure = failures.find((entry) => entry.stage === check.stage);
                  return {
                    ...check,
                    round,
                    counted: false,
                    ...(failure
                      ? {
                          errorKind: failure.errorKind,
                          message: failure.message,
                          ...(failure.infrastructureKind
                            ? { infrastructureKind: failure.infrastructureKind }
                            : {}),
                        }
                      : {}),
                    ...(index === 0 ? { queuedMs } : {}),
                    ...(postPassFresh ? { workspace: "fresh" } : {}),
                  };
                }),
              );
              logger.log(
                `Post-PASS (recorded only): ${
                  recorded.checks.length
                    ? recorded.checks
                        .map((check) => `${check.stage}=${check.ok ? "ok" : "failed"}`)
                        .join(", ")
                    : "no planned checks"
                }`,
              );
              return evaluation;
            }
            const postPass = await runPostPass();
            sweepTestRemains();
            // Die Wartezeit gilt dem gesamten Post-PASS-Lauf, nicht je Stage: nur am ersten Eintrag.
            postPassChecks.push(
              ...postPass.checks.map((check, index) => ({
                ...check,
                ...(index === 0 ? { queuedMs } : {}),
                ...(postPassFresh ? { workspace: "fresh" } : {}),
              })),
            );
            if (!postPass.ok) {
              if (postPass.failure?.infrastructureKind) {
                writeProcessDump(`Post-PASS: ${postPass.failure.infrastructureKind}`);
                throw new InfrastructureError(
                  postPass.failure.infrastructureKind,
                  postPass.failure.message,
                );
              }
              const baseline = await postPassBaseline({
                workRoot: options.workRoot,
                workspaceLayer,
                layerPath: job.task.workspace.layerPath,
                dependencyRoot: options.dependencyRoot!,
                dependencyKey: job.task.workspace.dependencyKey,
                packageRoot: job.task.tests.packageRoot,
                timeout: job.task.tests.timeoutMs,
                ...(postPassStages === undefined ? {} : { stages: postPassStages }),
              });
              postPassBaselineTelemetry = baselineTelemetry(baseline);
              if (baseline.result.failure?.infrastructureKind) {
                throw new InfrastructureError(
                  baseline.result.failure.infrastructureKind,
                  baseline.result.failure.message,
                );
              }
              if (shouldWaivePostPass(postPass.failure, baseline.result)) {
                postPassChecks.push({
                  round,
                  stage: postPass.failure!.stage,
                  errorKind: postPass.failure!.errorKind,
                  message: postPass.failure!.message,
                  waived: true,
                  baseline: "broken",
                  baselineLogDir: baseline.logDir,
                  ...(postPassFresh ? { workspace: "fresh" } : {}),
                });
                logger.log(
                  `Post-PASS ${postPass.failure!.stage} im Gold-Baum ebenfalls fehlgeschlagen → Check nicht anwendbar, Runde gilt als PASS`,
                );
                return evaluation;
              }
              const errorKind = postPass.failure?.errorKind ?? "post-pass-failed";
              const message = postPass.failure?.message ?? "Post-PASS-Validierung fehlgeschlagen";
              return {
                kind: "static",
                errorKind,
                message,
                testBudgetConsumed: true,
                repeatKey: staticRepeatKey(errorKind, message),
                details: applied,
              };
            }
          }
          return evaluation;
        },
        buildRetryPrompt(evaluation: StaticRoundEvaluation | AssertionRoundEvaluation) {
          const scoped = scopedTask();
          const current = currentFiles(
            workspace,
            scoped,
            [
              ...scoped.allowedFiles,
              ...[...helperFiles].filter((file) => !scoped.allowedFiles.includes(file)).sort(),
              ...[...styleFiles].filter((file) => !scoped.allowedFiles.includes(file)).sort(),
            ],
            helperFiles,
            styleFiles,
          );
          const hints = lintHintsFor(workspace, job.task);
          logger.log(`Lint: ${hints.length} Vue-2-Muster`);
          const lintBlock = renderLintBlock(hints);
          let schnittstellenBlock = "";
          if (
            dependencyInterfaceFeedbackAb !== null &&
            letzteRunde >= dependencyInterfaceFeedbackAb
          ) {
            const schnittstellen = scanDependencyInterfaces({
              workspace,
              closureFiles: scoped.allowedFiles,
            });
            schnittstellenBlock = renderDependencyInterfacesBlock(schnittstellen);
            logger.log(
              `Abhängigkeits-Schnittstellen nach Runde ${letzteRunde}: ${schnittstellen.length} Komponente(n)`,
            );
          }
          const rejectedBlock = workspaceFidelity
            ? renderRejectedFilesBlock(roundRejectedFiles)
            : "";
          if (rejectedBlock) {
            logger.log(`Verworfene Dateien im Feedback: ${roundRejectedFiles.join(", ")}`);
          }
          const unparsedEditsBlock = renderUnparsedEditsBlock(roundUnparsedEdits);
          if (conversationMode) {
            // A stage conversation only knows the extra files it wrote itself.
            const extra = (file: string): boolean =>
              !scoped.allowedFiles.includes(file) &&
              (stage === null || generatedFiles.includes(file));
            const files = [
              ...scoped.allowedFiles,
              ...shownMigratedFiles(),
              ...[...helperFiles].filter(extra).sort(),
              ...[...styleFiles].filter(extra).sort(),
            ];
            const rejectedAnswer = detailedEditErrors ? roundResponseError : null;
            const changed = conversationFiles.takeChanged(
              files,
              (file) => {
                const absolute = resolveWithin(workspace, file, "Closure-Datei");
                return fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : null;
              },
              new Set(editFailureFiles(rejectedAnswer?.editFailure)),
            );
            const reshownFiles = changed.filter((file) => file.unchanged).map((file) => file.path);
            let failingTests = "";
            let newTestFiles: string[] = [];
            if (evaluation.kind === "assertion" && visibility === "on-failure") {
              newTestFiles = failedTestFilesOf(evaluation).filter(
                (file) => !shownTestFiles.has(file) && testSourceMap().has(file),
              );
              failingTests = renderTestSourceBlock(
                FAILING_TEST_SOURCES_INTRO,
                testSources(testSourceMap(), newTestFiles),
              );
              for (const file of newTestFiles) shownTestFiles.add(file);
            }
            const error = evaluation.kind === "static" ? shownStaticError(evaluation) : "";
            let context: ReturnType<typeof failureContextBlock> | null = null;
            if (failureContext) {
              context = failureContextBlock({
                // Nur was das Modell in der Rückmeldung tatsächlich liest (gleicher Auszug).
                text:
                  evaluation.kind === "assertion"
                    ? fatalErrorExcerpt(evaluation.failures.join("\n\n"), 6000)
                    : fatalErrorExcerpt(error, 6000),
                workspace,
                packageRoot: job.task.tests.packageRoot,
                excluded: new Set([
                  ...files,
                  ...generatedFiles,
                  ...stagedGeneratedFiles,
                  ...job.task.tests.files,
                  ...job.task.qualification.protectedFiles.map((file) => file.path),
                ]),
                state: failureContextState,
              });
            }
            const editFormat = editFormatShown
              ? ""
              : (job.task.prompt.conversationEditFormat ?? "");
            editFormatShown = true;
            const repeatedDiagnosis = rejectedAnswer ? openDiagnosis : null;
            if (detailedEditErrors && !roundResponseError) {
              openDiagnosis =
                evaluation.kind === "assertion"
                  ? { summary: ASSERTION_FAILURE_SUMMARY, text: evaluation.failures.join("\n\n") }
                  : { summary: errorSummary(evaluation.errorKind), text: error };
            }
            const nudged = noEditNudge && isNoEditAnswer(roundResponseError);
            const appendix = [
              ...(rejectedAnswer
                ? [renderEditFailureBlock(rejectedAnswer.editFailure), REJECTED_ANSWER_NOTE]
                : []),
              ...(nudged ? [NO_EDIT_NUDGE] : []),
              unparsedEditsBlock,
              rejectedBlock,
              ...(evaluation.kind === "static"
                ? [
                    renderModuleClosureBlock(roundClosureHints),
                    resolutionFeedback
                      ? renderResolutionBlock(
                          resolutionHints({ workspace, message: evaluation.message }),
                        )
                      : "",
                  ]
                : []),
              schnittstellenBlock,
              renderOpenDiagnosisBlock(repeatedDiagnosis),
            ]
              .filter(Boolean)
              .join("\n\n");
            const feedback = renderConversationFeedback(
              evaluation.kind === "assertion"
                ? job.task.prompt.retryConversationAssertion!
                : job.task.prompt.retryConversationStatic!,
              {
                ...(evaluation.kind === "assertion"
                  ? { failures: evaluation.failures, failuresAppendix: appendix }
                  : { error, errorAppendix: appendix, errorKind: evaluation.errorKind }),
                failingTestSources: failingTests,
                contextFiles: context?.text ?? "",
                changedFiles: renderChangedFilesBlock(
                  changed.map((file) => ({
                    ...file,
                    role: fileRole(scoped, file.path, helperFiles, styleFiles),
                  })),
                ),
                editFormat,
              },
            );
            conversationFeedbacks.push({
              afterRound: letzteRunde,
              ...(stage === null ? {} : { stage: stage.index }),
              kind: evaluation.kind,
              chars: feedback.length,
              changedFiles: changed.map((file) => file.path),
              ...(newTestFiles.length ? { testFiles: newTestFiles } : {}),
              ...(editFormat ? { editFormat: true } : {}),
              ...(nudged ? { noEditNudge: true } : {}),
              ...(rejectedAnswer
                ? {
                    editErrorFeedback: {
                      ...(rejectedAnswer.editFailure
                        ? { klasse: rejectedAnswer.editFailure.klasse }
                        : {}),
                      reshownFiles,
                      openDiagnosis: repeatedDiagnosis !== null,
                    },
                  }
                : {}),
              ...(context
                ? {
                    contextFiles: context.files,
                    ...(context.omitted.length ? { contextOmitted: context.omitted } : {}),
                    ...(context.packageList ? { packageList: true } : {}),
                  }
                : {}),
            });
            logger.log(
              `Gespräch: Rückmeldung nach Runde ${letzteRunde} (${feedback.length} Zeichen, ${changed.length} geänderte Datei(en)${context ? `, ${context.files.length} Kontextausschnitt(e)${context.packageList ? ", Paketliste" : ""}` : ""})`,
            );
            return feedback;
          }
          // Der Engine-Loop führt keine Nachrichtenhistorie: bei `always` müssen die Zieltests in
          // jeder Reparaturrunde erneut mitgegeben werden.
          return evaluation.kind === "assertion"
            ? renderMigrationPromptTemplate(job.task.prompt.retryAssertion, {
                failures: evaluation.failures,
                failuresAppendix: [unparsedEditsBlock, rejectedBlock, schnittstellenBlock]
                  .filter(Boolean)
                  .join("\n\n"),
                currentFiles: current,
                lintBlock,
                visibleTests: visibleTests(),
                failingTestSources: failingTestSourcesBlock(
                  testSourceMap(),
                  job.task,
                  visibility,
                  evaluation.failedTestFiles,
                ),
              })
            : renderMigrationPromptTemplate(job.task.prompt.retryStatic, {
                error:
                  staticErrorScope === "first-file"
                    ? scopeStaticErrors(evaluation.message)
                    : evaluation.message,
                errorAppendix: [
                  unparsedEditsBlock,
                  rejectedBlock,
                  renderModuleClosureBlock(roundClosureHints),
                  resolutionFeedback
                    ? renderResolutionBlock(
                        resolutionHints({ workspace, message: evaluation.message }),
                      )
                    : "",
                  schnittstellenBlock,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
                errorKind: evaluation.errorKind,
                currentFiles: current,
                lintBlock,
                visibleTests: visibleTests(),
              });
        },
        ...(advisorLlm && stage === null
          ? {
              async advise(request: AdvisorRequest): Promise<string | null> {
                const { evaluation } = request;
                const scoped = scopedTask();
                // What the worker has been shown or is shown with this feedback, nothing beyond.
                const shownTests = allTestsVisible
                  ? visibleTests()
                  : visibility === "on-failure"
                    ? renderTestSourceBlock(
                        VISIBLE_TESTS_INTRO,
                        testSources(testSourceMap(), [
                          ...shownTestFiles,
                          ...(evaluation.kind === "assertion" ? failedTestFilesOf(evaluation) : []),
                        ]),
                      )
                    : "";
                const prompt = renderAdvisorRequest(job.task.prompt.advisorRequest!, {
                  installedPackages: installedPackagesBlock,
                  repeatCount: request.streak,
                  checkOutput: fatalErrorExcerpt(
                    evaluation.kind === "assertion"
                      ? evaluation.failures.join("\n\n")
                      : shownStaticError(evaluation),
                    6000,
                  ),
                  visibleTests: shownTests,
                  currentFiles: currentFiles(
                    workspace,
                    scoped,
                    [
                      ...scoped.allowedFiles,
                      ...[...helperFiles]
                        .filter((file) => !scoped.allowedFiles.includes(file))
                        .sort(),
                      ...[...styleFiles]
                        .filter((file) => !scoped.allowedFiles.includes(file))
                        .sort(),
                    ],
                    helperFiles,
                    styleFiles,
                  ),
                  attempts: request.attempts,
                });
                let advice = "";
                let error: string | null = null;
                try {
                  advice = await advisorLlm(
                    job.task.prompt.advisorSystem!,
                    prompt,
                    `${labelPrefix}#${request.round}#advisor`,
                  );
                } catch (failure) {
                  if (!(failure instanceof LlmProviderTerminalError)) throw failure;
                  error = failure.message;
                }
                const handover = renderAdvisorHandover(job.task.prompt.advisorHandover!, advice);
                if (!handover) error ??= "advisor returned no text";
                advisorCalls.push({
                  afterRound: request.round,
                  kind: evaluation.kind === "assertion" ? "tests" : "static",
                  streak: request.streak,
                  adviceChars: handover?.adviceChars ?? 0,
                  truncated: handover?.truncated ?? false,
                  ...(error === null ? {} : { error }),
                });
                logger.log(
                  `Advisor nach Runde ${request.round} (${request.streak}× dasselbe Prüfergebnis): ${
                    handover ? `${handover.adviceChars} Zeichen` : `ohne Diagnose (${error})`
                  }`,
                );
                return handover?.text ?? null;
              },
            }
          : {}),
        onDegenerationReroll(event: DegenerationRerollEvent) {
          logger.log(
            `${stageLabel}Runde ${event.round}: degenerierte Antwort (${event.limitKind}) verworfen, Anfrage wird einmalig wiederholt`,
          );
        },
        onRound(event: MigrationEngineRound) {
          letzteRunde = event.round;
          logger.log(
            `${stageLabel}Runde ${event.round}: ${event.klasse}${event.pass === undefined ? "" : event.pass ? " PASS" : " FAIL"}`,
          );
        },
      };
    };

    const labelPrefix = `${job.task.taskId}:${job.cell.id}:r${job.repetition}`;
    let engine: MigrationEngineResult;
    let stagingReport: Record<string, unknown> | null = null;
    /** Messages over all stage conversations of a run with several stages. */
    let stagedConversationMessages: number | null = null;
    let agentLoopReport: AgentLoopReport | null = null;
    if (preAnalysisTerminal) {
      engine = providerTerminalEngineResult(preAnalysisTerminal);
    } else if (toolLoop) {
      agentLive = {
        progress: createToolLoopProgress(),
        stats: null,
        testRuns: [],
        restored: null,
        budgetN: job.cell.configuration.budgetN,
        budgetM: job.cell.configuration.budgetM,
        maxOutputChars:
          job.task.response.agentToolOutputMaxChars ?? DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS,
        checkRounds:
          job.task.response.agentCheckBudget === "rounds"
            ? { maxTurns: job.task.response.agentMaxTurns ?? DEFAULT_AGENT_MAX_TURNS }
            : null,
        finishGuard: job.task.response.agentFinishGuard === "on",
        withoutFinish: job.task.response.agentFinishTool === "off",
        testBudgetStates: job.task.response.agentTestBudget === "states",
        missingOutputHintAlways: job.task.response.agentMissingOutputHint === "always",
      };
      const agent = await runAgentSolver({
        job,
        workspace,
        llm,
        logger,
        initialPrompt,
        labelPrefix,
        checks,
        normalization: {
          renamePath,
          ...(jsxExtensionRename
            ? { renameJsxFiles: (checkCall, files) => renameJsxFiles(checkCall, files, files) }
            : {}),
          ...(importExtensionRewrite ? { normalizeImports } : {}),
          ...(moduleClosureFeedback ? { closureHints: collectClosureHints } : {}),
        },
        helperFiles,
        testExecutions,
        live: agentLive,
      });
      engine = agent.engine;
      agentLoopReport = agent.report;
      // Als Artefakt im Manifest; der Lauf ist damit ohne Begleitdatei vollständig.
      fs.writeFileSync(path.join(taskWork, "agent-transcript.json"), agent.transcript);
      responseFiles.push("agent-transcript.json");
      agentLive = null;
      generatedFiles = agent.writtenFiles;
      for (const file of agent.helperFiles) helperFiles.add(file);
    } else if (!stagedPlan) {
      const openingChars = job.task.prompt.system.length + initialPrompt.length;
      engine = await runMigrationEngine({
        llm,
        budgetN: job.cell.configuration.budgetN,
        budgetM: job.cell.configuration.budgetM,
        labelPrefix,
        degenerationReroll,
        adapter: buildAdapter(null),
        ...(conversationMode
          ? {
              conversation: {
                // Wie im Agentenmodus: je Task und Zelle stabil.
                promptCacheKey: sha256(`${job.task.taskId}:${job.cell.id}`).slice(0, 32),
                ...(replaySession ? { replay: replaySession.hook } : {}),
              },
            }
          : {}),
        ...(advisorLlm ? { advisor: { trigger: advisorTrigger } } : {}),
      });
      if (engine.conversation) {
        fs.writeFileSync(
          path.join(taskWork, "conversation-transcript.json"),
          `${JSON.stringify(
            {
              schemaVersion: "repair-conversation-transcript-v1",
              messages: engine.conversation.messages,
            },
            null,
            2,
          )}\n`,
        );
        responseFiles.push("conversation-transcript.json");
      }
      if (staging) {
        const [stage] = staging.stages;
        stagingReport = {
          strategy: staging.strategy,
          maxStages: staging.maxStages,
          ...(job.task.response.stagedRepairContext === undefined
            ? {}
            : { repairContext: job.task.response.stagedRepairContext }),
          stages: [
            {
              index: stage.index,
              sourceFiles: stage.sourceFiles,
              files: stage.files,
              firstRound: engine.rounds.at(0)?.round ?? null,
              lastRound: engine.rounds.at(-1)?.round ?? null,
              llmCalls: engine.budget.usedN,
              staticClean: engine.outcome.assertionPhaseReached,
              revisedEarlierFiles: [],
              shownMigratedFiles: [],
              shownUserFiles: [],
              shownTestFiles: allTestsVisible ? [...testSourceMap().keys()] : [],
              inputChars: openingChars,
            },
          ],
        };
      }
    } else {
      const staged = await runStagedMigration({
        llm,
        budgetN: job.cell.configuration.budgetN,
        budgetM: job.cell.configuration.budgetM,
        labelPrefix,
        degenerationReroll,
        stages: stagedPlan.stages,
        adapterFor: (stage) => {
          const adapter = buildAdapter(stage);
          if (stage.index === 1) initialPrompt = adapter.initialPrompt;
          return adapter;
        },
        promptCacheKey: (stage) =>
          sha256(`${job.task.taskId}:${job.cell.id}:s${stage.index}`).slice(0, 32),
      });
      engine = staged.engine;
      const reached = staged.stages.filter((stage) => stage.firstRound !== null);
      fs.writeFileSync(
        path.join(taskWork, "conversation-transcript.json"),
        `${JSON.stringify(
          {
            schemaVersion: STAGED_CONVERSATION_TRANSCRIPT_SCHEMA,
            stages: reached.map((stage) => ({ index: stage.index, messages: stage.messages })),
          },
          null,
          2,
        )}\n`,
      );
      responseFiles.push("conversation-transcript.json");
      stagedConversationMessages = reached.reduce((sum, stage) => sum + stage.messages.length, 0);
      stagingReport = {
        strategy: stagedPlan.strategy,
        maxStages: stagedPlan.maxStages,
        ...(job.task.response.stagedRepairContext === undefined
          ? {}
          : { repairContext: job.task.response.stagedRepairContext }),
        stages: stagedPlan.stages.map((stage, position) => {
          const { messages: _messages, ...run } = staged.stages[position];
          const shown = stageTelemetry.get(stage.index);
          return {
            index: stage.index,
            sourceFiles: stage.sourceFiles,
            files: stage.files,
            firstRound: run.firstRound,
            lastRound: run.lastRound,
            llmCalls: run.llmCalls,
            staticClean: run.staticClean,
            revisedEarlierFiles: [...(shown?.revisedEarlierFiles ?? [])].sort(),
            shownMigratedFiles: shown?.shownMigratedFiles ?? [],
            shownUserFiles: shown ? stage.userFiles : [],
            shownTestFiles: shown?.shownTestFiles ?? [],
            inputChars: run.inputChars,
          };
        }),
      };
    }
    verifyQualification(options.bundleRoot, workspace, job.task);
    const terminalReason =
      engine.terminalKind ??
      engine.failureReason ??
      (engine.outcome.pass ? "pass" : "budget-exhausted");
    const artifacts = snapshotTaskArtifacts({
      bundleRoot: options.bundleRoot,
      workspace,
      runDir,
      task: effectiveTask(),
      generatedFiles: [...new Set([...generatedFiles, ...stagedGeneratedFiles])],
      taskWork,
      responseFiles,
    });
    result = {
      ...jobResultBase(job),
      prompt: {
        systemSha256: sha256(job.task.prompt.system),
        initialSha256: sha256(initialPrompt),
        ...(job.task.prompt.retrySystem === undefined
          ? {}
          : { retrySystemSha256: sha256(job.task.prompt.retrySystem) }),
      },
      response: job.task.response,
      ...(preAnalysisTelemetry ? { preAnalysis: preAnalysisTelemetry } : {}),
      ...(importExtensionRewrite ? { importRewrites } : {}),
      ...(moduleClosureFeedback ? { moduleClosureHints: closureHints } : {}),
      ...(closureImportScan ? { closureImportContext: closureImportScan } : {}),
      ...(promptPackages ? { installedPackagesPrompt: { packages: promptPackages.length } } : {}),
      ...(promptStubs
        ? {
            environmentStubsPrompt: {
              packages: promptStubs.packages.length,
              modules: promptStubs.modules.length,
            },
          }
        : {}),
      ...(jsxExtensionRename ? { jsxRenames } : {}),
      ...(helperFiles.size ? { helperFiles: [...helperFiles].sort() } : {}),
      ...(infrastructureRetries ? { infrastructureRetries } : {}),
      ...(agentLoopReport
        ? { agentLoop: agentLoopReport, diagnostics: agentDiagnostics(agentLoopReport) }
        : {}),
      ...(engine.conversation || stagedConversationMessages !== null
        ? {
            repairConversation: {
              messages: stagedConversationMessages ?? engine.conversation!.messages.length,
              feedbacks: conversationFeedbacks,
            },
          }
        : {}),
      artifacts,
      budget: engine.budget,
      rounds: engine.rounds,
      ...(stagingReport ? { staging: stagingReport } : {}),
      degeneration: engine.degeneration,
      ...(engine.degenerationRerolls.length
        ? { degenerationRerolls: engine.degenerationRerolls }
        : {}),
      outcome: engine.outcome,
      ...(engine.earlyTermination ? { earlyTermination: engine.earlyTermination } : {}),
      terminal: runTerminal({
        // Ein Absturz der Ausführungsumgebung sagt nichts über den Lauf aus; er darf wiederholt
        // werden, während ein terminales Providerergebnis abgeschlossen bleibt.
        resume: engine.terminalKind ? TERMINAL_KINDS[engine.terminalKind].resume : "complete",
        outcome: engine.outcome.pass ? "pass" : engine.terminalKind ? "not-evaluable" : "fail",
        reason: terminalReason,
      }),
      failure:
        engine.failureReason || engine.lastError
          ? { reason: engine.failureReason, detail: engine.lastError }
          : null,
      tests: {
        plan: job.task.tests,
        executions: testExecutions,
        ...(preScriptExecutions.length ? { preScriptExecutions } : {}),
        ...(typecheckIgnoredDiagnostics.length ? { typecheckIgnoredDiagnostics } : {}),
        postPassChecks,
        ...(postPassFresh ? { postPassWorkspace: "fresh" } : {}),
        postPassBaseline: postPassBaselineTelemetry,
      },
      ...llmResultFields(),
      ...advisorResultFields(),
      ...replayResultFields(),
      runtime: runtimeResult(options, startedAt, startedMs),
    };
  } catch (error) {
    const abortedAgent =
      agentLive && llmTelemetry
        ? agentReport(agentLive, llmTelemetry.usage, {
            endReason: "error",
            error: error instanceof Error ? error.message : String(error),
          })
        : null;
    result = {
      ...jobResultBase(job),
      ...(abortedAgent
        ? { agentLoop: abortedAgent, diagnostics: agentDiagnostics(abortedAgent) }
        : {}),
      outcome: { pass: false, assertionPhaseReached: false },
      terminal: runTerminal({
        resume: "retryable",
        outcome: "not-evaluable",
        reason: error instanceof InfrastructureError ? error.kind : "harness-exception",
      }),
      failure: { detail: error instanceof Error ? error.message : String(error) },
      ...llmResultFields(),
      ...advisorResultFields(),
      ...replayResultFields(),
      runtime: runtimeResult(options, startedAt, startedMs),
    };
  } finally {
    sweepTestRemains();
    if (result!) result.runtime = { ...result.runtime, sweptProcesses };
    fs.rmSync(taskWork, { recursive: true, force: true });
  }
  return {
    result,
    supportingFiles: {
      "prompt.txt": `=== SYSTEM ===\n${job.task.prompt.system}\n\n=== USER ===\n${initialPrompt}\n`,
      "run-log.txt": logger.text(),
      // Nur nach einem Abbruch: im Normalfall liegt das Transkript bereits im Artefaktmanifest.
      ...(agentLive === null ? {} : { "agent-transcript.json": agentTranscriptJson(agentLive) }),
    },
  };
}

async function executeJob(
  options: RunMigrationPlanOptions,
  job: MigrationJob,
  jobIndex: number,
): Promise<{ exitCode: number; taskId: string; cellId: string }> {
  const runDir = jobDirectory(options.outputRoot, job);
  if (fs.existsSync(path.join(runDir, "run-result.json"))) {
    throw new Error(`Finalisierter Lauf existiert bereits: ${runDir}`);
  }
  for (let retries = 0; ; retries += 1) {
    await FORK_PRESSURE_GATE.wait();
    fs.mkdirSync(runDir, { recursive: true });
    const outcome = await executeJobAttempt(options, job, jobIndex, runDir);
    const retryable =
      outcome.result.terminal?.outcome === "not-evaluable" &&
      forkPressureDetected(outcome.result) &&
      retries < FORK_PRESSURE_MAX_RETRIES;
    if (!retryable) {
      const result = outcome.result;
      result.runtime = { ...result.runtime, forkPressureRetries: retries };
      finalizeRun({ runDir, result, supportingFiles: outcome.supportingFiles });
      return {
        exitCode: result.terminal?.outcome === "not-evaluable" ? 1 : 0,
        taskId: job.task.taskId,
        cellId: job.cell.id,
      };
    }
    const pauseMs = FORK_PRESSURE_GATE.trip();
    console.error(
      `[run] Fork-Druck (PID-Limit) bei ${job.task.taskId}: Pool pausiert ${Math.round(
        pauseMs / 1_000,
      )} s, Wiederholung ${retries + 1}/${FORK_PRESSURE_MAX_RETRIES}`,
    );
    // Der Versuch hat bereits Teilartefakte (raw/) abgelegt; der Neustart braucht das Verzeichnis leer.
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

function orderJobs(
  tasks: Array<{ path: string; manifest: MigrationTaskManifest }>,
  cells: MigrationPlanCell[],
  repetitions: number,
  ordering: "cell-major" | "task-major-rotating",
  seed: string,
  matrixId: string,
  datasetId: string | null,
  corpusSha256: string | null,
): MigrationJob[] {
  const orderedTasks =
    ordering === "cell-major"
      ? tasks
      : [...tasks].sort((left, right) =>
          sha256(`${seed}:${left.manifest.taskId}`).localeCompare(
            sha256(`${seed}:${right.manifest.taskId}`),
          ),
        );
  const jobs: MigrationJob[] = [];
  for (let repetition = 1; repetition <= repetitions; repetition++) {
    if (ordering === "cell-major") {
      for (const cell of cells) {
        for (const task of orderedTasks) {
          jobs.push({ matrixId, datasetId, corpusSha256, task: task.manifest, cell, repetition });
        }
      }
    } else {
      orderedTasks.forEach((task, taskIndex) => {
        const offset = taskIndex % cells.length;
        const rotated = [...cells.slice(offset), ...cells.slice(0, offset)];
        for (const cell of rotated) {
          jobs.push({ matrixId, datasetId, corpusSha256, task: task.manifest, cell, repetition });
        }
      });
    }
  }
  return jobs;
}

/** Deterministische Größenschätzung ohne Netz/LLM: UTF-8-Bytes von System- und Initialprompt; der
 *  Initialprompt enthält die vollständige Closure des Tasks. */
export function jobSizeEstimate(job: MigrationJob): number {
  return (
    Buffer.byteLength(job.task.prompt.system, "utf8") +
    Buffer.byteLength(job.task.prompt.initial, "utf8")
  );
}

/**
 * Startreihenfolge des Pools. `largest-first` sortiert innerhalb jeder Wiederholung stabil absteigend
 * nach `jobSizeEstimate` (Gleichstand: bisherige Reihenfolge); die Wiederholungen bleiben in Folge
 * r1, r2, …. Laufidentität ist Task+Wiederholung (`jobRunPath`), nicht der Index — Resume und
 * finalize-partial bleiben davon unberührt.
 */
export function scheduleJobs(
  jobs: readonly MigrationJob[],
  scheduling: MigrationScheduling | undefined,
): MigrationJob[] {
  if (scheduling !== "largest-first") return [...jobs];
  const sizes = new Map<MigrationJob, number>();
  for (const job of jobs) sizes.set(job, jobSizeEstimate(job));
  return jobs
    .map((job, index) => ({ job, index }))
    .sort(
      (left, right) =>
        left.job.repetition - right.job.repetition ||
        sizes.get(right.job)! - sizes.get(left.job)! ||
        left.index - right.index,
    )
    .map(({ job }) => job);
}

export const DEFAULT_RESOURCE_HEARTBEAT_MS = 60_000;
/** Ab diesem Anteil des PID-Kontingents pausiert der Pool von sich aus, statt auf den ersten
 *  abgestürzten Job zu warten. */
const PID_BUDGET_WARN_SHARE = 0.9;

interface ResourceHeartbeat {
  stop(): void;
  peaks(): { pids: number; zombies: number; pidsMax: number | null };
}

/** `0` schaltet den Heartbeat ab; unbrauchbare Angaben fallen auf den Standardtakt zurück. */
export function resourceHeartbeatIntervalMs(environment: NodeJS.ProcessEnv): number {
  const raw = environment.HARNESS_RESOURCE_HEARTBEAT_MS?.trim();
  const configured = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_RESOURCE_HEARTBEAT_MS;
}

/**
 * Schreibt in festem Takt eine `[res]`-Zeile und bremst den Pool, bevor das PID-Kontingent reißt.
 * `unref()`, damit der Takt den Prozess nie am Ende offenhält.
 */
function startResourceHeartbeat(options: RunMigrationPlanOptions): ResourceHeartbeat {
  const intervalMs = resourceHeartbeatIntervalMs(options.environment ?? process.env);
  let pidsPeak = 0;
  let zombiesPeak = 0;
  let pidsMax: number | null = null;
  const peaks = (): { pids: number; zombies: number; pidsMax: number | null } => ({
    pids: pidsPeak,
    zombies: zombiesPeak,
    pidsMax,
  });
  if (intervalMs === 0) return { stop: () => {}, peaks };
  const timer = setInterval(() => {
    const snapshot = readResourceSnapshot(options.workRoot);
    pidsPeak = Math.max(pidsPeak, snapshot.pids.current ?? 0);
    zombiesPeak = Math.max(zombiesPeak, snapshot.zombies ?? 0);
    if (snapshot.pids.max !== null) pidsMax = snapshot.pids.max;
    console.error(formatResourceLine(snapshot));
    const share = pidBudgetShare(snapshot.pids);
    if (share === null || share < PID_BUDGET_WARN_SHARE) return;
    if (FORK_PRESSURE_GATE.isPaused()) return;
    const pauseMs = FORK_PRESSURE_GATE.trip();
    console.error(
      `[res] WARN PID-Budget knapp: ${snapshot.pids.current}/${snapshot.pids.max} · Pool pausiert ${Math.round(
        pauseMs / 1_000,
      )} s`,
    );
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), peaks };
}

/** Alle Jobs des Plans in Ausführungsreihenfolge — ohne Fortsetzungsauswahl. */
export function plannedMigrationJobs(bundleRoot: string, planPath: string) {
  const loaded = loadMigrationPlan(bundleRoot, planPath);
  const provenance = loaded.plan.provenance as Record<string, unknown>;
  const datasetId = typeof provenance.datasetId === "string" ? provenance.datasetId : null;
  const corpusSha256 = typeof provenance.corpusSha256 === "string" ? provenance.corpusSha256 : null;
  const jobs = orderJobs(
    loaded.tasks,
    loaded.plan.cells,
    loaded.plan.execution.repetitions,
    loaded.plan.execution.ordering,
    loaded.plan.execution.seed,
    loaded.plan.matrixId,
    datasetId,
    corpusSha256,
  );
  return { loaded, datasetId, corpusSha256, jobs };
}

export async function runMigrationPlan(options: RunMigrationPlanOptions): Promise<number> {
  const {
    loaded,
    datasetId,
    corpusSha256,
    jobs: planned,
  } = plannedMigrationJobs(options.bundleRoot, options.planPath);
  // Die Auswahl entfernt Jobs vor dem Start; die Reihenfolge der übrigen bleibt unverändert.
  const selected = options.resume
    ? planned.filter((job) =>
        options.resume!.keys.has(resumeRunKey(job.task.taskId, job.repetition)),
      )
    : planned;
  const scheduling = loaded.plan.execution.scheduling;
  const jobs = scheduleJobs(selected, scheduling);
  if (options.replay) {
    const blocked = jobs.flatMap((job) => {
      const key = resumeRunKey(job.task.taskId, job.repetition);
      const run = options.replay!.runs.get(key);
      const issues = run
        ? replayConfigurationIssues(
            run,
            {
              solverMode: job.task.response.solverMode,
              repairContext: job.task.response.repairContext,
              preAnalysis: job.task.response.preAnalysis,
              staged: job.task.staging !== undefined,
              budgetN: job.cell.configuration.budgetN,
              budgetM: job.cell.configuration.budgetM,
            },
            { rescore: options.replay!.rescore },
          )
        : ["no recorded run in the replay bundle"];
      return issues.length ? [`${key}: ${issues.join("; ")}`] : [];
    });
    if (blocked.length) {
      throw new Error(
        `execution.replay cannot continue ${blocked.length} of ${jobs.length} run(s):\n${blocked.join("\n")}`,
      );
    }
    console.error(
      `[run] Replay: ${jobs.length} run(s) ${options.replay.rescore ? "replay recorded runs without model calls" : "continue recorded runs"} · bundle ${options.replay.bundleSha256.slice(0, 12)}`,
    );
  }
  if (scheduling === "largest-first") {
    console.error(`[run] Startreihenfolge: largest-first (je Wiederholung nach Promptgröße)`);
  }
  if (options.resume) {
    console.error(
      `[run] Fortsetzung: ${jobs.length} von ${planned.length} Läufen ausgewählt · ` +
        `Quelle ${options.resume.sourceExperimentId} · ` +
        `Manifest ${options.resume.sourceResultManifestSha256.slice(0, 12)}`,
    );
  }
  const planSummary = (
    mode: "dry-run" | "run",
    extra: Record<string, unknown>,
  ): Record<string, unknown> => ({
    schemaVersion: "migration-plan-summary-v1",
    matrixId: loaded.plan.matrixId,
    datasetId,
    corpusSha256,
    mode,
    taskCount: loaded.tasks.length,
    cellCount: loaded.plan.cells.length,
    jobCount: jobs.length,
    ...(options.resume
      ? {
          resume: {
            plannedJobCount: planned.length,
            sourceExperimentId: options.resume.sourceExperimentId,
            sourceResultManifestSha256: options.resume.sourceResultManifestSha256,
          },
        }
      : {}),
    ...extra,
  });
  if (options.mode === "dry-run") {
    const plans = jobs.map((job) => {
      const directory = jobDirectory(options.outputRoot, job);
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, "prompt.txt"),
        `=== SYSTEM ===\n${job.task.prompt.system}\n\n=== USER ===\n${renderInitialPrompt(job, null)}\n`,
      );
      return {
        taskId: job.task.taskId,
        cellId: job.cell.id,
        experimentId: job.cell.experimentId,
        datasetId: job.datasetId,
        repetition: job.repetition,
        workspaceLayerPath: job.task.workspace.layerPath,
        dependencyKey: job.task.workspace.dependencyKey,
      };
    });
    writeJsonAtomic(
      path.join(options.outputRoot, "migration-plan-summary.json"),
      planSummary("dry-run", { execution: loaded.plan.execution, jobs: plans }),
    );
    return 0;
  }

  const configuredConcurrency = loaded.plan.execution.concurrency;
  const concurrency = options.concurrencyOverride ?? configuredConcurrency;
  if (options.concurrencyOverride !== undefined) {
    console.error(
      `[run] concurrency zur Laufzeit überschrieben: ${configuredConcurrency} → ${concurrency}`,
    );
  }
  const stopOnFailure = loaded.plan.execution.stopOnFailure ?? true;
  const treatment = loaded.plan.cells
    .map((cell) => `${cell.configuration.provider}/${cell.configuration.model}`)
    .join(", ");
  console.error(
    `[run] Messlauf aktiv · ${jobs.length} Jobs · concurrency=${concurrency} · ${treatment} · stopOnFailure=${stopOnFailure}`,
  );
  console.error(`[run] post-pass build slots: ${POST_PASS_CONCURRENCY}`);
  let completed = 0;
  let halted = false;
  const heartbeat = startResourceHeartbeat(options);
  const pool = await (async () => {
    try {
      return await runWorkerPool({
        jobs,
        concurrency,
        stopOnFailure,
        execute: async (job, index, _signal, workerIndex) => {
          const started = Date.now();
          const label =
            typeof job.task.provenance.repo === "string"
              ? job.task.provenance.repo
              : job.task.taskId;
          console.error(
            `[run] START Job ${index + 1}/${jobs.length} · Worker ${workerIndex + 1}/${concurrency} · ${label} · ${job.task.stage}`,
          );
          const result = await executeJob(options, job, index);
          completed += 1;
          console.error(
            `[run] ${result.exitCode === 0 ? "DONE" : "INFRA-FAIL"} ${completed}/${jobs.length} · Job ${index + 1} · ${label} · ${((Date.now() - started) / 1_000).toFixed(1)}s`,
          );
          return result;
        },
        failed: (result) => result.exitCode !== 0,
        halt: () => {
          if (!vllmStartupFailures.anyTripped()) return false;
          if (!halted) {
            halted = true;
            console.error(
              "[run] vLLM-Modellstart wiederholt fehlgeschlagen — keine weiteren Jobs werden gestartet",
            );
          }
          return true;
        },
      });
    } finally {
      heartbeat.stop();
    }
  })();
  writeJsonAtomic(
    path.join(options.outputRoot, "migration-plan-summary.json"),
    planSummary("run", {
      ...(options.concurrencyOverride !== undefined
        ? { concurrency: { configured: configuredConcurrency, effective: concurrency } }
        : {}),
      completed: pool.results.length,
      failed: pool.results.filter((entry) => entry.failed).length,
      notStarted: pool.notStarted,
      stoppedEarly: pool.stoppedEarly,
    }),
  );
  // Ein vollständig durchgelaufener Plan ist ein gültiges Messergebnis, auch wenn einzelne Jobs
  // an der Infrastruktur gescheitert sind (nur bei stopOnFailure=false möglich) — die Runs tragen
  // das als `not-evaluable`. Exit 1 bleibt dem abgebrochenen bzw. unvollständigen Lauf vorbehalten.
  const exitCode = pool.notStarted > 0 || pool.stoppedEarly ? 1 : 0;
  const peaks = heartbeat.peaks();
  console.error(
    `[run] Messlauf beendet · completed=${pool.results.length}/${jobs.length} · infraFailed=${pool.results.filter((entry) => entry.failed).length} · notEvaluable=${countNotEvaluableRuns(options.outputRoot)} · notStarted=${pool.notStarted} · pidsPeak=${peaks.pids}/${peaks.pidsMax ?? "?"} · zombiesPeak=${peaks.zombies} · exit=${exitCode}`,
  );
  return exitCode;
}
