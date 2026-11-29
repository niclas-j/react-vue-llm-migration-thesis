/**
 * Installierte Arbeitskopie des Quell-Repositories am Pin eines Seals. Der gepinnte Checkout wird
 * nie verändert: geprüft (HEAD, Datei-Hashes), kopiert und erst in der Kopie installiert.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { sha256Bytes } from "../../experiment-core/src/fs.js";
import {
  detectRunner,
  ensureInstalled,
  installRoot,
  localBin,
  pinnedNodeRuntime,
  repoRuntimeEnv,
  selectNodeRuntime,
  testRunLocation,
  vitestConfigFiles,
  type Runner,
} from "../../extractor/src/pm.js";
import {
  runSourceTests,
  type SourceTestRun,
  type SourceTestRunOptions,
} from "../../extractor/src/source-test-run.js";
import type { FrameworkSynthTask } from "./framework-dataset.js";

export interface SourceWorkspace {
  key: string;
  workDir: string;
  repoDir: string;
  packageDir: string;
  runner: Runner;
  installMs: number;
  lockfiles: WorkspaceLockfiles;
  /** Node-Major, unter der getestet wird: die der Qualifikation; `null` = abgeleitet. */
  nodeMajor: number | null;
  /** Node-Major der Qualifikation, wenn die Läufe auf die des Repositories ausgewichen sind. */
  nodeFallbackFrom: number | null;
  /** Node-Major der Installation, wenn sie unter der der Qualifikation gescheitert ist. */
  installNodeMajor: number | null;
  /** Aus dem Submodul-Stand des Pins nachgeladene Verzeichnisse. */
  submodules: string[];
  /** Läufe schließen Vitest-Projekte im Browser-Mode nicht aus; der Baseline-Lauf legt das fest. */
  browserProjects: boolean;
  /** Node-Major, die das Repository selbst vorgibt (.nvmrc, CI, engines); `null` ohne Angabe. */
  repositoryNodeMajor(): number | null;
  /** Lädt die Playwright-Browser der Runner-Konfiguration; `false`, wenn das nicht gelingt. */
  prepareBrowsers(): boolean;
  run(
    files: string[],
    timeoutSec: number,
    options?: Omit<
      SourceTestRunOptions,
      "reportRoot" | "nodeMajor" | "includeBrowserProjects" | "jestNoCache"
    >,
  ): SourceTestRun;
}

export interface SourceWorkspaceOptions {
  checkoutRoot: string;
  workRoot: string;
}

const active = new Map<string, SourceWorkspace>();

export function workspaceKey(task: Pick<FrameworkSynthTask, "repo" | "repoCommit">): string {
  return `${task.repo}-${task.repoCommit.slice(0, 12)}`;
}

/** Liest den ausgecheckten Commit ohne git-Aufruf (abgelöster HEAD, lose oder gepackte Ref). */
export function readCheckoutHead(checkoutDir: string): string {
  const gitDir = path.join(checkoutDir, ".git");
  const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref:")) return head;
  const ref = head.slice(4).trim();
  const loose = path.join(gitDir, ref);
  if (fs.existsSync(loose)) return fs.readFileSync(loose, "utf8").trim();
  const packed = path.join(gitDir, "packed-refs");
  if (fs.existsSync(packed)) {
    for (const line of fs.readFileSync(packed, "utf8").split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref) return sha;
    }
  }
  throw new Error(
    `HEAD-Ref nicht auflösbar: ${ref} (Checkout ohne ausgecheckten Commit, unvollständig angelegt)`,
  );
}

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
]);

export function isLockfile(relativePath: string): boolean {
  return LOCKFILE_NAMES.has(path.posix.basename(relativePath));
}

export interface SealedFileHash {
  path: string;
  sha256: string;
}

/** Pfade der Submodule laut `.gitmodules`, relativ zur Repository-Wurzel. */
export function submodulePaths(checkoutDir: string): string[] {
  let text = "";
  try {
    text = fs.readFileSync(path.join(checkoutDir, ".gitmodules"), "utf8");
  } catch {
    return [];
  }
  return [...text.matchAll(/^\s*path\s*=\s*(.+)$/gm)].map((match) => match[1].trim());
}

function isEmptyDirectory(directory: string): boolean {
  try {
    return fs.readdirSync(directory).length === 0;
  } catch {
    return true;
  }
}

export interface CheckoutGaps {
  /** Lockdateien, die das Seal nennt, der Git-Stand aber nicht führt. */
  missingLockfiles: SealedFileHash[];
  /** Dateien in Submodulen, die der Checkout nicht ausgecheckt hat, je Submodul-Pfad. */
  submoduleFiles: Map<string, SealedFileHash[]>;
}

