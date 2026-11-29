import * as fs from "node:fs";
import * as path from "node:path";
import {
  MIGRATION_TASK_SCHEMA,
  dependencyDiff,
  hashFile,
  researchDataRoot,
  resolveInside,
  resolveResearchDataPath,
  sha256,
  stableJsonSha256,
  writeJsonAtomic,
  type MigrationTaskManifest,
} from "../../experiment-core/src/index.js";
import { type DatasetBundleManifest } from "../../experiment-core/src/dataset-bundle.js";
import { CONVERSATION_PROMPT_FIELDS } from "../../experiment-core/src/migration-task.js";
import { relativePath } from "../../experiment-core/src/schema.js";
import { loadBundle, migrateTargets } from "../../harness/shared/bundle.js";
import {
  frameworkMigrationPromptDefinition,
  frameworkMigrationStages,
  type FrameworkMigrationPromptTemplate,
} from "../../harness/shared/migrate.js";
import {
  DEFAULT_MIGRATION_STRATEGY,
  DEFAULT_STAGED_MAX_STAGES,
  DEFAULT_DEGENERATION_REROLL,
  DEFAULT_EDIT_MATCHING,
  DEFAULT_IMPORT_EXTENSION_REWRITE,
  DEFAULT_STATIC_ERROR_SCOPE,
  DEFAULT_TESTFILE_STALL_TERMINATION,
  DEFAULT_MODULE_CLOSURE_FEEDBACK,
  DEFAULT_POST_PASS_WORKSPACE,
  DEFAULT_CLOSURE_IMPORT_CONTEXT,
  DEFAULT_SNAPSHOT_FEEDBACK,
  DEFAULT_FAILURE_STACK_FRAMES,
  DEFAULT_NO_EDIT_FEEDBACK,
  DEFAULT_COLLECTION_ERROR_LOCATION,
  DEFAULT_STAGNATION_TERMINATION,
  DEFAULT_EDIT_ERROR_FEEDBACK,
  DEFAULT_INSTALLED_PACKAGES,
  DEFAULT_ENVIRONMENT_STUBS,
  INSTALLED_PACKAGES_REQUIREMENT,
  type EditErrorFeedback,
  DEFAULT_RESOLUTION_FEEDBACK,
  DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK,
  DEFAULT_TYPECHECK_SCOPE,
  DEFAULT_WORKSPACE_FIDELITY,
  DEFAULT_HELPER_FILES,
  DEFAULT_JSX_EXTENSION_RENAME,
  DEFAULT_PRE_ANALYSIS,
  DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY,
  type MigrationStrategy,
  type MigrationStrategyConfig,
  type VersionTypecheck,
  type VersionBuild,
  DEFAULT_VERSION_BUILD,
  type DegenerationReroll,
  type EditMatching,
  type ImportExtensionRewrite,
  type StaticErrorScope,
  type TestfileStallTermination,
  type ModuleClosureFeedback,
  type PostPassWorkspace,
  type ClosureImportContext,
  type SnapshotFeedback,
  type HelperFiles,
  type JsxExtensionRename,
  type PreAnalysis,
  type PreAnalysisTestVisibility,
  DEFAULT_REPAIR_RESPONSE_FORMAT,
  DEFAULT_SOLVER_MODE,
  DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS,
  DEFAULT_AGENT_CHECK_BUDGET,
  DEFAULT_AGENT_MAX_TURNS,
  type AgentCheckBudget,
  type AgentFinishGuard,
  type AgentFinishTool,
  type StagedRepairContext,
  type AgentTestBudget,
  type AgentMissingOutputHint,
  type RepairResponseFormat,
  type SolverMode,
  DEFAULT_REPAIR_CONTEXT,
  DEFAULT_FAILURE_CONTEXT_FILES,
  type RepairContext,
  type FailureContextFiles,
  assertPreAnalysisTestVisibility,
  assertStagedTestVisibility,
  ADVISOR_PROMPT_FIELDS,
} from "../../experiment-core/src/migration-strategy.js";
import { PackageLockStore } from "./package-lock-generation.js";
import { testsOnlyStub } from "./tests-only-stub.js";
import {
  DEFAULT_TEST_VISIBILITY,
  type TestVisibility,
} from "../../experiment-core/src/test-visibility.js";
import {
  neutralStub,
  applyNoCheckFiles,
  applySourceReplacements,
  repairAgnosticTree,
  writeAmbientDts,
  writeProjectConfig,
} from "../../harness/shared/scaffold.js";
import { ensureJestDomSetup } from "../../harness/shared/deps.js";
import { Logger } from "../../experiment-core/src/io.js";
import {
  buildVersionMigrationPrompts,
  parseVersionSymbolIdentity,
  type VersionMigrationPromptTemplate,
} from "../../version-harness/src/migration-prompt.js";
import { resolveExperimentPackageRoot } from "../../version-harness/src/experiment-worktrees.js";
import { resolvePackageManagerRoot } from "../../version-harness/src/validation-environment.js";
import { directoryTreeReader, typecheckPlan } from "../../version-harness/src/typecheck-plan.js";

/** Runner-generische Harness-Faktoren: beide Compiler reichen sie durch. Ein neuer Faktor wird
 *  hier eingetragen und landet dadurch in beiden Strängen, statt still zu verschwinden. */
export type SharedResponseFactorKey =
  | "editMatching"
  | "degenerationReroll"
  | "staticErrorScope"
  | "testfileStallTermination"
  | "moduleClosureFeedback"
  | "postPassWorkspace"
  | "closureImportContext"
  | "snapshotFeedback"
  | "resolutionFeedback"
  | "dependencyInterfaceFeedback"
  | "typecheckScope"
  | "workspaceFidelity"
  | "failureStackFrames"
  | "stagnationTermination"
  | "installedPackages"
  | "testRunTimeoutMs"
  | "testRunStallMs"
  | "environmentStubs"
  | "noEditFeedback"
  | "collectionErrorLocation";

export type SharedResponseFactors = Partial<Pick<MigrationStrategyConfig, SharedResponseFactorKey>>;

/** Der Mapped Type erzwingt einen Default je Faktor; die Reihenfolge der Schlüssel ist die
 *  Einfügereihenfolge im `response` und damit Teil der Bündel-Identität. */
const SHARED_RESPONSE_DEFAULTS: {
  readonly [K in SharedResponseFactorKey]: MigrationStrategyConfig[K];
} = {
  editMatching: DEFAULT_EDIT_MATCHING,
  degenerationReroll: DEFAULT_DEGENERATION_REROLL,
  staticErrorScope: DEFAULT_STATIC_ERROR_SCOPE,
  testfileStallTermination: DEFAULT_TESTFILE_STALL_TERMINATION,
  moduleClosureFeedback: DEFAULT_MODULE_CLOSURE_FEEDBACK,
  postPassWorkspace: DEFAULT_POST_PASS_WORKSPACE,
  closureImportContext: DEFAULT_CLOSURE_IMPORT_CONTEXT,
  snapshotFeedback: DEFAULT_SNAPSHOT_FEEDBACK,
  resolutionFeedback: DEFAULT_RESOLUTION_FEEDBACK,
  dependencyInterfaceFeedback: DEFAULT_DEPENDENCY_INTERFACE_FEEDBACK,
  typecheckScope: DEFAULT_TYPECHECK_SCOPE,
  workspaceFidelity: DEFAULT_WORKSPACE_FIDELITY,
  failureStackFrames: DEFAULT_FAILURE_STACK_FRAMES,
  stagnationTermination: DEFAULT_STAGNATION_TERMINATION,
  installedPackages: DEFAULT_INSTALLED_PACKAGES,
  testRunTimeoutMs: undefined,
  testRunStallMs: undefined,
  environmentStubs: DEFAULT_ENVIRONMENT_STUBS,
  noEditFeedback: DEFAULT_NO_EDIT_FEEDBACK,
  collectionErrorLocation: DEFAULT_COLLECTION_ERROR_LOCATION,
};

