/**
 * Wiederausführung der Tests eines bereits gelaufenen Experiments — ohne Modellaufruf. Der
 * Modellcode kommt aus dem Result-Store, optionale Zusatztests aus dem Export; gemessen werden
 * drei Suiten (og/syn/all) je Lauf. Der Workspace-Layer entsteht je Strang aus dem Datensatz:
 * im Versions-Strang aus dem After-Baum, im Framework-Strang aus dem versiegelten Bündel.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  RE_EXEC_RESULTS_SCHEMA,
  RE_EXEC_SUITE_MODES,
  assertReExecInput,
  killProcessesUnder,
  reExecSuiteHitLimit,
  resolveInside,
  stableJsonSha256,
  writeJsonAtomic,
  type MigrationTaskManifest,
  type ReExecDatasetMismatch,
  type ReExecInput,
  type ReExecJobInput,
  type ReExecCoverageCount,
  type ReExecJobResult,
  type ReExecResults,
  type ReExecRunSummary,
  type ReExecSuiteCoverage,
  type ReExecSuiteMode,
  type ReExecSuiteOutcome,
} from "../../experiment-core/src/index.js";
import {
  verifyDatasetBundle,
  type DatasetBundleManifest,
} from "../../experiment-core/src/dataset-bundle.js";
import {
  modelFreeRuntimeEnvironment,
  prepareJobWorkspace,
  protectedFilesIntact,
  runPool,
  runStaticChecks,
} from "./job-workspace.js";
import { attachDependencyLayer } from "./dependency-layer.js";
import { followJsxRenames } from "./jsx-extension-rename.js";
import {
  acceptableHelperFile,
  initializeWorkspace,
  normalizeWorkspaceImports,
  runPreScript,
} from "./migration-task-runner.js";
import { ensurePrewarmedStores } from "./prewarmed-stores.js";
import {
  assertHarnessStateKnown,
  harnessState,
  jobResultFile,
  progressLine,
  readCachedOg,
  readJobResult,
  reExecKeys,
  writeCachedOg,
  writeJobResult,
  type ReExecKeys,
} from "./re-exec-reuse.js";
import { FRAMEWORK_MIGRATION_PROMPT_TEMPLATE } from "../../harness/shared/migrate.js";
import { compileFrameworkTask, versionWorkspace } from "./task-compilers.js";
import { withProcessEnvironment } from "./run-support.js";
import {
  resolveWithin,
  runScopedAsync,
  writeInto,
  type ScopedRun,
} from "../../version-harness/src/run.js";
import { HARNESS_NODE_HEAP_MB } from "../../version-harness/src/validation-environment.js";

const FAILURE_ENTRY_CAP = 50;
const FAILURE_TEXT_CAP = 2000;
const STYLE_FILE = /\.(?:css|scss|sass|less)$/i;
// Wie im Messlauf: ein engerer Heap machte Suiten nicht auswertbar, die dort durchliefen.
export const RE_EXEC_MAX_HEAP_MB_DEFAULT = HARNESS_NODE_HEAP_MB;
/** Verzeichnisse, die `compileFrameworkTask` je Task unter dem Bündel anlegt. */
const FRAMEWORK_BUNDLE_PARTS = ["sources", "initialization", "tasks"] as const;

export interface ReExecDependencies {
  prewarm: typeof ensurePrewarmedStores;
  attachDependency: typeof attachDependencyLayer;
  preScript: typeof runPreScript;
  runScoped: typeof runScopedAsync;
  ensureLayer: typeof versionWorkspace;
  compileFramework: typeof compileFrameworkTask;
  sweep: (root: string) => void;
}

export const DEFAULT_RE_EXEC_DEPENDENCIES: ReExecDependencies = {
  prewarm: ensurePrewarmedStores,
  attachDependency: attachDependencyLayer,
  preScript: runPreScript,
  runScoped: runScopedAsync,
  ensureLayer: versionWorkspace,
  compileFramework: compileFrameworkTask,
  // Verwaiste Test-Worker überleben ihren Runner und fressen das PID-Limit auf.
  sweep: (root: string) => void killProcessesUnder(root),
};