/**
 * Prüft HEAD und Datei-Hashes. Zwei Lücken sind kein Fehler: Lockdateien, die die Qualifikation
 * beim Installieren erzeugt und mitgehasht hat, und Dateien in einem leeren Submodul-Verzeichnis
 * (der Checkout wurde ohne Submodule angelegt, die Qualifikation hatte sie). Beide füllt erst die
 * Arbeitskopie. Alle anderen fehlenden oder abweichenden Dateien sind ein Fehler.
 */
export function checkoutGaps(checkoutDir: string, task: FrameworkSynthTask): CheckoutGaps {
  if (!fs.existsSync(checkoutDir)) throw new Error(`Quell-Checkout fehlt: ${checkoutDir}`);
  const head = readCheckoutHead(checkoutDir);
  if (head !== task.repoCommit) {
    throw new Error(`Checkout steht auf ${head}, erwartet ${task.repoCommit}`);
  }
  const emptySubmodules = submodulePaths(checkoutDir).filter((submodule) =>
    isEmptyDirectory(path.join(checkoutDir, submodule)),
  );
  const gaps: CheckoutGaps = { missingLockfiles: [], submoduleFiles: new Map() };
  for (const file of task.sourceFileHashes) {
    const full = path.join(checkoutDir, file.path);
    if (!fs.existsSync(full)) {
      const submodule = emptySubmodules.find((entry) => file.path.startsWith(`${entry}/`));
      if (submodule) {
        gaps.submoduleFiles.set(submodule, [...(gaps.submoduleFiles.get(submodule) ?? []), file]);
      } else if (isLockfile(file.path)) {
        gaps.missingLockfiles.push(file);
      } else {
        throw new Error(`Quelldatei fehlt im Checkout: ${file.path}`);
      }
      continue;
    }
    if (sha256Bytes(fs.readFileSync(full)) !== file.sha256) {
      throw new Error(`Quelldatei weicht vom Seal ab: ${file.path}`);
    }
  }
  return gaps;
}

/** Wie `checkoutGaps`, aber ohne Submodul-Lücken: fehlende Lockdateien, sonst Fehler. */
export function verifyCheckout(checkoutDir: string, task: FrameworkSynthTask): SealedFileHash[] {
  const gaps = checkoutGaps(checkoutDir, task);
  for (const files of gaps.submoduleFiles.values()) {
    throw new Error(`Quelldatei fehlt im Checkout: ${files[0].path}`);
  }
  return gaps.missingLockfiles;
}

function git(cwd: string, args: string[], timeoutMs = 300_000) {
  return spawnSync("git", args, { cwd, encoding: "utf8", timeout: timeoutMs });
}

/** Commit, auf den der Pin das Submodul festlegt (Gitlink im Baum von HEAD). */
export function submoduleCommit(checkoutDir: string, submodule: string): string {
  const tree = git(checkoutDir, ["ls-tree", "HEAD", "--", submodule]);
  const match = /^160000 commit ([0-9a-f]{40})\t/m.exec(tree.stdout ?? "");
  if (!match) throw new Error(`Submodul-Commit nicht lesbar: ${submodule}`);
  return match[1];
}