/** `installedPackages=prompt` without the placeholder in the initial prompt would silently have no
 *  effect; both compilers check the rendered prompt. */
function assertInstalledPackagesPlaceholder(
  taskId: string,
  factors: Readonly<SharedResponseFactors>,
  initialPrompt: string,
): void {
  const requirement =
    INSTALLED_PACKAGES_REQUIREMENT[factors.installedPackages ?? DEFAULT_INSTALLED_PACKAGES];
  if (requirement && !initialPrompt.includes(`{{${requirement.placeholder}}}`)) {
    throw new Error(
      `${taskId}: installedPackages=prompt requires the placeholder {{${requirement.placeholder}}} in the initial prompt`,
    );
  }
}

/** The stub disclosure is rendered inside the installed-packages block. */
function assertEnvironmentStubsNeedPackages(
  taskId: string,
  factors: Readonly<SharedResponseFactors>,
): void {
  if (
    (factors.environmentStubs ?? DEFAULT_ENVIRONMENT_STUBS) === "prompt" &&
    (factors.installedPackages ?? DEFAULT_INSTALLED_PACKAGES) !== "prompt"
  ) {
    throw new Error(`${taskId}: environmentStubs=prompt requires installedPackages=prompt`);
  }
}

export const SHARED_RESPONSE_FACTOR_KEYS = Object.keys(
  SHARED_RESPONSE_DEFAULTS,
) as readonly SharedResponseFactorKey[];

/** Additiv: im Default fehlen die Felder, damit bestehende task.json byteidentisch bleiben. */
export function sharedResponseFields(
  factors: Readonly<SharedResponseFactors>,
): Partial<MigrationTaskManifest["response"]> {
  const fields: Record<string, string | number> = {};
  for (const key of SHARED_RESPONSE_FACTOR_KEYS) {
    const value = factors[key] ?? SHARED_RESPONSE_DEFAULTS[key];
    if (value !== undefined && value !== SHARED_RESPONSE_DEFAULTS[key]) fields[key] = value;
  }
  return fields as Partial<MigrationTaskManifest["response"]>;
}

/** Einzige Stelle, an der die geteilten Faktoren aus der aufgelösten Strategie abgegriffen werden. */
export function sharedResponseFactors(
  strategy: Readonly<MigrationStrategyConfig>,
): SharedResponseFactors {
  return Object.fromEntries(
    SHARED_RESPONSE_FACTOR_KEYS.map((key) => [key, strategy[key]]),
  ) as SharedResponseFactors;
}

interface VersionCorpusTask {
  framework: "vue" | "react";
  repo: string;
  symbolId: string;
  stufe: "S1" | "S2" | "S3" | "S4";
  packageRoot?: string;
  before: { sha: string; version: string };
  after: { sha: string; version: string };
  beforeFiles: string[];
  afterFiles: string[];
  filePairs: Array<{ before: string | null; after: string }>;
  testFiles: string[];
  /** Read-only files of the after tree shown in the initial prompt; never editable. */
  contextFiles?: string[];
  exportsExpected?: string[];
  featureSha256?: string;
  features?: Record<string, unknown>;
  eligibility: {
    status: "eligible";
    artifactPath: string;
    artifactSha256: string;
    inputFingerprintSha256: string;
    qualifiedAt: string;
  };
}

export interface CompiledTask {
  taskPath: string;
  taskId: string;
  workspaceLayerPath: string;
  dependency: {
    key: string;
    mode: "install" | "snapshot" | "locked-install";
    sourceRoot: string;
    runtimeVersions: string[];
    cacheIdentitySha256?: string;
    workspaceLayerPath?: string;
    packageManager?: "pnpm" | "yarn" | "npm-ci";
    packageManagerRoot?: string;
    lockfilePath?: string;
    lockfileSha256?: string;
    runtimeVersion?: string;
    label?: string;
    /** Zur Plan-Zeit aufgelöstes Lockfile eines Seals, der selbst keines mitbringt. */
    generatedLockfilePath?: string;
    generatedLockfileSha256?: string;
  };
}

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const SKIPPED_FILES = new Set([".vh-report.json"]);

function portablePath(value: string): string {
  return value.split(path.sep).join("/");
}