export interface ReExecOptions {
  inputRoot: string;
  datasetRoot: string;
  outputRoot: string;
  workRoot: string;
  concurrency?: number;
  keepWork?: boolean;
  /** Modelldateien nicht schreiben: gemessen wird die Referenzimplementierung des Workspaces. */
  reference?: boolean;
  /** Statement-/Branch-Coverage je Suite, begrenzt auf die zu migrierenden Dateien. */
  coverage?: boolean;
  /** Framework-Läufe einer anderen Datensatzfassung gegen das Seal dieses Datensatzes prüfen. */
  allowDatasetMismatch?: boolean;
  /** Zeitdeckel je Suite; ohne Angabe gilt das Testzeitlimit des Messlaufs (`tests.timeoutMs`). */
  suiteTimeoutMs?: number;
  /** Heap-Deckel des Testrunners je Suite (`--max-old-space-size`). */
  maxHeapMb?: number;
  /** Which suites a job with additional tests runs; default `full`. Coverage needs `full`. */
  suiteMode?: ReExecSuiteMode;
  /** Jobs überspringen, deren gespeichertes Ergebnis im Zielverzeichnis denselben Jobschlüssel trägt. */
  resume?: boolean;
  /** Verzeichnis mit `og`-Ergebnissen früherer Durchgänge; ein Treffer erspart den Lauf der Suite. */
  ogCacheRoot?: string;
  /** Fortschrittszeilen; Default stderr. */
  progress?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  dependencies?: Partial<ReExecDependencies>;
  now?: () => Date;
}

function truncate(values: readonly string[]): string[] {
  return values.slice(0, FAILURE_ENTRY_CAP).map((value) => value.slice(0, FAILURE_TEXT_CAP));
}

function coverageCount(hits: number[]): ReExecCoverageCount {
  return { covered: hits.filter((value) => value > 0).length, total: hits.length };
}

function sumCounts(counts: ReExecCoverageCount[]): ReExecCoverageCount {
  return {
    covered: counts.reduce((sum, count) => sum + count.covered, 0),
    total: counts.reduce((sum, count) => sum + count.total, 0),
  };
}

/**
 * Istanbul-Report (Jest wie Vitest) auf Zaehlwerte je Workspace-relativer Datei verdichten. Nur
 * die angefragten Dateien zaehlen: Projektkonfigurationen mit eigenem `collectCoverageFrom`
 * melden sonst jede geladene Datei mit.
 */
export function suiteCoverage(
  run: ScopedRun,
  workspace: string,
  targets: readonly string[],
): ReExecSuiteCoverage | null {
  if (!run.coverageReport) return null;
  const wanted = new Set(targets);
  const files: ReExecSuiteCoverage["files"] = {};
  for (const [key, entry] of Object.entries(run.coverageReport) as Array<[string, any]>) {
    // vue-jest meldet SFCs teils als `<dir>/file:<absoluter Pfad>`.
    const raw = String(entry?.path ?? key);
    const absolute = path.resolve(
      workspace,
      raw.includes("file:") ? raw.slice(raw.lastIndexOf("file:") + 5) : raw,
    );
    const relative = path.relative(path.resolve(workspace), absolute).split(path.sep).join("/");
    if (!wanted.has(relative)) continue;
    const statements = Object.values(entry?.s ?? {}).map(Number);
    const branches = (Object.values(entry?.b ?? {}) as unknown[][]).flatMap((values) =>
      values.map(Number),
    );
    files[relative] = { statements: coverageCount(statements), branches: coverageCount(branches) };
  }
  const entries = Object.values(files);
  return {
    statements: sumCounts(entries.map((entry) => entry.statements)),
    branches: sumCounts(entries.map((entry) => entry.branches)),
    files,
  };
}

/** Zu migrierende Dateien ohne Stylesheets; nur sie gehen in die Coverage-Messung ein. */
export function coverageTargets(task: MigrationTaskManifest): string[] {
  return task.allowedFiles.filter((file) => !STYLE_FILE.test(file));
}

/** Suiten-Abbildung wortgleich zum Harness (`version-harness/src/run.ts`), plus Fehlerdetails. */
export function suiteOutcome(run: ScopedRun): ReExecSuiteOutcome {
  return {
    pass: run.ok,
    numTests: run.numTests,
    numPassed: run.numPassed,
    numFailed: run.numFailed,
    evaluable: !run.execError,
    errorKind: run.execErrorKind ?? null,
    failedTestFiles: truncate(run.failedTestFiles ?? []),
    assertionFailures: truncate(run.assertionFailures ?? []),
    ...(run.failedTitles
      ? { failedTitles: run.failedTitles.map((title) => title.slice(0, FAILURE_TEXT_CAP)) }
      : {}),
  };
}

/** `all` enthält die Zusatztests und liefe in denselben Deckel wie `syn`. */
export function skippedSuiteOutcome(after: "syn", cause: ReExecSuiteOutcome): ReExecSuiteOutcome {
  return {
    pass: false,
    numTests: 0,
    numPassed: 0,
    numFailed: 0,
    evaluable: false,
    errorKind: cause.errorKind,
    failedTestFiles: [],
    assertionFailures: [],
    skippedAfter: after,
  };
}