export function submoduleUrl(checkoutDir: string, submodule: string): string {
  const text = fs.readFileSync(path.join(checkoutDir, ".gitmodules"), "utf8");
  for (const section of text.split(/^\[submodule /m)) {
    if (new RegExp(`^\\s*path\\s*=\\s*${escapeRegExp(submodule)}\\s*$`, "m").test(section)) {
      const url = /^\s*url\s*=\s*(\S+)\s*$/m.exec(section)?.[1];
      if (url && /^(https?|git|ssh):\/\//.test(url)) return url;
    }
  }
  throw new Error(`Submodul-URL nicht lesbar: ${submodule}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Leere Submodul-Verzeichnisse, aus denen das Seal keine Datei nennt. Die Qualifikation hatte alle
 * Submodule (`submodule update --init --recursive`); die Runner-Konfiguration kann eines laden,
 * ohne dass eine Datei daraus zur Closure gehört.
 */
export function unsealedEmptySubmodules(checkoutDir: string, sealed: Iterable<string>): string[] {
  const known = new Set(sealed);
  return submodulePaths(checkoutDir).filter(
    (submodule) => !known.has(submodule) && isEmptyDirectory(path.join(checkoutDir, submodule)),
  );
}

/**
 * Lädt Submodule ohne Seal-Dateien am Stand des Pins nach. Ein Ladefehler bricht nicht ab: braucht
 * die Suite das Submodul doch, zeigt es die Baseline. Liefert die geladenen Pfade.
 */
export function materializeUnsealedSubmodules(
  checkoutDir: string,
  repoDir: string,
  submodules: string[],
  load: (submodule: string) => void = (submodule) => {
    materializeSubmodules(checkoutDir, repoDir, new Map([[submodule, []]]));
  },
): string[] {
  const loaded: string[] = [];
  for (const submodule of submodules) {
    try {
      load(submodule);
      loaded.push(submodule);
    } catch {
      const target = path.join(repoDir, submodule);
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(target, { recursive: true });
    }
  }
  return loaded;
}

const PLAYWRIGHT_BROWSERS = ["chromium", "firefox", "webkit"];

/** Browser, die eine Runner-Konfiguration nennt (Kommentare zählen nicht); ohne Nennung Chromium. */
export function playwrightBrowserNames(configTexts: string[]): string[] {
  const code = configTexts
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const named = PLAYWRIGHT_BROWSERS.filter((browser) => new RegExp(`\\b${browser}\\b`).test(code));
  return named.length ? named : ["chromium"];
}

/**
 * Lädt die Browser über das Playwright des Repositories, damit Version und Browser-Build
 * zusammenpassen. Ohne lokal installiertes Playwright (anderer Provider) bleibt es beim Ausschluss.
 */
function installPlaywrightBrowsers(runDir: string, nodeMajor: number | null): boolean {
  const bin = localBin(runDir, "playwright");
  if (bin.cmd === "npx") return false;
  const texts = vitestConfigFiles(runDir).map((file) => fs.readFileSync(file, "utf8"));
  const result = spawnSync(bin.cmd, [...bin.prefix, "install", ...playwrightBrowserNames(texts)], {
    cwd: runDir,
    encoding: "utf8",
    timeout: 900_000,
    env: repoRuntimeEnv(runDir, { nodeMajor }),
  });
  return result.status === 0;
}

/**
 * Lädt die Submodule am Stand des Pins in die Arbeitskopie und prüft die Datei-Hashes des Seals.
 * Der Checkout bleibt unverändert.
 */
export function materializeSubmodules(
  checkoutDir: string,
  repoDir: string,
  submoduleFiles: Map<string, SealedFileHash[]>,
): string[] {
  for (const [submodule, files] of submoduleFiles) {
    const commit = submoduleCommit(checkoutDir, submodule);
    const url = submoduleUrl(checkoutDir, submodule);
    const target = path.join(repoDir, submodule);
    fs.mkdirSync(target, { recursive: true });
    const steps = [
      ["init", "-q"],
      ["fetch", "-q", "--depth", "1", url, commit],
      ["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"],
    ];
    for (const args of steps) {
      const result = git(target, args);
      if (result.status !== 0) {
        throw new Error(
          `Submodul ${submodule} am Commit ${commit} nicht ladbar (git ${args[0]}): ` +
            `${(result.stderr ?? "").trim().split("\n").at(-1) ?? ""}`,
        );
      }
    }
    // Ohne eigenes `.git`: die Paketmanager-Helfer suchen die Repository-Wurzel aufwärts.
    fs.rmSync(path.join(target, ".git"), { recursive: true, force: true });
    for (const file of files) {
      const full = path.join(repoDir, file.path);
      if (!fs.existsSync(full)) throw new Error(`Quelldatei fehlt im Submodul: ${file.path}`);
      if (sha256Bytes(fs.readFileSync(full)) !== file.sha256) {
        throw new Error(`Quelldatei weicht vom Seal ab: ${file.path}`);
      }
    }
  }
  return [...submoduleFiles.keys()];
}

/** Inhalt einer Lockdatei aus dem Seal: gleicher Dateiname und gleicher Hash, sonst `null`. */
export function sealedLockfileContent(sealDir: string, file: SealedFileHash): Buffer | null {
  const name = path.posix.basename(file.path);
  const pending = [sealDir];
  while (pending.length) {
    const directory = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") pending.push(full);
      } else if (entry.isFile() && entry.name === name) {
        const content = fs.readFileSync(full);
        if (sha256Bytes(content) === file.sha256) return content;
      }
    }
  }
  return null;
}

export interface WorkspaceLockfiles {
  /** Aus dem Seal in die Arbeitskopie geschrieben. */
  restored: string[];
  /** Weder im Checkout noch im Seal: die Installation lief ohne diese Lockdatei. */
  missing: string[];
}

/** Schreibt fehlende Lockdateien aus dem Seal in die Arbeitskopie, nie in den Checkout. */
export function restoreSealedLockfiles(
  repoDir: string,
  sealDir: string,
  missingLockfiles: SealedFileHash[],
): WorkspaceLockfiles {
  const result: WorkspaceLockfiles = { restored: [], missing: [] };
  for (const file of missingLockfiles) {
    const content = sealedLockfileContent(sealDir, file);
    if (!content) {
      result.missing.push(file.path);
      continue;
    }
    const full = path.join(repoDir, file.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    result.restored.push(file.path);
  }
  return result;
}

export function freeGigabytes(directory: string): number {
  let probe = path.resolve(directory);
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const stats = fs.statfsSync(probe);
  return (Number(stats.bavail) * Number(stats.bsize)) / 1024 ** 3;
}

function copyCheckout(checkoutDir: string, repoDir: string): void {
  const gitDir = path.join(checkoutDir, ".git");
  fs.cpSync(checkoutDir, repoDir, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => source !== gitDir,
  });
  // Die Paketmanager-Helfer suchen Install- und Bin-Wurzel aufwärts bis `.git`; ohne die Marke
  // liefen sie aus der Kopie heraus.
  const init = spawnSync("git", ["init", "-q"], { cwd: repoDir, stdio: "ignore" });
  if (init.status !== 0) {
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    return;
  }
  // Install-Skripte fragen den Stand ab (`git describe --always`); ohne Commit scheitern sie und
  // mit ihnen die Installation. Der Clone der Qualifikation hatte einen HEAD.
  spawnSync(
    "git",
    [
      "-c",
      "user.name=synthese",
      "-c",
      "user.email=synthese@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "--no-verify",
      "-m",
      "Arbeitskopie am Pin",
    ],
    { cwd: repoDir, stdio: "ignore" },
  );
}

/** Installierte Major-Version zu einer gewünschten. */
function installedMajor(major: number): number | null {
  return pinnedNodeRuntime(major).major;
}

/**
 * Installiert unter der Node-Version der Qualifikation. Das Seal belegt nur die Version des
 * Testlaufs; scheitert die Installation darunter (etwa am Build-Skript eines Werkzeugs, das eine
 * neuere Version verlangt), wird sie einmal unter der Version wiederholt, die das Repository
 * selbst vorgibt. Liefert die Version, unter der installiert wurde.
 */
export function installWithNodeFallback(options: {
  nodeMajor: number | null;
  repositoryNodeMajor: () => number | null;
  install: (nodeMajor: number | null) => void;
  reset: () => void;
  installedMajor?: (major: number) => number | null;
}): number | null {
  try {
    options.install(options.nodeMajor);
    return options.nodeMajor;
  } catch (error) {
    if (options.nodeMajor === null) throw error;
    const repository = options.repositoryNodeMajor();
    const same = (options.installedMajor ?? installedMajor)(options.nodeMajor);
    if (repository === null || repository === same) throw error;
    options.reset();
    try {
      options.install(repository);
    } catch {
      throw error;
    }
    return repository;
  }
}

export interface NodeSettledRun<R> {
  result: R;
  nodeMajor: number | null;
  /** Version der Qualifikation, wenn auf die des Repositories ausgewichen wurde. */
  fallbackFrom: number | null;
}

/**
 * Baseline unter der Node-Version der Qualifikation. Nur wenn das Seal dort keine grüne Suite
 * belegt und der Runner keinen einzigen Test ausführt, läuft sie einmal unter der Version, die das
 * Repository selbst vorgibt; grün muss sie dann dort sein. Rote Tests lösen nie einen Wechsel aus.
 */
export function baselineWithNodeFallback<R extends { numTests: number }>(options: {
  suiteGreen: boolean;
  nodeMajor: number | null;
  repositoryNodeMajor: () => number | null;
  run: (nodeMajor: number | null) => R;
  green: (result: R) => boolean;
  installedMajor?: (major: number) => number | null;
}): NodeSettledRun<R> {
  const first = options.run(options.nodeMajor);
  const unchanged = { result: first, nodeMajor: options.nodeMajor, fallbackFrom: null };
  if (options.suiteGreen || options.nodeMajor === null || first.numTests > 0) return unchanged;
  const repository = options.repositoryNodeMajor();
  const same = (options.installedMajor ?? installedMajor)(options.nodeMajor);
  if (repository === null || repository === same) return unchanged;
  const second = options.run(repository);
  if (!options.green(second)) return unchanged;
  return { result: second, nodeMajor: repository, fallbackFrom: options.nodeMajor };
}

/**
 * Tasks desselben Repositories am selben Commit teilen sich eine Kopie; der Aufrufer arbeitet sie
 * seriell ab und gibt die Kopie nach dem letzten Task frei.
 */
export function prepareSourceWorkspace(
  task: FrameworkSynthTask,
  options: SourceWorkspaceOptions,
): SourceWorkspace {
  const key = workspaceKey(task);
  const checkoutDir = path.join(options.checkoutRoot, key);
  const gaps = checkoutGaps(checkoutDir, task);
  const existing = active.get(key);
  if (existing) {
    // Die Kopie hat nur die Submodule, die frühere Tasks des Repositories gebraucht haben.
    const missing = new Map(
      [...gaps.submoduleFiles].filter(([submodule]) => !existing.submodules.includes(submodule)),
    );
    existing.submodules.push(
      ...materializeSubmodules(fs.realpathSync(checkoutDir), existing.repoDir, missing),
    );
    return existing;
  }

  const workDir = path.join(path.resolve(options.workRoot), key);
  const repoDir = path.join(workDir, "repo");
  const reportRoot = path.join(workDir, "reports");
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const packageDir = path.join(repoDir, task.packageRoot);
    const materialize = () => {
      fs.rmSync(repoDir, { recursive: true, force: true });
      copyCheckout(fs.realpathSync(checkoutDir), repoDir);
      const checkout = fs.realpathSync(checkoutDir);
      const sealed = materializeSubmodules(checkout, repoDir, gaps.submoduleFiles);
      // [DECISION] Auch Submodule ohne Seal-Datei werden nachgeladen: die Qualifikation hatte alle,
      // und eine Runner-Konfiguration, die ein leeres Submodul lädt, bricht vor dem ersten Test ab.
      const unsealed = materializeUnsealedSubmodules(
        checkout,
        repoDir,
        unsealedEmptySubmodules(checkout, sealed),
      );
      return {
        submodules: [...sealed, ...unsealed],
        lockfiles: restoreSealedLockfiles(repoDir, task.sealDir, gaps.missingLockfiles),
      };
    };
    const install = (major: number | null) => {
      ensureInstalled(packageDir, { nodeMajor: major });
      // Fährt die Konfiguration eines Verzeichnisses außerhalb der Install-Wurzel des Pakets die
      // Tests, braucht auch dieses seine Abhängigkeiten.
      const runDir = testRunLocation(packageDir).cwd;
      if (installRoot(runDir) !== installRoot(packageDir)) {
        ensureInstalled(runDir, { nodeMajor: major });
      }
    };
    const repositoryNodeMajor = () => selectNodeRuntime(packageDir).major;
    const nodeMajor = task.qualificationNodeMajor;
    const installStarted = Date.now();
    let copy = materialize();
    const installNodeMajor = installWithNodeFallback({
      nodeMajor,
      repositoryNodeMajor,
      install,
      reset: () => {
        copy = materialize();
      },
    });
    const installMs = Date.now() - installStarted;
    const runner = detectRunner(packageDir);
    let browsersReady: boolean | null = null;
    const workspace: SourceWorkspace = {
      key,
      workDir,
      repoDir,
      packageDir,
      runner,
      installMs,
      lockfiles: copy.lockfiles,
      nodeMajor,
      nodeFallbackFrom: null,
      installNodeMajor: installNodeMajor === nodeMajor ? null : installNodeMajor,
      submodules: copy.submodules,
      browserProjects: false,
      repositoryNodeMajor,
      prepareBrowsers: () => {
        browsersReady ??= installPlaywrightBrowsers(
          testRunLocation(packageDir).cwd,
          workspace.nodeMajor,
        );
        return browsersReady;
      },
      run: (files, timeoutSec, runOptions) =>
        runSourceTests(packageDir, runner, files, timeoutSec, {
          ...runOptions,
          reportRoot,
          nodeMajor: workspace.nodeMajor,
          includeBrowserProjects: workspace.browserProjects,
          // [DECISION] Jest läuft ohne Transform-Cache: mit Cache prüft ts-jest eine neue Datei,
          // ohne die Setup-Datei zu kennen, und meldet deren Matcher-Typen als Fehler. Das
          // Ergebnis hinge sonst davon ab, welche Läufe vorher den Cache gefüllt haben.
          jestNoCache: true,
        }),
    };
    active.set(key, workspace);
    return workspace;
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

export function releaseSourceWorkspace(workspace: SourceWorkspace): void {
  active.delete(workspace.key);
  fs.rmSync(workspace.workDir, { recursive: true, force: true });
}