export function safeId(value: string, limit = 220): string {
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!normalized) throw new Error(`Keine sichere ID aus "${value}" ableitbar`);
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 13)}_${sha256(value).slice(0, 12)}`;
}

function ensureEmptyDirectory(target: string): void {
  if (fs.existsSync(target)) {
    if (fs.readdirSync(target).length) throw new Error(`Zielverzeichnis ist nicht leer: ${target}`);
  } else {
    fs.mkdirSync(target, { recursive: true });
  }
}

function copyPortableTree(source: string, target: string): void {
  const root = path.resolve(source);
  const visit = (from: string, to: string): void => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      if (entry.isFile() && SKIPPED_FILES.has(entry.name)) continue;
      const sourcePath = path.join(from, entry.name);
      const targetPath = path.join(to, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = fs.realpathSync(sourcePath);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          throw new Error(`Symlink verlässt den Workspace: ${sourcePath} -> ${resolved}`);
        }
        if (!fs.statSync(resolved).isFile()) {
          throw new Error(`Nur interne Datei-Symlinks sind zulässig: ${sourcePath}`);
        }
        fs.copyFileSync(resolved, targetPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(targetPath, 0o644);
        continue;
      }
      if (entry.isDirectory()) visit(sourcePath, targetPath);
      else if (entry.isFile()) {
        // Quelle kann aus dem read-only Datensatz-Image stammen (COPY --chmod=555); der
        // Arbeitsbaum muss schreibbar sein (writeProjectConfig/writeAmbientDts).
        fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(targetPath, 0o644);
      } else throw new Error(`Unzulässiger Dateityp: ${sourcePath}`);
    }
  };
  if (!fs.statSync(root).isDirectory()) throw new Error(`Quellverzeichnis fehlt: ${root}`);
  ensureEmptyDirectory(target);
  visit(root, target);
}

function copyFile(source: string, target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
}

export function installedRuntimeEvidence(sourceRoot: string): {
  runtimeVersions: string[];
  cacheIdentitySha256: string;
} {
  const versions = new Set<string>();
  const markers: Array<{ path: string; sha256: string }> = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git" && entry.name !== "node_modules") visit(absolute);
        continue;
      }
      if (!entry.isFile() || entry.name !== ".vh-installed") continue;
      try {
        const marker = JSON.parse(fs.readFileSync(absolute, "utf8"));
        const version = String(marker.node ?? "").match(/^node@(\d+)/)?.[1];
        if (version) {
          versions.add(version);
          markers.push({
            path: portablePath(path.relative(sourceRoot, absolute)),
            sha256: hashFile(absolute),
          });
        }
      } catch {
        throw new Error(`Ungültiger Runtime-Marker: ${absolute}`);
      }
    }
  };
  visit(sourceRoot);
  const runtimeVersions = [...versions].sort((left, right) => Number(left) - Number(right));
  return {
    runtimeVersions,
    cacheIdentitySha256: stableJsonSha256({
      schemaVersion: "migration-dependency-source-v1",
      markers: markers.sort((left, right) => left.path.localeCompare(right.path)),
      runtimeVersions,
    }),
  };
}

export function lockedInstallContract(options: {
  afterDir: string;
  packageRoot: string;
  workspaceLayerPath: string;
  repo: string;
}): Pick<
  CompiledTask["dependency"],
  | "mode"
  | "workspaceLayerPath"
  | "packageManager"
  | "packageManagerRoot"
  | "lockfilePath"
  | "lockfileSha256"
  | "runtimeVersion"
  | "label"
> {
  const managerRoot = resolvePackageManagerRoot(
    options.afterDir,
    path.resolve(options.afterDir, options.packageRoot),
  );
  const candidates = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["npm-shrinkwrap.json", "npm-ci"],
    ["package-lock.json", "npm-ci"],
  ] as const;
  const selected = candidates.find(([name]) => fs.existsSync(path.join(managerRoot, name)));
  if (!selected) {
    throw new Error(`Lockfile für reproduzierbare Experiment-Installation fehlt: ${managerRoot}`);
  }
  const lockfile = path.join(managerRoot, selected[0]);
  let runtimeVersion: string | undefined;
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(managerRoot, ".vh-installed"), "utf8"));
    runtimeVersion = String(marker.node ?? "").match(/^node@(\d+)/)?.[1];
  } catch {
    // Der nachfolgende harte Check meldet den fehlenden Runtime-Vertrag.
  }
  if (!runtimeVersion) {
    throw new Error(`Node-Runtime-Marker für reproduzierbare Installation fehlt: ${managerRoot}`);
  }
  return {
    mode: "locked-install",
    workspaceLayerPath: options.workspaceLayerPath,
    packageManager: selected[1],
    packageManagerRoot: portablePath(path.relative(options.afterDir, managerRoot) || "."),
    lockfilePath: portablePath(path.relative(options.afterDir, lockfile)),
    lockfileSha256: hashFile(lockfile),
    runtimeVersion,
    label: options.repo,
  };
}

function relativeToBundle(bundleRoot: string, absolute: string): string {
  const relative = portablePath(path.relative(bundleRoot, absolute));
  if (!relative || relative.startsWith("../") || path.isAbsolute(relative)) {
    throw new Error(`Pfad liegt außerhalb des Bundle-Roots: ${absolute}`);
  }
  return relative;
}

/**
 * Bringt eine Kopie des versiegelten `target_scaffold` in den Stand, in dem Messung und
 * Nachprüfung laufen: Neutral-Stubs, Testumgebung, Konfiguration und die Reparaturen des Seals.
 */
export function prepareFrameworkWorkspaceTree(
  context: ReturnType<typeof loadBundle>,
  tree: string,
) {
  // Der Seal kann mit einer anderen Endungspolicy versiegelt worden sein als der Task kompiliert
  // wird: dann läge der Stub unter der alten Endung und verdeckte über `resolve.extensions` die
  // Antwort des Modells. Der Stub bleibt inhaltlich gültig, .tsx ist ein Superset von .ts.
  for (const file of context.coupledFiles) {
    const target = context.srcToTarget(file.rel);
    if (target === file.rel) continue;
    const veraltet = path.join(tree, file.rel);
    if (!fs.existsSync(veraltet)) continue;
    const aktuell = path.join(tree, target);
    if (fs.existsSync(aktuell)) fs.rmSync(veraltet);
    else fs.renameSync(veraltet, aktuell);
  }
  for (const file of context.coupledFiles) {
    const targetRel = context.srcToTarget(file.rel);
    const target = path.join(tree, targetRel);
    if (!fs.existsSync(target)) continue;
    const current = fs.readFileSync(target, "utf8");
    if (current !== file.content && current !== context.rewriteImports(file.content, targetRel)) {
      continue;
    }
    fs.writeFileSync(target, neutralStub(context, file.rel, file.content));
  }
  const workspaceContext = { ...context, scaffold: tree };
  // Eingefrorene Seals können portierte jest-dom-Matcher ohne Registrierung tragen; das Lockfile
  // bleibt fest, registriert wird nur, wenn jest-dom bereits im Scaffold steht.
  ensureJestDomSetup(workspaceContext, new Logger(), { allowDependencyChange: false });
  writeProjectConfig(workspaceContext);
  writeAmbientDts(workspaceContext);
  return {
    ...repairAgnosticTree(workspaceContext),
    replacedFiles: applySourceReplacements(workspaceContext),
    noCheckFiles: applyNoCheckFiles(workspaceContext),
  };
}

/** Import specifiers the scaffold resolves to stubs at test time, as the seal names them. */
function stubbedPackages(context: ReturnType<typeof loadBundle>): string[] {
  const repair = (context.meta as { scaffoldRepair?: Record<string, unknown> } | undefined)
    ?.scaffoldRepair;
  const listed = [repair?.runtimeStubs, repair?.packageStubs].flatMap((entries) =>
    Array.isArray(entries) ? entries.filter((entry) => typeof entry === "string") : [],
  );
  return [...new Set(listed)].sort();
}

function frameworkWorkspace(
  bundleRoot: string,
  taskId: string,
  sealedDir: string,
  context: ReturnType<typeof loadBundle>,
): { layerPath: string; shimmedModules: string[] } {
  const layerRoot = path.join(bundleRoot, "workspaces", taskId);
  const tree = path.join(layerRoot, "tree");
  if (fs.existsSync(path.join(layerRoot, "workspace.json"))) {
    throw new Error(`Workspace-Layer existiert bereits: ${layerRoot}`);
  }
  copyPortableTree(path.join(sealedDir, "target_scaffold"), tree);
  const repair = prepareFrameworkWorkspaceTree(context, tree);
  const repairs = Object.fromEntries(
    Object.entries(repair).filter(([, entries]) => entries.length > 0),
  );
  writeJsonAtomic(path.join(layerRoot, "workspace.json"), {
    schemaVersion: "migration-workspace-layer-v1",
    layerId: taskId,
    source: "framework-seal",
    ...(Object.keys(repairs).length ? { repairs } : {}),
  });
  return { layerPath: relativeToBundle(bundleRoot, tree), shimmedModules: repair.shimmedModules };
}

export function frameworkDependencyKey(targetFw: string, lockfileSha256: string): string {
  return `framework-${targetFw}-${lockfileSha256.slice(0, 16)}`;
}

let defaultPackageLockStore: PackageLockStore | null = null;

function sharedPackageLockStore(): PackageLockStore {
  return (defaultPackageLockStore ??= new PackageLockStore());
}

/** Die Voranalyse-Felder des Promptprofils; sie tragen dieselben Framework-Mustaches wie `system`. */
export interface PreAnalysisPromptTemplate {
  preAnalysisSystem?: string;
  preAnalysisInstruction?: string;
  preAnalysisPlacebo?: string;
}

const PRE_ANALYSIS_PROMPT_FIELDS = [
  "preAnalysisSystem",
  "preAnalysisInstruction",
  "preAnalysisPlacebo",
] as const;

/** Genau EIN Durchlauf über die Vorlage — Begründung wie bei den übrigen Framework-Templates. */
function renderFrameworkMustaches(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(
    /\{\{(SOURCE_FRAMEWORK|TARGET_FRAMEWORK)\}\}/g,
    (_match, name: string) => values[name],
  );
}

function aliasTargetInsidePackage(target: string): boolean {
  if (target === "") return false;
  const normalized = path.posix.normalize(target.replaceAll("\\", "/"));
  return !path.posix.isAbsolute(normalized) && normalized !== ".." && !normalized.startsWith("../");
}

export function compileFrameworkTask(
  options: SharedResponseFactors & {
    sealedDir: string;
    bundleRoot: string;
    promptTemplate?: FrameworkMigrationPromptTemplate & PreAnalysisPromptTemplate;
    preAnalysis?: PreAnalysis;
    preAnalysisTestVisibility?: PreAnalysisTestVisibility;
    packageLocks?: PackageLockStore;
    migrationStrategy?: MigrationStrategy;
    stagedMaxStages?: number;
    stagedRepairContext?: StagedRepairContext;
    /** Opening message template of a stage conversation (`stagedInitial` of the profile). */
    stagedInitialTemplate?: string;
    importExtensionRewrite?: ImportExtensionRewrite;
    jsxExtensionRename?: JsxExtensionRename;
    helperFiles?: HelperFiles;
    repairResponseFormat?: RepairResponseFormat;
    testVisibility?: TestVisibility;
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
    editErrorFeedback?: EditErrorFeedback;
    advisorModel?: string;
    advisorTrigger?: number;
  },
): CompiledTask {
  const sealedDir = path.resolve(options.sealedDir);
  const bundleRoot = path.resolve(options.bundleRoot);
  const freezePath = path.join(sealedDir, "freeze.json");
  if (!fs.existsSync(freezePath)) throw new Error(`freeze.json fehlt: ${sealedDir}`);
  const freeze = JSON.parse(fs.readFileSync(freezePath, "utf8"));
  const taskId = safeId(freeze.sealId ?? path.basename(sealedDir));
  const stagedStrategy = (options.migrationStrategy ?? DEFAULT_MIGRATION_STRATEGY) === "staged";
  const context = loadBundle(sealedDir);
  const targets = migrateTargets(context);
  const repairResponseFormat = options.repairResponseFormat ?? DEFAULT_REPAIR_RESPONSE_FORMAT;
  const repairEdits = repairResponseFormat === "search-replace";
  if (repairEdits !== (options.promptTemplate?.retrySystem !== undefined)) {
    throw new Error(
      repairEdits
        ? `${taskId}: repairResponseFormat=search-replace benötigt eine Promptvorlage mit retrySystem`
        : `${taskId}: Promptvorlage mit retrySystem benötigt repairResponseFormat=search-replace`,
    );
  }
  const testsOnly = (options.testVisibility ?? DEFAULT_TEST_VISIBILITY) === "tests-only";
  assertStagedTestVisibility(
    options.migrationStrategy ?? DEFAULT_MIGRATION_STRATEGY,
    options.testVisibility ?? DEFAULT_TEST_VISIBILITY,
  );
  assertPreAnalysisTestVisibility(
    options.preAnalysis ?? DEFAULT_PRE_ANALYSIS,
    options.testVisibility ?? DEFAULT_TEST_VISIBILITY,
  );
  // Im Arm `tests-only` trägt der Quellblock der Entry-Datei in allen Vorlagen nur den Stub. Der
  // Arbeitsbaum braucht keinen Eingriff: er enthält die Quelle nie, nur den Neutral-Stub des Ziels.
  const toolLoop = (options.solverMode ?? DEFAULT_SOLVER_MODE) === "tool-loop";
  if (toolLoop && (stagedStrategy || repairEdits || testsOnly)) {
    throw new Error(
      `${taskId}: solverMode=tool-loop ist nur im Einzeldurchgang ohne Edit-Reparatur und ohne tests-only zulässig`,
    );
  }
  const repairContext = options.repairContext ?? DEFAULT_REPAIR_CONTEXT;
  const failureContextFiles = options.failureContextFiles ?? DEFAULT_FAILURE_CONTEXT_FILES;
  const conversation = repairContext === "conversation";
  if (conversation !== (options.promptTemplate?.retryConversationStatic !== undefined)) {
    throw new Error(
      conversation
        ? `${taskId}: repairContext=conversation benötigt eine Promptvorlage mit Gesprächsfeldern`
        : `${taskId}: Promptvorlage mit Gesprächsfeldern benötigt repairContext=conversation`,
    );
  }
  if (conversation && (!repairEdits || toolLoop)) {
    throw new Error(
      `${taskId}: repairContext=conversation ist nur im rundenbasierten Modus mit Edit-Reparatur zulässig`,
    );
  }
  if (stagedStrategy && !conversation) {
    throw new Error(
      `${taskId}: migrationStrategy=staged requires repairContext=conversation with repairResponseFormat=search-replace`,
    );
  }
  if (stagedStrategy && (options.preAnalysis ?? DEFAULT_PRE_ANALYSIS) !== DEFAULT_PRE_ANALYSIS) {
    throw new Error(`${taskId}: migrationStrategy=staged is not available with preAnalysis`);
  }
  if (!stagedStrategy && options.stagedRepairContext !== undefined) {
    throw new Error(`${taskId}: stagedRepairContext requires migrationStrategy=staged`);
  }
  if (stagedStrategy && options.stagedInitialTemplate === undefined) {
    throw new Error(`${taskId}: migrationStrategy=staged requires the prompt field stagedInitial`);
  }
  if (failureContextFiles === "on" && !conversation) {
    throw new Error(`${taskId}: failureContextFiles=on setzt repairContext=conversation voraus`);
  }
  const editErrorFeedback = options.editErrorFeedback ?? DEFAULT_EDIT_ERROR_FEEDBACK;
  if (editErrorFeedback === "detailed" && !conversation) {
    throw new Error(`${taskId}: editErrorFeedback=detailed requires repairContext=conversation`);
  }
  const advisor = options.advisorModel !== undefined;
  if (advisor && (!conversation || stagedStrategy)) {
    throw new Error(
      `${taskId}: advisorModel requires repairContext=conversation without migrationStrategy=staged`,
    );
  }
  if (!advisor && options.advisorTrigger !== undefined) {
    throw new Error(`${taskId}: advisorTrigger requires advisorModel`);
  }
  if (advisor) {
    for (const field of ADVISOR_PROMPT_FIELDS) {
      if (options.promptTemplate?.[field] === undefined) {
        throw new Error(`${taskId}: advisorModel requires the prompt field ${field}`);
      }
    }
  }
  assertEnvironmentStubsNeedPackages(taskId, options);
  const { layerPath: workspaceLayerPath, shimmedModules } = frameworkWorkspace(
    bundleRoot,
    taskId,
    sealedDir,
    context,
  );
  // workspaceFidelity=on: vorgegebene Hilfsmodule im Prompt so, wie sie im Arbeitsbaum liegen
  // (Importe mit Zielendungen, Scaffold-Reparaturen), statt als Rohquelle.
  const agnosticPromptOptions =
    (options.workspaceFidelity ?? DEFAULT_WORKSPACE_FIDELITY) === "on"
      ? {
          agnosticContent: (rel: string, target: string): string => {
            const layerFile = path.join(bundleRoot, workspaceLayerPath, portablePath(target));
            return fs.existsSync(layerFile)
              ? fs.readFileSync(layerFile, "utf8")
              : context.rewriteImports(
                  context.agnosticFiles.find((file) => file.rel === rel)!.content,
                  target,
                );
          },
        }
      : {};
  const { advisorSystem, advisorRequest, advisorHandover, ...renderedPrompts } =
    frameworkMigrationPromptDefinition(context, options.promptTemplate, {
      ...(testsOnly ? { entrySourceStub: testsOnlyStub } : {}),
      ...agnosticPromptOptions,
    });
  // Only with the option: a profile that merely carries the fields leaves the task.json unchanged.
  const advisorPrompts = advisor ? { advisorSystem, advisorRequest, advisorHandover } : {};
  // Der Agentenmodus kennt keine Reparaturvorlagen; die task.json trägt nur System und Initial.
  const prompts = toolLoop
    ? { system: renderedPrompts.system, initial: renderedPrompts.initial }
    : renderedPrompts;
  assertInstalledPackagesPlaceholder(taskId, options, prompts.initial);
  if (toolLoop && options.agentFinishTool === "off") {
    // The profile, not the rendered prompt: source modules may contain the word themselves.
    for (const field of ["system", "initial"] as const) {
      if (/\bfinish\b/.test(options.promptTemplate?.[field] ?? "")) {
        throw new Error(
          `${taskId}: agentFinishTool=off needs a prompt profile without the word finish (field ${field}); use framework-agent-tool-loop-v3`,
        );
      }
    }
  }
  const importExtensionRewrite = options.importExtensionRewrite ?? DEFAULT_IMPORT_EXTENSION_REWRITE;
  const jsxExtensionRename = options.jsxExtensionRename ?? DEFAULT_JSX_EXTENSION_RENAME;
  const helperFiles = options.helperFiles ?? DEFAULT_HELPER_FILES;
  const preAnalysis = options.preAnalysis ?? DEFAULT_PRE_ANALYSIS;
  const preAnalysisTestVisibility =
    options.preAnalysisTestVisibility ?? DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY;
  // Nur bei aktiver Voranalyse: im Default bleibt die task.json byteidentisch zu bisherigen Bündeln.
  const preAnalysisPrompts =
    preAnalysis === DEFAULT_PRE_ANALYSIS
      ? {}
      : Object.fromEntries(
          PRE_ANALYSIS_PROMPT_FIELDS.filter(
            (field) => options.promptTemplate?.[field] !== undefined,
          ).map((field) => [
            field,
            renderFrameworkMustaches(options.promptTemplate![field]!, {
              SOURCE_FRAMEWORK: context.sourceFw,
              TARGET_FRAMEWORK: context.targetFw,
            }),
          ]),
        );
  const staged = stagedStrategy
    ? {
        strategy: "staged" as const,
        maxStages: options.stagedMaxStages ?? DEFAULT_STAGED_MAX_STAGES,
        stages: frameworkMigrationStages(
          context,
          options.stagedInitialTemplate!,
          options.stagedMaxStages ?? DEFAULT_STAGED_MAX_STAGES,
          agnosticPromptOptions,
          options.stagedRepairContext,
        ),
      }
    : null;
  for (const stage of staged?.stages ?? []) {
    if (stage.initial !== undefined) {
      assertInstalledPackagesPlaceholder(taskId, options, stage.initial);
    }
  }

  const sourceRoot = path.join(bundleRoot, "sources", taskId);
  const scaffoldRoot = path.join(sealedDir, "target_scaffold");
  const sealLockfile = path.join(scaffoldRoot, "package-lock.json");
  // Bündel ohne eigenes Lockfile bekommen ihre Auflösung einmalig zur Plan-Zeit eingefroren; das
  // versiegelte Bündel bleibt unangetastet (siehe package-lock-generation.ts).
  const generatedLock = fs.existsSync(sealLockfile)
    ? null
    : (options.packageLocks ?? sharedPackageLockStore()).resolve({
        sealId: freeze.sealId ?? taskId,
        packageJsonPath: path.join(scaffoldRoot, "package.json"),
      });
  const lockfileSha256 = generatedLock?.sha256 ?? sha256(fs.readFileSync(sealLockfile, "utf8"));
  const dependencyKey = frameworkDependencyKey(context.targetFw, lockfileSha256);
  const sourceFiles = context.closureBundle.map((file) => {
    const target = context.srcToTarget(file.rel);
    const destination = path.join(sourceRoot, file.rel);
    copyFile(path.join(sealedDir, "closure", file.rel), destination);
    return {
      path: relativeToBundle(bundleRoot, destination),
      targetPath: portablePath(target),
      role: file.rel === context.entryRel ? ("entry" as const) : ("closure" as const),
    };
  });
  // Agnostische Dateien gehen in der Scaffold-Fassung in den Arbeitsbaum (Importe auf die
  // Zielendungen umgeschrieben); die Rohquelle unter `sources/` bleibt die Prompt-Sicht (außer
  // bei workspaceFidelity=on, siehe agnosticPromptOptions).
  const initializationRoot = path.join(bundleRoot, "initialization", taskId);
  const initialization = context.agnosticFiles.map((file) => {
    const target = portablePath(context.srcToTarget(file.rel));
    const destination = path.join(initializationRoot, target);
    const scaffoldFile = path.join(bundleRoot, workspaceLayerPath, target);
    if (fs.existsSync(scaffoldFile)) copyFile(scaffoldFile, destination);
    else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, context.rewriteImports(file.content, target));
    }
    return { sourcePath: relativeToBundle(bundleRoot, destination), targetPath: target };
  });
  const qualificationPath = path.join(bundleRoot, "qualification", `${taskId}.json`);
  copyFile(freezePath, qualificationPath);
  const frozen = freeze.testsFrozenHashes as Record<string, string>;
  if (!frozen || !Object.keys(frozen).length) {
    throw new Error(`${taskId}: testsFrozenHashes fehlt oder ist leer`);
  }

  const task: MigrationTaskManifest = {
    schemaVersion: MIGRATION_TASK_SCHEMA,
    taskId,
    stage: context.stufe as MigrationTaskManifest["stage"],
    objective: {
      source: { name: context.sourceFw, version: null },
      target: { name: context.targetFw, version: null },
    },
    entry: {
      sourcePath: sourceFiles.find((file) => file.role === "entry")!.path,
      targetPath: portablePath(context.srcToTarget(context.entryRel)),
      symbol: String(context.entryInfo.symbol),
    },
    workspace: {
      layerPath: workspaceLayerPath,
      dependencyKey,
      packageRoot: ".",
      initialization,
      ...((options.environmentStubs ?? DEFAULT_ENVIRONMENT_STUBS) === "prompt"
        ? {
            environmentStubs: {
              packages: stubbedPackages(context),
              modules: [...new Set(shimmedModules.map(portablePath))].sort(),
            },
          }
        : {}),
    },
    sourceFiles,
    allowedFiles: targets.map((target) => portablePath(target.target)),
    response: {
      format: "full-files",
      allowFullFileFallback: false,
      allowAdditionalStyleFiles: true,
      importRewrite: {
        // Ein Alias auf die Repository-Wurzel liegt als `__workspace__/` im Seal; der Plan
        // akzeptiert nur Pfade ohne abschließenden Schrägstrich.
        aliases: context.aliases
          .filter(({ target }) => aliasTargetInsidePackage(target))
          .map((alias) => ({ ...alias, target: alias.target.replace(/\/+$/, "") }))
          .filter(({ target }) => target !== ""),
        modulePaths: [...context.allTargetRels].map(portablePath).sort(),
        preservedExtensions: [".vue"],
        fallbackExtensions: context.targetFw === "react" ? [{ from: ".vue", to: "" }] : [],
      },
      // Additiv: im Default `off` bleibt die task.json byteidentisch zu bisherigen Bündeln.
      ...(importExtensionRewrite === DEFAULT_IMPORT_EXTENSION_REWRITE
        ? {}
        : { importExtensionRewrite }),
      ...sharedResponseFields(options),
      ...(jsxExtensionRename === DEFAULT_JSX_EXTENSION_RENAME ? {} : { jsxExtensionRename }),
      ...(helperFiles === DEFAULT_HELPER_FILES ? {} : { helperFiles }),
      ...(repairEdits ? { repairResponseFormat } : {}),
      ...(preAnalysis === DEFAULT_PRE_ANALYSIS ? {} : { preAnalysis }),
      ...(preAnalysisTestVisibility === DEFAULT_PRE_ANALYSIS_TEST_VISIBILITY
        ? {}
        : { preAnalysisTestVisibility }),
      ...(toolLoop
        ? {
            solverMode: "tool-loop" as const,
            agentToolOutputMaxChars:
              options.agentToolOutputMaxChars ?? DEFAULT_AGENT_TOOL_OUTPUT_MAX_CHARS,
            ...((options.agentCheckBudget ?? DEFAULT_AGENT_CHECK_BUDGET) === "rounds"
              ? {
                  agentCheckBudget: "rounds" as const,
                  agentMaxTurns: options.agentMaxTurns ?? DEFAULT_AGENT_MAX_TURNS,
                }
              : {}),
            ...(options.agentFinishGuard === "on" ? { agentFinishGuard: "on" as const } : {}),
            ...(options.agentFinishTool === "off" ? { agentFinishTool: "off" as const } : {}),
            ...(options.agentTestBudget === "states" ? { agentTestBudget: "states" as const } : {}),
            ...(options.agentMissingOutputHint === "always"
              ? { agentMissingOutputHint: "always" as const }
              : {}),
          }
        : {}),
      ...(options.stagedRepairContext === "earlier-sources"
        ? { stagedRepairContext: "earlier-sources" as const }
        : {}),
      ...(conversation ? { repairContext } : {}),
      ...(failureContextFiles === DEFAULT_FAILURE_CONTEXT_FILES ? {} : { failureContextFiles }),
      ...(editErrorFeedback === DEFAULT_EDIT_ERROR_FEEDBACK ? {} : { editErrorFeedback }),
      ...(options.advisorModel === undefined ? {} : { advisorModel: options.advisorModel }),
      ...(options.advisorTrigger === undefined ? {} : { advisorTrigger: options.advisorTrigger }),
    },
    prompt: {
      ...prompts,
      ...preAnalysisPrompts,
      ...advisorPrompts,
    } as MigrationTaskManifest["prompt"],
    ...(staged ? { staging: staged } : {}),
    tests: {
      runner: "vitest",
      files: context.specBundle.map((file) => portablePath(context.targetTestRel(file.rel))).sort(),
      timeoutMs: 600_000,
      packageRoot: ".",
      plan: {
        runner: "vitest",
        scriptName: "test",
        reportScriptName: "test",
        directScoped: true,
      },
      preScripts: ["typecheck"],
      postPass: false,
    },
    qualification: {
      kind: "freeze",
      artifactPath: relativeToBundle(bundleRoot, qualificationPath),
      artifactSha256: hashFile(freezePath),
      protectedFiles: Object.entries(frozen)
        .map(([file, fileSha256]) => ({
          path: portablePath(file),
          sha256: fileSha256,
          normalization: "text" as const,
        }))
        .sort((left, right) => left.path.localeCompare(right.path)),
    },
    provenance: {
      artifactId: context.meta.artifactId,
      repo: context.meta.provenance?.repo ?? null,
      repoCommit: context.meta.provenance?.repoCommit ?? null,
      direction: context.meta.direction,
      sealId: freeze.sealId ?? taskId,
      sealedAt: freeze.sealedAt ?? null,
      gateResults: freeze.gateResults ?? null,
      features: context.meta.features ?? null,
    },
  };

  const taskPath = path.join(bundleRoot, "tasks", taskId, "task.json");
  writeJsonAtomic(taskPath, task);
  return {
    taskId,
    taskPath: relativeToBundle(bundleRoot, taskPath),
    workspaceLayerPath,
    dependency: {
      key: dependencyKey,
      mode: "install",
      sourceRoot: scaffoldRoot,
      runtimeVersions: [],
      ...(generatedLock
        ? {
            generatedLockfilePath: generatedLock.lockfilePath,
            generatedLockfileSha256: generatedLock.sha256,
          }
        : {}),
    },
  };
}

function readPackage(directory: string): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Entfernte und neue Pakete sind für die Migration genauso relevant wie Versionssprünge. */
export function packageDiff(beforeDir: string, afterDir: string): string[] {
  return dependencyDiff(readPackage(beforeDir), readPackage(afterDir));
}

export function versionWorkspaceLayerId(repo: string, afterSha: string): string {
  return `${safeId(repo, 120)}--${afterSha}`;
}

export function versionWorkspace(options: {
  bundleRoot: string;
  afterDir: string;
  repo: string;
  afterSha: string;
}): string {
  const layerId = versionWorkspaceLayerId(options.repo, options.afterSha);
  const layerRoot = path.join(options.bundleRoot, "workspaces", layerId);
  const tree = path.join(layerRoot, "tree");
  const descriptor = path.join(layerRoot, "workspace.json");
  if (!fs.existsSync(descriptor)) {
    copyPortableTree(options.afterDir, tree);
    writeJsonAtomic(descriptor, {
      schemaVersion: "migration-workspace-layer-v1",
      layerId,
      source: "version-after-worktree",
      repo: options.repo,
      afterSha: options.afterSha,
    });
  }
  return relativeToBundle(options.bundleRoot, tree);
}

export function resolveFrozenEligibilityArtifact(options: {
  repoRoot: string;
  artifactPath: string;
  artifactSha256: string;
  artifactStoreRoot?: string;
}): string {
  if (!/^[a-f0-9]{64}$/.test(options.artifactSha256)) {
    throw new Error(`Ungültiger Eligibility-SHA-256: ${options.artifactSha256}`);
  }
  const configured = resolveResearchDataPath(options.repoRoot, options.artifactPath);
  if (fs.existsSync(configured) && hashFile(configured) === options.artifactSha256)
    return configured;

  const storeRoot =
    options.artifactStoreRoot ?? path.join(researchDataRoot(), "artifacts", "sha256");
  const stored = path.join(
    storeRoot,
    options.artifactSha256.slice(0, 2),
    options.artifactSha256.slice(2, 4),
    options.artifactSha256,
  );
  if (fs.existsSync(stored) && hashFile(stored) === options.artifactSha256) return stored;

  const actual = fs.existsSync(configured) ? hashFile(configured) : "fehlt";
  throw new Error(
    `Eingefrorenes Eligibility-Artefakt ${options.artifactSha256} nicht gefunden; ${configured} hat SHA-256 ${actual}`,
  );
}

/**
 * Woher die Kompilierung Before-/After-Baum, Paketwurzel und Eignungsnachweis nimmt. Der
 * Datenwurzel-Pfad bleibt für den Host-Plan erhalten; der Container kennt nur das Datensatz-Bundle
 * und darf weder git noch den Content-Store berühren.
 */
export type VersionTaskSource =
  | { kind: "work-root"; workRoot: string; repoRoot: string; artifactStoreRoot?: string }
  | { kind: "dataset-bundle"; root: string; manifest: DatasetBundleManifest };

interface VersionTaskInputs {
  beforeDir: string;
  afterDir: string;
  packageRoot: string;
  eligibilityPath: string;
}

function versionTaskInputs(task: VersionCorpusTask, source: VersionTaskSource): VersionTaskInputs {
  if (source.kind === "dataset-bundle") {
    const workspace = source.manifest.workspaces.find((entry) => entry.repo === task.repo);
    if (!workspace) throw new Error(`Datensatz-Bundle ohne Workspace für ${task.repo}`);
    const eligibilityPath = resolveInside(
      source.root,
      `eligibility/${task.eligibility.artifactSha256}.json`,
      "Datensatz-Bundle",
    );
    if (
      !fs.existsSync(eligibilityPath) ||
      hashFile(eligibilityPath) !== task.eligibility.artifactSha256
    ) {
      throw new Error(
        `Eligibility-Artefakt ${task.eligibility.artifactSha256} fehlt im Datensatz-Bundle`,
      );
    }
    return {
      beforeDir: resolveInside(source.root, workspace.beforePath, "Datensatz-Bundle"),
      afterDir: resolveInside(source.root, workspace.afterPath, "Datensatz-Bundle"),
      packageRoot: workspace.packageRoot,
      eligibilityPath,
    };
  }
  const repositoryRoot = path.join(path.resolve(source.workRoot), task.repo.replace("/", "__"));
  const beforeDir = path.join(repositoryRoot, "before");
  const afterDir = path.join(repositoryRoot, "after");
  if (!fs.existsSync(beforeDir) || !fs.existsSync(afterDir)) {
    throw new Error(`Materialisierte Before-/After-Worktrees fehlen: ${repositoryRoot}`);
  }
  return {
    beforeDir,
    afterDir,
    packageRoot: resolveExperimentPackageRoot({
      workRoot: source.workRoot,
      repo: task.repo,
      packageRoot: task.packageRoot,
    }),
    eligibilityPath: resolveFrozenEligibilityArtifact({
      repoRoot: source.repoRoot,
      artifactPath: task.eligibility.artifactPath,
      artifactSha256: task.eligibility.artifactSha256,
      artifactStoreRoot: source.artifactStoreRoot,
    }),
  };
}

/** Validates `task.contextFiles` against the after tree and reads their after-state content. */
export function versionContextFiles(
  taskId: string,
  task: { contextFiles?: unknown; afterFiles: string[]; testFiles: string[] },
  afterDir: string,
): Array<{ path: string; content: string }> {
  if (task.contextFiles === undefined) return [];
  if (!Array.isArray(task.contextFiles)) {
    throw new Error(`${taskId}: contextFiles must be a list of paths`);
  }
  const editable = new Set(task.afterFiles.map(portablePath));
  const tests = new Set(task.testFiles.map(portablePath));
  const files = [
    ...new Set(
      task.contextFiles.map((value: unknown, index) => {
        const label = `${taskId}: contextFiles[${index}]`;
        if (typeof value !== "string" || value !== relativePath(value, label)) {
          throw new Error(`${label} must be a safe relative path: ${String(value)}`);
        }
        return value;
      }),
    ),
  ].sort((left, right) => left.localeCompare(right));
  return files.map((file) => {
    if (editable.has(file)) throw new Error(`${taskId}: context file is a target file: ${file}`);
    if (tests.has(file)) throw new Error(`${taskId}: context file is a test file: ${file}`);
    const absolute = resolveInside(afterDir, file, `${taskId}: context file`);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error(`${taskId}: context file missing in the after tree: ${file}`);
    }
    return { path: file, content: fs.readFileSync(absolute, "utf8") };
  });
}

/** Without per-round the tests block stays as before (`preScripts: []`, no additive fields). */
function versionTypecheckFields(
  versionTypecheck: VersionTypecheck | undefined,
  tree: { files: readonly string[]; entryFile: string; packageRoot: string; afterDir: string },
): Pick<
  MigrationTaskManifest["tests"],
  "preScripts" | "typecheck" | "languageClass" | "typecheckSkipped"
> {
  if (versionTypecheck !== "per-round") return { preScripts: [] };
  const result = typecheckPlan({
    files: tree.files.map(portablePath),
    entryFile: portablePath(tree.entryFile),
    packageRoot: portablePath(tree.packageRoot),
    reader: directoryTreeReader(tree.afterDir),
  });
  return result.plan
    ? { preScripts: ["typecheck"], typecheck: result.plan, languageClass: result.languageClass }
    : {
        preScripts: [],
        languageClass: result.languageClass,
        typecheckSkipped: result.skipped!,
      };
}

export function compileVersionTask(
  options: SharedResponseFactors & {
    task: VersionCorpusTask;
    bundleRoot: string;
    promptTemplate: VersionMigrationPromptTemplate;
    /** Datenwurzel-Variante (Host-Plan); alternativ `source`. */
    workRoot?: string;
    repoRoot?: string;
    artifactStoreRoot?: string;
    source?: VersionTaskSource;
    testVisibility?: TestVisibility;
    /** Absent = post-pass; only per-round writes the typecheck plan into the task. */
    versionTypecheck?: VersionTypecheck;
    /** Absent = gate; `record` only records the post-pass checks. */
    versionBuild?: VersionBuild;
    repairResponseFormat?: RepairResponseFormat;
    repairContext?: RepairContext;
    failureContextFiles?: FailureContextFiles;
    editErrorFeedback?: EditErrorFeedback;
    advisorModel?: string;
    advisorTrigger?: number;
  },
): CompiledTask {
  const task = options.task;
  if (task.eligibility?.status !== "eligible") {
    throw new Error(`${task.repo} :: ${task.symbolId} besitzt keinen Eligibility-Nachweis`);
  }
  const bundleRoot = path.resolve(options.bundleRoot);
  const source: VersionTaskSource = options.source ?? {
    kind: "work-root",
    workRoot:
      options.workRoot ??
      (() => {
        throw new Error("workRoot oder source ist erforderlich");
      })(),
    repoRoot:
      options.repoRoot ??
      (() => {
        throw new Error("repoRoot oder source ist erforderlich");
      })(),
    ...(options.artifactStoreRoot ? { artifactStoreRoot: options.artifactStoreRoot } : {}),
  };
  const { beforeDir, afterDir, packageRoot, eligibilityPath } = versionTaskInputs(task, source);
  const eligibility = JSON.parse(fs.readFileSync(eligibilityPath, "utf8"));
  const baselineSensitive =
    eligibility.baseline?.pass === false &&
    (eligibility.baseline?.execError === true || Number(eligibility.baseline?.numFailed ?? 0) > 0);
  if (
    eligibility.task?.repo !== task.repo ||
    eligibility.task?.symbolId !== task.symbolId ||
    eligibility.status !== "eligible" ||
    eligibility.eligibility?.eligible !== true ||
    eligibility.goldCanary?.pass !== true ||
    eligibility.goldCanary?.execError !== false ||
    !baselineSensitive ||
    eligibility.input?.fingerprintSha256 !== task.eligibility.inputFingerprintSha256 ||
    (task.featureSha256 && eligibility.featureSha256 !== task.featureSha256)
  ) {
    throw new Error(`${task.repo} :: ${task.symbolId}: Eligibility-Artefakt passt nicht`);
  }

  const identity = parseVersionSymbolIdentity(task.symbolId);
  if (identity.stage !== task.stufe) {
    throw new Error(`${task.repo} :: ${task.symbolId}: Symbolstufe ist inkonsistent`);
  }
  const taskId = safeId(`${task.repo}__${task.symbolId}`);
  const repairResponseFormat = options.repairResponseFormat ?? DEFAULT_REPAIR_RESPONSE_FORMAT;
  const repairEdits = repairResponseFormat === "search-replace";
  if (repairEdits !== (options.promptTemplate.retrySystem !== undefined)) {
    throw new Error(
      repairEdits
        ? `${taskId}: repairResponseFormat=search-replace requires a prompt template with retrySystem`
        : `${taskId}: a prompt template with retrySystem requires repairResponseFormat=search-replace`,
    );
  }
  const repairContext = options.repairContext ?? DEFAULT_REPAIR_CONTEXT;
  const conversation = repairContext === "conversation";
  if (conversation !== (options.promptTemplate.retryConversationStatic !== undefined)) {
    throw new Error(
      conversation
        ? `${taskId}: repairContext=conversation requires a prompt template with the conversation fields`
        : `${taskId}: a prompt template with the conversation fields requires repairContext=conversation`,
    );
  }
  if (conversation && !repairEdits) {
    throw new Error(
      `${taskId}: repairContext=conversation requires repairResponseFormat=search-replace`,
    );
  }
  const failureContextFiles = options.failureContextFiles ?? DEFAULT_FAILURE_CONTEXT_FILES;
  if (failureContextFiles === "on" && !conversation) {
    throw new Error(`${taskId}: failureContextFiles=on requires repairContext=conversation`);
  }
  const editErrorFeedback = options.editErrorFeedback ?? DEFAULT_EDIT_ERROR_FEEDBACK;
  if (editErrorFeedback === "detailed" && !conversation) {
    throw new Error(`${taskId}: editErrorFeedback=detailed requires repairContext=conversation`);
  }
  const advisor = options.advisorModel !== undefined;
  if (advisor && !conversation) {
    throw new Error(`${taskId}: advisorModel requires repairContext=conversation`);
  }
  if (!advisor && options.advisorTrigger !== undefined) {
    throw new Error(`${taskId}: advisorTrigger requires advisorModel`);
  }
  if (advisor) {
    for (const field of ADVISOR_PROMPT_FIELDS) {
      if (options.promptTemplate[field] === undefined) {
        throw new Error(`${taskId}: advisorModel requires the prompt field ${field}`);
      }
    }
  }
  const versionBuild = options.versionBuild ?? DEFAULT_VERSION_BUILD;
  const sourceRoot = path.join(bundleRoot, "sources", taskId);
  const pairByTarget = new Map(task.filePairs.map((pair) => [pair.after, pair]));
  const orderedTargets = [...task.afterFiles].sort((left, right) => {
    if (left === identity.entryFile) return -1;
    if (right === identity.entryFile) return 1;
    return left.localeCompare(right);
  });
  const promptSources = orderedTargets.map((targetPath) => {
    const pair = pairByTarget.get(targetPath);
    if (!pair?.before) throw new Error(`${taskId}: Before-Datei für ${targetPath} fehlt`);
    const absoluteSource = path.join(beforeDir, pair.before);
    const destination = path.join(sourceRoot, targetPath);
    copyFile(absoluteSource, destination);
    return {
      targetPath,
      sourcePath: pair.before,
      content: fs.readFileSync(absoluteSource, "utf8"),
      bundlePath: relativeToBundle(bundleRoot, destination),
    };
  });
  const contextFiles = versionContextFiles(taskId, task, afterDir);
  const major = task.framework === "vue" ? { from: 2, to: 3 } : { from: 17, to: 18 };
  // Im Arm `tests-only` zeigt der ENTRY-Block denselben Stub, den der Runner in den Arbeitsbaum
  // schreibt; die im Bundle abgelegte Before-Datei bleibt davon unberührt.
  const visiblePromptSources =
    (options.testVisibility ?? DEFAULT_TEST_VISIBILITY) === "tests-only"
      ? promptSources.map((source) =>
          source.targetPath === identity.entryFile
            ? { ...source, content: testsOnlyStub(source.targetPath) }
            : source,
        )
      : promptSources;
  const prompts = buildVersionMigrationPrompts(
    {
      framework: task.framework,
      fromMajor: major.from,
      toMajor: major.to,
      dependency: task.framework,
      entryFile: identity.entryFile,
      entrySymbol: identity.entrySymbol,
      stage: identity.stage,
      dependencyDiff: packageDiff(
        path.resolve(beforeDir, packageRoot),
        path.resolve(afterDir, packageRoot),
      ),
      sources: visiblePromptSources,
      allowedFiles: task.afterFiles,
      expectedExports: task.exportsExpected ?? [],
      ...(contextFiles.length ? { contextFiles } : {}),
    },
    options.promptTemplate,
  );
  assertInstalledPackagesPlaceholder(taskId, options, prompts.initialPrompt);
  assertEnvironmentStubsNeedPackages(taskId, options);
  const qualificationTarget = path.join(bundleRoot, "qualification", `${taskId}.json`);
  copyFile(eligibilityPath, qualificationTarget);
  const workspaceLayerPath = versionWorkspace({
    bundleRoot,
    afterDir,
    repo: task.repo,
    afterSha: task.after.sha,
  });
  const workspaceAbsolute = path.join(bundleRoot, workspaceLayerPath);
  const dependencyKey = `workspace-${task.after.sha}`;
  const protectedFiles = task.testFiles.map((file) => {
    const absolute = path.join(workspaceAbsolute, file);
    if (!fs.existsSync(absolute))
      throw new Error(`${taskId}: Testdatei fehlt im After-Baum: ${file}`);
    return {
      path: portablePath(file),
      sha256: hashFile(absolute),
      normalization: "bytes" as const,
    };
  });

  const retryStatic = options.promptTemplate.retryStatic;
  const retryAssertion = options.promptTemplate.retryAssertion;
  const manifest: MigrationTaskManifest = {
    schemaVersion: MIGRATION_TASK_SCHEMA,
    taskId,
    stage: task.stufe,
    objective: {
      source: { name: task.framework, version: task.before.version },
      target: { name: task.framework, version: task.after.version },
    },
    entry: {
      sourcePath: promptSources.find((source) => source.targetPath === identity.entryFile)!
        .bundlePath,
      targetPath: portablePath(identity.entryFile),
      symbol: identity.entrySymbol,
    },
    workspace: {
      layerPath: workspaceLayerPath,
      dependencyKey,
      packageRoot: portablePath(packageRoot),
      initialization: promptSources.map((source) => ({
        sourcePath: source.bundlePath,
        targetPath: portablePath(source.targetPath),
      })),
    },
    sourceFiles: promptSources.map((source) => ({
      path: source.bundlePath,
      targetPath: portablePath(source.targetPath),
      role: source.targetPath === identity.entryFile ? "entry" : "closure",
    })),
    allowedFiles: task.afterFiles.map(portablePath),
    response: {
      format: "search-replace",
      allowFullFileFallback: true,
      allowAdditionalStyleFiles: false,
      importRewrite: null,
      ...sharedResponseFields(options),
      ...(repairEdits ? { repairResponseFormat } : {}),
      ...(conversation ? { repairContext } : {}),
      ...(failureContextFiles === DEFAULT_FAILURE_CONTEXT_FILES ? {} : { failureContextFiles }),
      ...(editErrorFeedback === DEFAULT_EDIT_ERROR_FEEDBACK ? {} : { editErrorFeedback }),
      ...(versionBuild === DEFAULT_VERSION_BUILD ? {} : { versionBuild }),
      ...(options.advisorModel === undefined ? {} : { advisorModel: options.advisorModel }),
      ...(options.advisorTrigger === undefined ? {} : { advisorTrigger: options.advisorTrigger }),
    },
    prompt: {
      system: prompts.systemPrompt,
      initial: prompts.initialPrompt,
      retryStatic,
      retryAssertion,
      ...(prompts.retrySystemPrompt === undefined
        ? {}
        : { retrySystem: prompts.retrySystemPrompt }),
      ...Object.fromEntries(
        CONVERSATION_PROMPT_FIELDS.filter(
          (field) => options.promptTemplate[field] !== undefined,
        ).map((field) => [field, options.promptTemplate[field]!]),
      ),
      // Only with the option: a profile that merely carries the fields leaves the task.json unchanged.
      ...(advisor
        ? {
            advisorSystem: prompts.advisorSystem!,
            advisorRequest: prompts.advisorRequest!,
            advisorHandover: prompts.advisorHandover!,
          }
        : {}),
    },
    tests: {
      runner: eligibility.input.testPlan.runner,
      files: task.testFiles.map(portablePath),
      timeoutMs: eligibility.input.timeoutMs,
      packageRoot: portablePath(packageRoot),
      plan: eligibility.input.testPlan,
      ...versionTypecheckFields(options.versionTypecheck, {
        files: task.afterFiles,
        entryFile: identity.entryFile,
        packageRoot,
        afterDir,
      }),
      postPass: true,
    },
    qualification: {
      kind: "eligibility",
      artifactPath: relativeToBundle(bundleRoot, qualificationTarget),
      artifactSha256: task.eligibility.artifactSha256,
      protectedFiles,
    },
    provenance: {
      repo: task.repo,
      symbolId: task.symbolId,
      beforeSha: task.before.sha,
      afterSha: task.after.sha,
      eligibilityInputFingerprintSha256: task.eligibility.inputFingerprintSha256,
      qualifiedAt: task.eligibility.qualifiedAt,
      features: (task.features ?? null) as any,
      ...(contextFiles.length ? { contextFiles: contextFiles.map((file) => file.path) } : {}),
    },
  };
  const runtimeEvidence = installedRuntimeEvidence(afterDir);
  const runtimeVersions = runtimeEvidence.runtimeVersions;
  if (!runtimeVersions.length) {
    throw new Error(
      `${task.repo} :: ${task.symbolId}: qualifizierter .vh-installed-Runtime-Marker fehlt`,
    );
  }
  const taskPath = path.join(bundleRoot, "tasks", taskId, "task.json");
  writeJsonAtomic(taskPath, manifest);
  return {
    taskId,
    taskPath: relativeToBundle(bundleRoot, taskPath),
    workspaceLayerPath,
    dependency: {
      key: dependencyKey,
      sourceRoot: afterDir,
      runtimeVersions,
      cacheIdentitySha256: runtimeEvidence.cacheIdentitySha256,
      ...lockedInstallContract({
        afterDir,
        packageRoot,
        workspaceLayerPath,
        repo: task.repo,
      }),
    },
  };
}