export function reproducesOriginal(
  job: ReExecJobInput,
  suites: ReExecJobResult["suites"],
  staticFailure: ReExecJobResult["staticFailure"],
): boolean | null {
  if (staticFailure) return !job.originalOutcome.pass;
  if (!suites.og) return null;
  return (
    suites.og.pass === job.originalOutcome.pass &&
    suites.og.numPassed === job.originalOutcome.numPassed &&
    suites.og.numFailed === job.originalOutcome.numFailed
  );
}

function readTask(inputRoot: string, runId: number): MigrationTaskManifest {
  const file = path.join(inputRoot, "jobs", String(runId), "task.json");
  if (!fs.existsSync(file)) throw new Error(`Task-Manifest fehlt: ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as MigrationTaskManifest;
}

function isFrameworkTask(task: MigrationTaskManifest): boolean {
  return task.qualification.kind === "freeze";
}

function assertAllowed(
  task: MigrationTaskManifest,
  relative: string,
  workspace: string,
  renamedFrom: ReadonlyMap<string, string>,
  foreignDataset: boolean,
): void {
  if (task.allowedFiles.includes(relative)) return;
  if (task.response.allowAdditionalStyleFiles && STYLE_FILE.test(relative)) return;
  if (renamedFrom.has(relative)) return;
  if (task.response.helperFiles === "on" && acceptableHelperFile(workspace, relative, new Set())) {
    return;
  }
  throw new Error(
    foreignDataset
      ? `Modelldatei ${relative} steht nicht in allowedFiles des Datensatz-Images`
      : `Modelldatei ${relative} steht nicht in allowedFiles`,
  );
}

/**
 * Der Store hält den Endstand des Messlaufs: eine dort nach `.tsx` umbenannte Zieldatei liegt nur
 * noch unter dem neuen Pfad, der Stub des Layers aber weiter unter dem alten. Abbildung neu → alt.
 */
export function storedJsxRenames(
  task: MigrationTaskManifest,
  modelFiles: ReadonlyArray<{ path: string }>,
): Map<string, string> {
  const renamedFrom = new Map<string, string>();
  if (task.response.jsxExtensionRename !== "on" || task.objective.target.name !== "react") {
    return renamedFrom;
  }
  const stored = new Set(modelFiles.map((file) => file.path));
  for (const file of stored) {
    if (!file.endsWith(".tsx") || task.allowedFiles.includes(file)) continue;
    const from = file.replace(/\.tsx$/, ".ts");
    if (task.allowedFiles.includes(from) && !stored.has(from)) renamedFrom.set(file, from);
  }
  return renamedFrom;
}

/**
 * Manchen Dependency-Layern fehlt der Coverage-Provider des Runners (etwa `@vitest/coverage-v8`),
 * und der Container hat kein Netz. Ein optionales `coverage-deps/` im Job-Eingabeverzeichnis
 * spiegelt Workspace-relative Pfade und wird ergänzend eingespielt; vorhandene Dateien bleiben
 * unangetastet, eine Kollision bricht den Job ab.
 */
export function installCoverageDependencies(jobInput: string, workspace: string): string[] {
  const root = path.join(jobInput, "coverage-deps");
  if (!fs.existsSync(root)) return [];
  const installed: string[] = [];
  const visit = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`Coverage-Abhängigkeit ist ein Symlink: ${child}`);
      const target = resolveWithin(workspace, child, "Coverage-Abhängigkeit");
      if (entry.isDirectory() && fs.existsSync(target)) {
        visit(child);
        continue;
      }
      if (fs.existsSync(target)) {
        throw new Error(`Coverage-Abhängigkeit überschreibt vorhandene Datei: ${child}`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(root, child), target, { recursive: true });
      installed.push(child.split(path.sep).join("/"));
    }
  };
  visit("");
  return installed.sort();
}

interface LayerContext {
  bundleRoot: string;
  datasetRoot: string;
  manifest: DatasetBundleManifest;
  ensureLayer: ReExecDependencies["ensureLayer"];
  compileFramework: ReExecDependencies["compileFramework"];
  pending: Map<string, Promise<string>>;
  rebuilt: Map<string, MigrationTaskManifest>;
}

/**
 * Der Framework-Layer liegt nicht fertig im Datensatz: der Messpfad baut ihn beim Kompilieren des
 * Plans aus dem versiegelten Bündel, samt der Initialisierungsdateien. Derselbe Compiler läuft
 * hier erneut, je Task einmal.
 */
function rebuildFrameworkTask(
  context: LayerContext,
  task: MigrationTaskManifest,
): MigrationTaskManifest {
  const known = context.rebuilt.get(task.taskId);
  if (known) return known;
  const sealId = String(task.provenance.sealId);
  const seal = context.manifest.seals.find((entry) => entry.sealId === sealId);
  if (!seal) throw new Error(`Datensatz kennt kein versiegeltes Bündel für ${sealId}`);
  // Der Compiler überschreibt nichts; ein Rest aus einem früheren Lauf im selben
  // Arbeitsverzeichnis (etwa beim Fortsetzen) wird deshalb neu gebaut.
  for (const rest of [
    path.dirname(task.workspace.layerPath),
    ...FRAMEWORK_BUNDLE_PARTS.map((part) => path.join(part, task.taskId)),
    path.join("qualification", `${task.taskId}.json`),
  ]) {
    fs.rmSync(resolveWithin(context.bundleRoot, rest, "Bündel-Rest"), {
      recursive: true,
      force: true,
    });
  }
  const compiled = context.compileFramework({
    sealedDir: resolveInside(context.datasetRoot, seal.path, "Datensatz-Bundle"),
    bundleRoot: context.bundleRoot,
    ...(task.workspace.environmentStubs !== undefined || task.response.environmentStubs === "prompt"
      ? {
          environmentStubs: "prompt" as const,
          installedPackages: "prompt" as const,
          // The compiler requires the placeholder for this factor; the rebuilt prompt is unused here.
          promptTemplate: {
            ...FRAMEWORK_MIGRATION_PROMPT_TEMPLATE,
            initial: `{{INSTALLED_PACKAGES_BLOCK}}${FRAMEWORK_MIGRATION_PROMPT_TEMPLATE.initial}`,
          },
        }
      : {}),
  });
  const rebuilt = JSON.parse(
    fs.readFileSync(path.join(context.bundleRoot, compiled.taskPath), "utf8"),
  ) as MigrationTaskManifest;
  context.rebuilt.set(task.taskId, rebuilt);
  return rebuilt;
}

/** `workspace` und `qualification` müssen dem Manifest des Messlaufs entsprechen. */
function frameworkWorkspaceLayer(context: LayerContext, task: MigrationTaskManifest): string {
  const rebuilt = rebuildFrameworkTask(context, task);
  for (const field of ["workspace", "qualification"] as const) {
    if (stableJsonSha256(rebuilt[field]) !== stableJsonSha256(task[field])) {
      throw new Error(`${task.taskId}: ${field} des neu gebauten Layers weicht vom Messlauf ab`);
    }
  }
  return rebuilt.workspace.layerPath;
}

/**
 * Task-Manifest für einen Lauf auf fremder Datensatzfassung: alles, was aus dem Seal stammt, kommt
 * aus dem Image. Die Experimentfaktoren im `response` kennt das Seal nicht; sie bleiben die des
 * Laufs, damit die Wertung (etwa `typecheckScope`) dieselbe ist.
 */
export function foreignDatasetTask(
  run: MigrationTaskManifest,
  rebuilt: MigrationTaskManifest,
): MigrationTaskManifest {
  return { ...rebuilt, response: { ...run.response, ...rebuilt.response } };
}

/**
 * Verglichen wird nur, was die Task-Manifeste tragen. Ein inhaltlich geändertes Gerüst bei
 * gleichem Lockfile und gleichen Pfaden bleibt deshalb unsichtbar; Testinhalte sind über die
 * eingefrorenen Hashes der geschützten Dateien erfasst.
 */
export function datasetMismatch(
  run: MigrationTaskManifest,
  rebuilt: MigrationTaskManifest,
  bundles: { runBundleSha256: string; imageBundleSha256: string },
): ReExecDatasetMismatch {
  const workspaceView = (task: MigrationTaskManifest): unknown => ({
    workspace: task.workspace,
    allowedFiles: task.allowedFiles,
    importRewrite: task.response.importRewrite,
  });
  const testsView = (task: MigrationTaskManifest): unknown => ({
    tests: task.tests,
    protectedFiles: task.qualification.protectedFiles,
  });
  return {
    ...bundles,
    workspaceChanged:
      stableJsonSha256(workspaceView(run)) !== stableJsonSha256(workspaceView(rebuilt)),
    testsChanged: stableJsonSha256(testsView(run)) !== stableJsonSha256(testsView(rebuilt)),
  };
}

function ensureWorkspaceLayer(context: LayerContext, task: MigrationTaskManifest): Promise<string> {
  if (isFrameworkTask(task)) {
    const key = `seal:${task.taskId}`;
    const known = context.pending.get(key);
    if (known) return known;
    const build = (async () => frameworkWorkspaceLayer(context, task))();
    context.pending.set(key, build);
    return build;
  }
  const repo = String(task.provenance.repo);
  const afterSha = String(task.provenance.afterSha);
  const key = `${repo}@${afterSha}`;
  const known = context.pending.get(key);
  if (known) return known;
  const build = (async () => {
    const workspace = context.manifest.workspaces.find(
      (entry) => entry.repo === repo && entry.afterSha === afterSha,
    );
    if (!workspace) throw new Error(`Datensatz kennt keinen Workspace für ${key}`);
    const relative = context.ensureLayer({
      bundleRoot: context.bundleRoot,
      afterDir: path.join(context.datasetRoot, workspace.afterPath),
      repo,
      afterSha,
    });
    if (relative !== task.workspace.layerPath) {
      throw new Error(`Workspace-Layer weicht ab: ${relative} != ${task.workspace.layerPath}`);
    }
    return relative;
  })();
  context.pending.set(key, build);
  return build;
}

async function executeJob(options: {
  job: ReExecJobInput;
  task: MigrationTaskManifest;
  inputRoot: string;
  outputRoot: string;
  workRoot: string;
  dependencyRoot: string;
  layers: LayerContext;
  dependencies: ReExecDependencies;
  keepWork: boolean;
  reference: boolean;
  coverage: boolean;
  suiteTimeoutMs: number | null;
  maxHeapMb: number;
  suiteMode: ReExecSuiteMode;
  datasetMismatch: ReExecDatasetMismatch | null;
  ogCache: { root: string; key: string; storedAt: string } | null;
}): Promise<ReExecJobResult> {
  const { job, task, dependencies } = options;
  const startedMs = Date.now();
  const jobWork = path.join(options.workRoot, "jobs", String(job.runId));
  const workspace = path.join(jobWork, "tree");
  const jobOutput = path.join(options.outputRoot, "jobs", String(job.runId));
  const jobInput = path.join(options.inputRoot, "jobs", String(job.runId));
  fs.mkdirSync(jobOutput, { recursive: true });
  try {
    const framework = isFrameworkTask(task);
    if (framework && options.reference) {
      throw new Error(
        "Referenzmodus gibt es nur im Versions-Strang: der Framework-Layer trägt Stubs statt einer Referenz",
      );
    }
    const layerPath = await ensureWorkspaceLayer(options.layers, task);
    await prepareJobWorkspace({
      layer: path.join(options.layers.bundleRoot, layerPath),
      workspace,
      jobWork,
      dependencyRoot: options.dependencyRoot,
      dependencyKey: task.workspace.dependencyKey,
      attachDependency: dependencies.attachDependency,
    });

    // Nur im Framework-Strang: dort trägt die Initialisierung das Zielgerüst. Im Versions-Strang
    // ist sie die Before-Fassung der Entry-Datei, die die Modelldatei ohnehin ersetzt.
    const initialized = framework
      ? task.workspace.initialization.map((entry) => entry.targetPath)
      : [];
    if (framework) {
      initializeWorkspace(options.layers.bundleRoot, workspace, task);
      if (task.response.importExtensionRewrite === "on") {
        normalizeWorkspaceImports(
          workspace,
          initialized,
          new Set([
            ...(task.response.importRewrite?.modulePaths ?? []),
            ...task.allowedFiles,
            ...task.tests.files,
          ]),
          task.objective.target.name,
        );
      }
    }

    // Die Modelldateien sind der bewertete Endstand des Messlaufs, Import-Umschreibung und
    // JSX-Umbenennung also schon enthalten; nachzuholen sind nur deren Spuren außerhalb davon.
    const renamedFrom = framework
      ? storedJsxRenames(task, job.modelFiles)
      : new Map<string, string>();
    const renamedAway = new Set(renamedFrom.values());
    for (const file of options.reference ? [] : job.modelFiles) {
      assertAllowed(task, file.path, workspace, renamedFrom, options.datasetMismatch !== null);
      const source = resolveWithin(path.join(jobInput, "files"), file.path, "Modelldatei");
      if (!writeInto(workspace, file.path, fs.readFileSync(source, "utf8"))) {
        throw new Error(`Modelldatei verlässt den Arbeitsbaum: ${file.path}`);
      }
    }
    for (const from of renamedAway) {
      fs.rmSync(resolveWithin(workspace, from, "JSX-Umbenennung"), { force: true });
    }
    followJsxRenames({
      workspace,
      renames: [...renamedFrom].map(([to, from]) => ({ from, to })),
      importers: initialized,
    });
    const solutionFiles = [
      ...task.allowedFiles.filter((file) => !renamedAway.has(file)),
      ...job.modelFiles.map((file) => file.path),
    ];

    const intact = protectedFilesIntact(workspace, task);
    const coverageDependencies = options.coverage
      ? installCoverageDependencies(jobInput, workspace)
      : [];

    // Die statische Prüfung läuft vor dem Einspielen der Zusatztests: ein Typfehler, der allein
    // in einem Zusatztest liegt, würde sonst og und syn gemeinsam kippen.
    const staticFailure = await runStaticChecks({
      task,
      workspace,
      jobWork,
      solutionFiles,
      preScript: dependencies.preScript,
      sweep: dependencies.sweep,
    });

    for (const file of job.extraTests) {
      const source = resolveWithin(path.join(jobInput, "extra-tests"), file.path, "Zusatztest");
      const target = resolveWithin(workspace, file.path, "Zusatztest");
      if (fs.existsSync(target))
        throw new Error(`Zusatztest überschreibt vorhandene Datei: ${file.path}`);
      if (!writeInto(workspace, file.path, fs.readFileSync(source, "utf8"))) {
        throw new Error(`Zusatztest verlässt den Arbeitsbaum: ${file.path}`);
      }
    }

    const suites: ReExecJobResult["suites"] = { og: null, syn: null, all: null };
    let synthOnlyFailure = false;
    if (!staticFailure) {
      const plan = task.tests.plan as never;
      const extraPaths = job.extraTests.map((file) => file.path);
      const coverageFiles = options.coverage ? coverageTargets(task) : undefined;
      const execute = async (name: string, files: string[]): Promise<ReExecSuiteOutcome> => {
        const run = await dependencies.runScoped(
          workspace,
          plan,
          files,
          options.suiteTimeoutMs ?? task.tests.timeoutMs,
          task.tests.packageRoot,
          coverageFiles,
          undefined,
          { maxHeapMb: options.maxHeapMb, noDumps: true },
        );
        dependencies.sweep(jobWork);
        fs.writeFileSync(path.join(jobOutput, `${name}.stderr.txt`), run.stderr ?? "");
        const outcome = suiteOutcome(run);
        return coverageFiles
          ? { ...outcome, coverage: suiteCoverage(run, workspace, coverageFiles) }
          : outcome;
      };
      // Sonst läge neben dem Ergebnis die Ausgabe eines früheren Durchgangs.
      const dropOutput = (name: string) =>
        fs.rmSync(path.join(jobOutput, `${name}.stderr.txt`), { force: true });
      const runOg = async (): Promise<ReExecSuiteOutcome> => {
        const cachedOg = options.ogCache
          ? readCachedOg(options.ogCache.root, options.ogCache.key)
          : null;
        if (cachedOg) {
          dropOutput("og");
          return cachedOg;
        }
        const og = await execute("og", task.tests.files);
        if (options.ogCache) {
          writeCachedOg(options.ogCache.root, options.ogCache.key, {
            runId: job.runId,
            taskId: job.taskId,
            storedAt: options.ogCache.storedAt,
            og,
          });
        }
        return og;
      };
      if (options.suiteMode === "lazy" && extraPaths.length) {
        // The original tests passed in the measurement run; they only decide a run whose
        // additional tests fail (lost vs. original not reproduced).
        suites.syn = await execute("syn", extraPaths);
        dropOutput("all");
        if (suites.syn.pass || reExecSuiteHitLimit(suites.syn)) {
          dropOutput("og");
        } else {
          suites.og = await runOg();
          synthOnlyFailure = suites.og.pass;
        }
      } else if (extraPaths.length) {
        suites.og = await runOg();
        suites.syn = await execute("syn", extraPaths);
        const synHitLimit = reExecSuiteHitLimit(suites.syn);
        suites.all = synHitLimit
          ? skippedSuiteOutcome("syn", suites.syn)
          : await execute("all", [...task.tests.files, ...extraPaths]);
        synthOnlyFailure = suites.og.pass && !suites.syn.pass && !synHitLimit;
      } else {
        // Ohne Zusatztests ist `all` definitionsgemäß `og`; ein zweiter Lauf kostete nur Zeit.
        suites.og = await runOg();
        suites.all = suites.og;
      }
    }

    return {
      runId: job.runId,
      recordSha256: job.recordSha256,
      taskId: job.taskId,
      modelFiles: job.modelFiles,
      extraTests: job.extraTests,
      originalOutcome: job.originalOutcome,
      protectedFilesIntact: intact,
      staticFailure,
      suites,
      synthOnlyFailure,
      reproducesOriginal: reproducesOriginal(job, suites, staticFailure),
      ...(options.coverage ? { coverageDependencies } : {}),
      ...(options.datasetMismatch ? { datasetMismatch: options.datasetMismatch } : {}),
      durationMs: Date.now() - startedMs,
    };
  } finally {
    dependencies.sweep(jobWork);
    if (!options.keepWork) fs.rmSync(jobWork, { recursive: true, force: true });
  }
}

export async function runReExec(options: ReExecOptions): Promise<number> {
  const dependencies = { ...DEFAULT_RE_EXEC_DEPENDENCIES, ...options.dependencies };
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const startedMs = Date.now();
  const suiteTimeoutMs = options.suiteTimeoutMs ?? null;
  const maxHeapMb = options.maxHeapMb ?? RE_EXEC_MAX_HEAP_MB_DEFAULT;
  for (const [name, value] of Object.entries({ suiteTimeoutMs, maxHeapMb })) {
    if (value !== null && !(Number.isInteger(value) && value > 0)) {
      throw new Error(`${name} muss eine positive ganze Zahl sein: ${String(value)}`);
    }
  }
  const inputRoot = path.resolve(options.inputRoot);
  const outputRoot = path.resolve(options.outputRoot);
  const workRoot = path.resolve(options.workRoot);
  fs.mkdirSync(outputRoot, { recursive: true });
  fs.mkdirSync(workRoot, { recursive: true });

  const inputFile = path.join(inputRoot, "re-exec-input.json");
  if (!fs.existsSync(inputFile)) throw new Error(`Re-Exec-Eingabe fehlt: ${inputFile}`);
  const input = JSON.parse(fs.readFileSync(inputFile, "utf8")) as ReExecInput;
  assertReExecInput(input);

  const datasetRoot = path.resolve(options.datasetRoot);
  const manifest = verifyDatasetBundle(datasetRoot);
  const tasks = new Map<number, MigrationTaskManifest>();
  const mismatches = new Map<number, ReExecDatasetMismatch>();
  const jobs: ReExecJobInput[] = [];
  const errors: Array<{ runId: number; error: string }> = [];
  const layers: LayerContext = {
    bundleRoot: path.join(workRoot, "bundle"),
    datasetRoot,
    manifest,
    ensureLayer: dependencies.ensureLayer,
    compileFramework: dependencies.compileFramework,
    pending: new Map(),
    rebuilt: new Map(),
  };
  const runtimeEnvironment = modelFreeRuntimeEnvironment(outputRoot, workRoot);
  // Bei fremder Datensatzfassung entsteht das Task-Manifest schon hier: der Dependency-Key des
  // Images muss vor dem Entpacken der vorgewärmten Stores feststehen.
  await withProcessEnvironment(runtimeEnvironment, async () => {
    for (const job of input.jobs) {
      try {
        const foreign = job.datasetBundleSha256 !== manifest.datasetBundleSha256;
        if (foreign && !options.allowDatasetMismatch) {
          throw new Error(
            `Datensatz passt nicht: ${job.datasetBundleSha256} != ${manifest.datasetBundleSha256}`,
          );
        }
        const task = readTask(inputRoot, job.runId);
        if (foreign) {
          if (!isFrameworkTask(task)) {
            throw new Error(
              `Datensatz passt nicht: ${job.datasetBundleSha256} != ${manifest.datasetBundleSha256} (--allow-dataset-mismatch gilt nur für Framework-Tasks)`,
            );
          }
          const rebuilt = rebuildFrameworkTask(layers, task);
          mismatches.set(
            job.runId,
            datasetMismatch(task, rebuilt, {
              runBundleSha256: job.datasetBundleSha256,
              imageBundleSha256: manifest.datasetBundleSha256,
            }),
          );
          tasks.set(job.runId, foreignDatasetTask(task, rebuilt));
        } else {
          tasks.set(job.runId, task);
        }
        jobs.push(job);
      } catch (error) {
        errors.push({ runId: job.runId, error: (error as Error).message });
      }
    }
  });

  const dependencyRoot = env.MIGRATION_DEPENDENCY_ROOT;
  if (!dependencyRoot) throw new Error("MIGRATION_DEPENDENCY_ROOT fehlt für einen Re-Exec-Lauf");
  await dependencies.prewarm(env, {
    dependencyKeys: [...new Set([...tasks.values()].map((task) => task.workspace.dependencyKey))],
  });

  const mode = options.reference ? "reference" : "runs";
  const coverage = options.coverage ?? false;
  const suiteMode = options.suiteMode ?? "full";
  if (!RE_EXEC_SUITE_MODES.includes(suiteMode)) {
    throw new Error(
      `suiteMode must be one of ${RE_EXEC_SUITE_MODES.join(", ")}: ${String(suiteMode)}`,
    );
  }
  if (suiteMode === "lazy" && coverage) {
    throw new Error("--suites=lazy cannot be combined with --coverage: coverage needs every suite");
  }
  // Der Inhalt von `coverage-deps/` geht in keinen Schlüssel ein.
  const ogCacheRoot = options.ogCacheRoot && !coverage ? path.resolve(options.ogCacheRoot) : null;
  if (options.resume || ogCacheRoot) {
    assertHarnessStateKnown(harnessState(env), options.resume ? "--resume" : "--og-cache");
  }
  if (ogCacheRoot) fs.mkdirSync(ogCacheRoot, { recursive: true });
  const progress = options.progress ?? ((line: string) => void process.stderr.write(`${line}\n`));

  const results: ReExecJobResult[] = [];
  const pending: Array<{ job: ReExecJobInput; keys: ReExecKeys }> = [];
  let resumed = 0;
  for (const failure of errors) progress(`[re-exec] lauf=${failure.runId} FEHLER ${failure.error}`);
  for (const job of jobs) {
    try {
      const keys = reExecKeys({
        job,
        task: tasks.get(job.runId)!,
        jobInput: path.join(inputRoot, "jobs", String(job.runId)),
        imageBundleSha256: manifest.datasetBundleSha256,
        harness: harnessState(env),
        limits: { suiteTimeoutMs, maxHeapMb },
        mode,
        coverage,
        suiteMode,
      });
      const known = options.resume ? readJobResult(outputRoot, job.runId, keys.jobKey) : null;
      if (known) {
        results.push(known);
        resumed += 1;
        continue;
      }
      // Ein Rest aus einem früheren Durchgang darf nicht als Ergebnis dieses Durchgangs stehen bleiben.
      fs.rmSync(jobResultFile(outputRoot, job.runId), { force: true });
      // Ein abgebrochener Durchgang hinterlässt den Arbeitsbaum seiner laufenden Jobs.
      if (options.resume) {
        fs.rmSync(path.join(workRoot, "jobs", String(job.runId)), { recursive: true, force: true });
      }
      pending.push({ job, keys });
    } catch (error) {
      const message = (error as Error).message;
      errors.push({ runId: job.runId, error: message });
      progress(`[re-exec] lauf=${job.runId} FEHLER ${message}`);
    }
  }
  const total = input.jobs.length;
  let done = total - pending.length;
  let ogFromCache = 0;
  let ogSkipped = 0;
  if (resumed) progress(`[re-exec] ${resumed}/${total} durch Resume übersprungen`);

  const failedBefore = errors.length;
  await withProcessEnvironment(runtimeEnvironment, () =>
    runPool(pending, options.concurrency ?? 4, async ({ job, keys }) => {
      try {
        const result = await executeJob({
          job,
          task: tasks.get(job.runId)!,
          inputRoot,
          outputRoot,
          workRoot,
          dependencyRoot,
          layers,
          dependencies,
          keepWork: options.keepWork ?? false,
          reference: options.reference ?? false,
          coverage,
          suiteTimeoutMs,
          maxHeapMb,
          suiteMode,
          datasetMismatch: mismatches.get(job.runId) ?? null,
          ogCache: ogCacheRoot
            ? { root: ogCacheRoot, key: keys.ogKey, storedAt: now().toISOString() }
            : null,
        });
        writeJobResult(outputRoot, keys.jobKey, result);
        results.push(result);
        if (result.suites.og?.reusedFrom) ogFromCache += 1;
        if (!result.suites.og && !result.staticFailure) ogSkipped += 1;
        progress(progressLine(++done, total, result));
      } catch (error) {
        const message = (error as Error).message;
        errors.push({ runId: job.runId, error: message });
        progress(`[re-exec] ${++done}/${total} lauf=${job.runId} FEHLER ${message}`);
      }
    }),
  );
  const summary: ReExecRunSummary = {
    executed: pending.length - (errors.length - failedBefore),
    resumed,
    ogFromCache,
    ogSkipped,
    errors: errors.length,
    durationMs: Date.now() - startedMs,
  };
  progress(
    `[re-exec] fertig: ${summary.executed} ausgeführt, ${summary.resumed} durch Resume übersprungen, ` +
      `${summary.ogFromCache}× og aus Cache, ` +
      (suiteMode === "lazy" ? `${ogSkipped}× og nicht nötig, ` : "") +
      `${summary.errors} Fehler, ` +
      `${(summary.durationMs / 1000).toFixed(1)}s`,
  );

  results.sort((left, right) => left.runId - right.runId);
  errors.sort((left, right) => left.runId - right.runId);
  const output: ReExecResults = {
    schemaVersion: RE_EXEC_RESULTS_SCHEMA,
    executedAt: now().toISOString(),
    durationMs: summary.durationMs,
    harnessGitSha: env.HARNESS_GIT_SHA ?? "",
    harnessSourceDirty: env.HARNESS_SOURCE_DIRTY ?? "",
    containerized: fs.existsSync("/.dockerenv"),
    inputSha256: input.inputSha256,
    datasetId: manifest.datasetId,
    datasetBundleSha256: manifest.datasetBundleSha256,
    mode,
    suiteMode,
    coverage,
    ...(options.allowDatasetMismatch ? { datasetMismatchAllowed: true } : {}),
    limits: { suiteTimeoutMs, maxHeapMb },
    summary,
    jobs: results,
    errors,
  };
  writeJsonAtomic(path.join(outputRoot, "re-exec-results.json"), output);
  return errors.length ? 2 : 0;
}
