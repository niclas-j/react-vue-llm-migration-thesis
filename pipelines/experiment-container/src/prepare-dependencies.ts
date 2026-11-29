#!/usr/bin/env node
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  flag,
  hashFile,
  resolveInside,
  stableJsonSha256,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import {
  formatRegistryMirrorSummary,
  hasRegistryMirrorFindings,
  rewriteRegistryMirrors,
  type RegistryMirrorRepair,
} from "../../experiment-core/src/registry-mirrors.js";
import {
  managedPackageManagerCommand,
  nodeManagerPrefix,
  type RuntimePackageManager,
} from "../../version-harness/src/node-runtime.js";
import {
  lernaBootstrapScript,
  validationProcessEnvironment,
  workspaceBuildScript,
} from "../../version-harness/src/validation-environment.js";
import {
  nodeMajorOf,
  runWithEnvironmentRepairs,
  type EnvironmentRepairKind,
} from "../../version-harness/src/environment-repairs.js";
import { runCli, spawnInherit } from "./child-process.js";
import { reflinkDirectory } from "./copy-tree.js";
import { withCacheLock } from "./cache-lock.js";
import { materializeWorkspaceLinks } from "./workspace-links.js";

const DEPENDENCY_LOCK_STALE_MS = 3 * 60 * 60 * 1_000;

/**
 * Änderungen am Prepare-Rezept müssen installierte Caches und Deps-Images invalidieren,
 * obwohl die Deskriptoren unverändert bleiben. 1 = Install + Bootstrap,
 * 2 = zusätzlich Workspace-Root-Build, 3 = zusätzlich materialisierte Workspace-Symlinks.
 * Die Mirror-Reparatur hebt die Version bewusst nicht an: ohne Mirror-URLs ist sie ein No-op, mit
 * ihnen liefert die offizielle Registry dieselben, per Integritätshash geprüften Tarballs.
 */
export const PREPARE_RECIPE_VERSION = 3;

/**
 * Format des Archivs im Deps-Image (nur Tag-Hash, nicht die Install-Caches): 1 = Mehrstrom ohne
 * Hardlinks, 2 = ein Strom mit Hardlinks und Pool (scripts/pack-prewarmed-stores.sh).
 */
export const PREWARMED_ARCHIVE_VERSION = 2;

interface DependencyDescriptorV1 {
  schemaVersion: "migration-dependency-input-v1";
  key: string;
  mode: "install" | "snapshot";
  runtimeVersions: string[];
}

interface DependencyDescriptorV2 {
  schemaVersion: "migration-dependency-input-v2";
  key: string;
  mode: "snapshot";
  runtimeVersions: string[];
  archive: "tree.tar.gz";
  archiveSha256: string;
}

interface DependencyDescriptorV3 {
  schemaVersion: "migration-dependency-input-v3";
  key: string;
  mode: "locked-install";
  runtimeVersions: string[];
  workspaceLayerPath: string;
  packageManager: "pnpm" | "yarn" | "npm-ci";
  packageManagerRoot: string;
  lockfilePath: string;
  lockfileSha256: string;
  runtimeVersion: string;
  label?: string;
}

export type DependencyDescriptor =
  | DependencyDescriptorV1
  | DependencyDescriptorV2
  | DependencyDescriptorV3;

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_EXTRACTOR = fileURLToPath(new URL("./safe-extract-tar.py", import.meta.url));
const INSTALL_TIMEOUT_MS = 1_200_000;

function runManaged(
  command: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; inherit?: boolean },
): SpawnSyncReturns<string> {
  return spawnSync(command[0], command.slice(1), {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: options.inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
    timeout: INSTALL_TIMEOUT_MS,
  });
}

function lastLines(output: string, count = 30): string {
  return output.trim().split("\n").slice(-count).join("\n");
}

function safeRelative(value: string): boolean {
  return Boolean(value) && !path.isAbsolute(value) && value.split(/[\\/]/)[0] !== "..";
}

function resolveWithin(root: string, relative: string, label: string): string {
  if (!safeRelative(relative))
    throw new Error(`${label} ist kein sicherer relativer Pfad: ${relative}`);
  return resolveInside(root, relative, label);
}

function readDescriptor(inputRoot: string): DependencyDescriptor {
  const descriptor = JSON.parse(
    fs.readFileSync(path.join(inputRoot, "dependency.json"), "utf8"),
  ) as DependencyDescriptor;
  const commonValid =
    Boolean(descriptor.key) &&
    Array.isArray(descriptor.runtimeVersions) &&
    descriptor.runtimeVersions.every((version) => /^\d+$/.test(version));
  const v1Valid =
    descriptor.schemaVersion === "migration-dependency-input-v1" &&
    (descriptor.mode === "install" || descriptor.mode === "snapshot");
  const v2Valid =
    descriptor.schemaVersion === "migration-dependency-input-v2" &&
    descriptor.mode === "snapshot" &&
    descriptor.archive === "tree.tar.gz" &&
    SHA256.test(descriptor.archiveSha256);
  const v3Valid =
    descriptor.schemaVersion === "migration-dependency-input-v3" &&
    descriptor.mode === "locked-install" &&
    ["pnpm", "yarn", "npm-ci"].includes(descriptor.packageManager) &&
    safeRelative(descriptor.workspaceLayerPath) &&
    safeRelative(descriptor.packageManagerRoot) &&
    safeRelative(descriptor.lockfilePath) &&
    SHA256.test(descriptor.lockfileSha256) &&
    /^\d+$/.test(descriptor.runtimeVersion) &&
    descriptor.runtimeVersions.includes(descriptor.runtimeVersion) &&
    (descriptor.label === undefined ||
      (typeof descriptor.label === "string" && descriptor.label.length > 0));
  if (!commonValid || (!v1Valid && !v2Valid && !v3Valid)) {
    throw new Error(`Ungültiger Dependency-Deskriptor: ${inputRoot}`);
  }
  return descriptor;
}

function verifyArchive(inputRoot: string, descriptor: DependencyDescriptorV2): string {
  const archive = path.join(inputRoot, descriptor.archive);
  if (!fs.existsSync(archive)) throw new Error(`${descriptor.key}: Dependency-Archiv fehlt`);
  const actual = hashFile(archive);
  if (actual !== descriptor.archiveSha256) {
    throw new Error(`${descriptor.key}: Dependency-Archiv-Hash weicht ab: ${actual}`);
  }
  return archive;
}

export interface DependencyInputs {
  descriptors: DependencyDescriptor[];
  /** Evidenz-/Bindungs-Hash über die Deskriptoren; wird gegen bestehende Artefakte geprüft. */
  sha256: string;
  /** Tag-Hash des Deps-Images; enthält zusätzlich Rezept- und Archivversion. */
  imageSha256: string;
}

export function listDependencyInputs(
  inputsRoot: string,
  expectedKeys?: ReadonlySet<string>,
): DependencyInputs {
  const descriptors = fs
    .readdirSync(inputsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const descriptor = readDescriptor(path.join(inputsRoot, entry.name));
      if (descriptor.key !== entry.name)
        throw new Error(`Dependency-Key und Verzeichnis weichen ab: ${entry.name}`);
      if (descriptor.schemaVersion === "migration-dependency-input-v2")
        verifyArchive(path.join(inputsRoot, entry.name), descriptor);
      return descriptor;
    });
  if (!descriptors.length) throw new Error(`Keine Dependency-Sätze unter ${inputsRoot}`);
  if (expectedKeys) {
    const actual = new Set(descriptors.map((descriptor) => descriptor.key));
    for (const key of expectedKeys)
      if (!actual.has(key)) throw new Error(`Dependency-Deskriptor fehlt: ${key}`);
    for (const key of actual)
      if (!expectedKeys.has(key)) throw new Error(`Unerwarteter Dependency-Deskriptor: ${key}`);
  }
  return dependencyInputsOf(descriptors);
}

function dependencyInputsOf(descriptors: DependencyDescriptor[]): DependencyInputs {
  return {
    descriptors,
    sha256: stableJsonSha256(descriptors),
    imageSha256: stableJsonSha256({
      recipe: PREPARE_RECIPE_VERSION,
      archive: PREWARMED_ARCHIVE_VERSION,
      descriptors,
    }),
  };
}

/**
 * The dependency sets a task selection needs. Hashes are computed over the selected descriptors,
 * so a subset gets its own deps-image tag and selecting every key yields the full inputs unchanged.
 */
export function selectDependencyInputs(
  inputs: DependencyInputs,
  keys: readonly string[],
): DependencyInputs {
  const wanted = new Set(keys);
  if (!wanted.size) throw new Error("Dependency key selection is empty");
  const known = new Set(inputs.descriptors.map((descriptor) => descriptor.key));
  const unknown = [...wanted].filter((key) => !known.has(key)).sort();
  if (unknown.length) throw new Error(`Unknown dependency keys: ${unknown.join(", ")}`);
  return dependencyInputsOf(inputs.descriptors.filter((descriptor) => wanted.has(descriptor.key)));
}

export function dependencyInputsEvidenceSha256(
  inputsRoot: string,
  expectedKeys?: ReadonlySet<string>,
): string {
  return listDependencyInputs(inputsRoot, expectedKeys).sha256;
}

function installVariants(packageManager: DependencyDescriptorV3["packageManager"]): string[][] {
  if (packageManager === "pnpm") return [["install", "--frozen-lockfile"]];
  if (packageManager === "yarn") {
    // Parallel laufende Yarn-Classic-Installationen teilen sich YARN_CACHE_FOLDER
    // und korrumpieren ihn ohne netzwerkweiten Mutex.
    return [
      ["install", "--frozen-lockfile", "--mutex", "network"],
      ["install", "--frozen-lockfile", "--ignore-engines", "--mutex", "network"],
      // Yarn Berry (>=2) kennt --frozen-lockfile/--ignore-engines nicht mehr.
      ["install", "--immutable"],
    ];
  }
  return [
    ["ci", "--no-audit", "--no-fund"],
    ["ci", "--legacy-peer-deps", "--no-audit", "--no-fund"],
  ];
}

function packageCacheEnvironment(cacheRoot: string): NodeJS.ProcessEnv {
  const temporaryRoot = path.join(cacheRoot, "tmp");
  const directories = {
    npm_config_cache: path.join(cacheRoot, "npm"),
    NPM_CONFIG_CACHE: path.join(cacheRoot, "npm"),
    YARN_CACHE_FOLDER: path.join(cacheRoot, "yarn"),
    pnpm_config_store_dir: path.join(cacheRoot, "pnpm"),
    COREPACK_HOME: path.join(cacheRoot, "corepack"),
    TMPDIR: temporaryRoot,
    TMP: temporaryRoot,
    TEMP: temporaryRoot,
  };
  for (const directory of new Set(Object.values(directories)))
    fs.mkdirSync(directory, { recursive: true });
  return validationProcessEnvironment({ ...process.env, ...directories });
}

/**
 * Dieselbe Mirror-Reparatur wie in der Validierung (version-harness/validate.ts), sonst schlüge
 * die Experiment-Installation eines qualifizierten Repositorys an denselben toten Spiegeln fehl.
 * Sie läuft erst nach der Lockfile-Hashprüfung: Dependency-Key und Installvertrag bleiben an die
 * Commit-Fassung gebunden, und für Lockfiles ohne Mirror-URLs ist sie ein No-op.
 */
function repairRegistryMirrorsForInstall(tree: string, key: string): RegistryMirrorRepair {
  const repair = rewriteRegistryMirrors(tree);
  if (hasRegistryMirrorFindings(repair.summary)) {
    process.stdout.write(`[umgebung] ${key}: ${formatRegistryMirrorSummary(repair.summary)}\n`);
  }
  return repair;
}

function installLockedDependencies(
  tree: string,
  descriptor: DependencyDescriptorV3,
  cacheRoot: string,
): void {
  const managerRoot = resolveWithin(tree, descriptor.packageManagerRoot, "Package-Manager-Root");
  const lockfile = resolveWithin(tree, descriptor.lockfilePath, "Lockfile");
  if (!fs.existsSync(lockfile) || hashFile(lockfile) !== descriptor.lockfileSha256) {
    throw new Error(`${descriptor.key}: Lockfile fehlt oder weicht vom Plan ab`);
  }
  const repair = repairRegistryMirrorsForInstall(tree, descriptor.key);
  try {
    installVerifiedLockedDependencies(tree, managerRoot, descriptor, cacheRoot);
  } finally {
    repair.restore();
  }
}

function installVerifiedLockedDependencies(
  tree: string,
  managerRoot: string,
  descriptor: DependencyDescriptorV3,
  cacheRoot: string,
): void {
  const runtimeVersion = descriptor.runtimeVersion;
  const packageManager = descriptor.packageManager as RuntimePackageManager;
  const prefix = nodeManagerPrefix(runtimeVersion, packageManager, managerRoot);
  if (!prefix)
    throw new Error(`${descriptor.key}: Node ${runtimeVersion} kann nicht aktiviert werden`);
  const manager = managedPackageManagerCommand(packageManager, managerRoot);
  let env = packageCacheEnvironment(cacheRoot);
  // Dieselben fehlergetriggerten Umgebungsreparaturen wie in der Validierung; einmal belegt,
  // gelten sie für alle folgenden Schritte dieses Baums.
  const runRepaired = (command: string[], allowed: readonly EnvironmentRepairKind[]) => {
    const repaired = runWithEnvironmentRepairs(
      (current) => runManaged(command, { cwd: managerRoot, env: current }),
      env,
      nodeMajorOf(runtimeVersion),
      allowed,
    );
    for (const repair of repaired.repairs)
      process.stdout.write(`[umgebung] ${descriptor.key}: ${repair}\n`);
    env = repaired.env;
    return repaired.result;
  };
  let installed = false;
  let failureOutput = "";
  for (const [index, args] of installVariants(descriptor.packageManager).entries()) {
    if (index > 0)
      fs.rmSync(path.join(managerRoot, "node_modules"), { recursive: true, force: true });
    const result = runRepaired([...prefix, ...manager, ...args], ["engine-strict-override"]);
    if (result.status === 0) {
      installed = true;
      break;
    }
    failureOutput = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  }
  if (!installed || !fs.existsSync(path.join(managerRoot, "node_modules"))) {
    throw new Error(
      `${descriptor.key}: Frozen-Lockfile-Installation fehlgeschlagen${failureOutput ? `\n${failureOutput}` : ""}`,
    );
  }
  const bootstrap = lernaBootstrapScript(managerRoot);
  if (bootstrap) {
    const result = runRepaired([...prefix, ...manager, "run", bootstrap], []);
    if (result.status !== 0) {
      throw new Error(
        `${descriptor.key}: Workspace-Bootstrap fehlgeschlagen\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
      );
    }
  }
  const build = workspaceBuildScript(managerRoot);
  if (build) {
    const result = runRepaired([...prefix, ...manager, "run", build], ["openssl-legacy-provider"]);
    if (result.status === 0) {
      process.stdout.write(`${descriptor.key}: Workspace-Build ${build} ausgeführt\n`);
    } else {
      // Best-effort: In Monorepos scheitern einzelne Pakete (etwa Sample-Apps) regelmäßig,
      // während die Tests des Zielpakets nur die Ausgaben seiner Geschwister brauchen; die
      // Qualifikation hat die Testbarkeit bereits bewiesen.
      process.stderr.write(
        `${descriptor.key}: Workspace-Build ${build} fehlgeschlagen (Exit ${result.status}); ` +
          `Stores bleiben ohne Build-Ausgaben\n${lastLines(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)}\n`,
      );
    }
  }
  // In den Job-Workspace wandert nur der Inhalt der node_modules; Symlinks auf Workspace-Pakete
  // zeigten dort auf die ungebauten Kopien aus dem After-Baum.
  materializeWorkspaceLinks(tree, (line) => process.stdout.write(`${descriptor.key}: ${line}`));
}

export function dependencyCacheIdentity(descriptor: DependencyDescriptorV3): string {
  const { label: _label, ...contract } = descriptor;
  return stableJsonSha256({ recipe: PREPARE_RECIPE_VERSION, ...contract });
}

function cachedDependencyComplete(entry: string, descriptor: DependencyDescriptorV3): boolean {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(entry, "complete.json"), "utf8"));
    return (
      marker.schemaVersion === "migration-installed-dependency-cache-v1" &&
      marker.identitySha256 === dependencyCacheIdentity(descriptor) &&
      fs.existsSync(path.join(entry, "tree", descriptor.packageManagerRoot, "node_modules"))
    );
  } catch {
    return false;
  }
}

function attachCachedDependency(
  target: string,
  entry: string,
  descriptor: DependencyDescriptorV3,
): void {
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(path.join(entry, "tree"), path.join(target, "tree"), "dir");
  writeJsonAtomic(path.join(target, "dependency.json"), descriptor);
  writeJsonAtomic(path.join(target, "cache.json"), {
    schemaVersion: "migration-installed-dependency-reference-v1",
    identitySha256: dependencyCacheIdentity(descriptor),
    entry,
  });
}

function prepareCachedDependency(
  source: string,
  target: string,
  descriptor: DependencyDescriptorV3,
  packageCacheRoot: string,
  installedCacheRoot: string,
): boolean {
  const identity = dependencyCacheIdentity(descriptor);
  const entry = path.join(installedCacheRoot, "entries", identity);
  const lock = path.join(installedCacheRoot, "locks", `${identity}.lock`);
  let hit = false;
  // Installationen koennen lange dauern; hier gilt bewusst kein Timeout.
  withCacheLock(lock, { staleMs: DEPENDENCY_LOCK_STALE_MS, pollMs: 250 }, () => {
    if (cachedDependencyComplete(entry, descriptor)) {
      hit = true;
      return;
    }
    if (fs.existsSync(entry)) fs.rmSync(entry, { recursive: true, force: true });
    const staging = path.join(
      installedCacheRoot,
      "staging",
      `${identity}.${process.pid}.${Date.now()}`,
    );
    let adoptedFrom: string | null = null;
    try {
      fs.mkdirSync(staging, { recursive: true });
      const runsRoot = path.dirname(path.dirname(path.dirname(target)));
      if (path.basename(runsRoot) === "runs" && fs.existsSync(runsRoot)) {
        for (const run of fs.readdirSync(runsRoot, { withFileTypes: true })) {
          if (!run.isDirectory()) continue;
          const previous = path.join(runsRoot, run.name, "dependencies", descriptor.key);
          const previousTree = path.join(previous, "tree");
          if (
            previous === target ||
            !fs.existsSync(path.join(previous, "dependency.json")) ||
            !fs.existsSync(previousTree)
          )
            continue;
          try {
            if (
              dependencyCacheIdentity(readDescriptor(previous) as DependencyDescriptorV3) !==
              identity
            )
              continue;
            if (
              !fs.existsSync(path.join(previousTree, descriptor.packageManagerRoot, "node_modules"))
            )
              continue;
            if (fs.lstatSync(previousTree).isSymbolicLink()) continue;
            fs.renameSync(previousTree, path.join(staging, "tree"));
            adoptedFrom = previous;
            break;
          } catch {
            continue;
          }
        }
      }
      if (!adoptedFrom) {
        reflinkDirectory(source, path.join(staging, "tree"));
        installLockedDependencies(path.join(staging, "tree"), descriptor, packageCacheRoot);
      }
      writeJsonAtomic(path.join(staging, "dependency.json"), descriptor);
      writeJsonAtomic(path.join(staging, "complete.json"), {
        schemaVersion: "migration-installed-dependency-cache-v1",
        identitySha256: identity,
        createdAt: new Date().toISOString(),
      });
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      if (adoptedFrom)
        fs.symlinkSync(path.join(entry, "tree"), path.join(adoptedFrom, "tree"), "dir");
      fs.renameSync(staging, entry);
    } catch (error) {
      if (adoptedFrom) {
        const previousTree = path.join(adoptedFrom, "tree");
        try {
          fs.unlinkSync(previousTree);
        } catch {
          /* kein angelegter Verweis */
        }
        const stagedTree = path.join(staging, "tree");
        if (fs.existsSync(stagedTree)) fs.renameSync(stagedTree, previousTree);
      }
      throw error;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
  attachCachedDependency(target, entry, descriptor);
  return hit;
}

function prepareSet(
  inputRoot: string,
  outputRoot: string,
  descriptor: DependencyDescriptor,
  bundleRoot: string | undefined,
  cacheRoot: string,
  installedCacheRoot: string,
): { descriptor: DependencyDescriptor; reused: boolean } {
  const tree = path.join(inputRoot, "tree");
  if (
    descriptor.schemaVersion === "migration-dependency-input-v1" &&
    descriptor.mode === "install"
  ) {
    if (
      !fs.existsSync(path.join(tree, "package.json")) ||
      !fs.existsSync(path.join(tree, "package-lock.json"))
    ) {
      throw new Error(`${descriptor.key}: install benötigt package.json und package-lock.json`);
    }
    // Teile des eingefrorenen Datensatzes haben Lockfiles ohne Pflicht-Peers
    // (mit --legacy-peer-deps erzeugt); striktes npm ci lehnt die ab.
    const repair = repairRegistryMirrorsForInstall(tree, descriptor.key);
    let installed: SpawnSyncReturns<string>;
    try {
      installed = runManaged(["npm", "ci", "--no-audit", "--no-fund", "--legacy-peer-deps"], {
        cwd: tree,
        inherit: true,
      });
    } finally {
      repair.restore();
    }
    if (installed.status !== 0 || !fs.existsSync(path.join(tree, "node_modules"))) {
      throw new Error(`${descriptor.key}: npm ci fehlgeschlagen`);
    }
  }
  const target = path.join(outputRoot, descriptor.key);
  if (fs.existsSync(target)) {
    if (descriptor.schemaVersion === "migration-dependency-input-v3") {
      try {
        const prepared = readDescriptor(target);
        if (
          stableJsonSha256(prepared) === stableJsonSha256(descriptor) &&
          fs.existsSync(path.join(target, "tree", descriptor.packageManagerRoot, "node_modules"))
        ) {
          return { descriptor, reused: true };
        }
      } catch {
        // Ein abgebrochener Satz besitzt keinen vollständigen, passenden Deskriptor.
      }
      fs.rmSync(target, { recursive: true, force: true });
    } else {
      throw new Error(`Dependency-Key wurde doppelt bereitgestellt: ${descriptor.key}`);
    }
  }
  if (descriptor.schemaVersion === "migration-dependency-input-v3") {
    if (!bundleRoot)
      throw new Error(`${descriptor.key}: Bundle-Root für Lockfile-Installation fehlt`);
    const source = resolveWithin(bundleRoot, descriptor.workspaceLayerPath, "Workspace-Layer");
    const reused = prepareCachedDependency(
      source,
      target,
      descriptor,
      cacheRoot,
      installedCacheRoot,
    );
    return { descriptor, reused };
  } else {
    fs.mkdirSync(target, { recursive: true });
  }
  if (descriptor.schemaVersion === "migration-dependency-input-v2") {
    const archive = verifyArchive(inputRoot, descriptor);
    const extractedTree = path.join(target, "tree");
    const extracted = spawnSync("python3", [SAFE_EXTRACTOR, archive, extractedTree], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (extracted.status !== 0) {
      throw new Error(
        `${descriptor.key}: sichere Archivextraktion fehlgeschlagen: ${extracted.stderr.trim()}`,
      );
    }
  } else if (descriptor.schemaVersion === "migration-dependency-input-v1") {
    reflinkDirectory(tree, path.join(target, "tree"));
  }
  writeJsonAtomic(path.join(target, "dependency.json"), descriptor);
  return { descriptor, reused: false };
}

// npm 10 and pnpm 9 need Node 18; odd majors 15/17 previously got them and failed at install.
function compatibleNpm(nodeMajor: number): string {
  if (nodeMajor <= 14) return "6";
  if (nodeMajor === 15) return "7";
  return nodeMajor <= 17 ? "8" : "10";
}

function compatiblePnpm(nodeMajor: number): string {
  if (nodeMajor <= 13) return "6";
  if (nodeMajor <= 15) return "7";
  return nodeMajor <= 17 ? "8" : "9";
}

const REQUIRED_RUNTIME_BINARIES = ["node", "npm", "npx", "pnpm", "yarn", "corepack"] as const;

function ensureRuntimeManagerLinks(destination: string): void {
  const binaryRoot = path.join(destination, "node_modules", ".bin");
  const links = {
    yarn: "../yarn/bin/yarn.js",
    yarnpkg: "../yarn/bin/yarn.js",
    pnpm: "../pnpm/bin/pnpm.cjs",
    pnpx: "../pnpm/bin/pnpx.cjs",
  };
  for (const [binary, target] of Object.entries(links)) {
    const link = path.join(binaryRoot, binary);
    if (!fs.existsSync(path.resolve(binaryRoot, target))) continue;
    try {
      fs.unlinkSync(link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fs.symlinkSync(target, link);
  }
}

function runtimeComplete(destination: string): boolean {
  const binaryRoot = path.join(destination, "node_modules", ".bin");
  return REQUIRED_RUNTIME_BINARIES.every((binary) => fs.existsSync(path.join(binaryRoot, binary)));
}

export function prepareRuntimeStore(
  runtimeRoot: string,
  versions: string[],
  cacheRoot: string,
): void {
  fs.mkdirSync(runtimeRoot, { recursive: true });
  for (const [index, version] of versions.entries()) {
    const started = Date.now();
    const destination = path.join(runtimeRoot, `node-${version}`);
    if (fs.existsSync(destination)) ensureRuntimeManagerLinks(destination);
    if (runtimeComplete(destination)) {
      console.error(
        `[run-prep] Phase 1/3 · Runtime ${index + 1}/${versions.length} · Node ${version} · Cache-Treffer`,
      );
      continue;
    }
    console.error(
      `[run-prep] Phase 1/3 · Runtime ${index + 1}/${versions.length} · Node ${version} · wird vorbereitet`,
    );
    if (fs.existsSync(destination)) fs.rmSync(destination, { recursive: true, force: true });
    const staging = path.join(runtimeRoot, `.node-${version}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.mkdirSync(staging, { recursive: true });
      writeJsonAtomic(path.join(staging, "package.json"), {
        private: true,
        dependencies: {
          corepack: "0.17.0",
          node: version,
          npm: compatibleNpm(Number(version)),
          pnpm: compatiblePnpm(Number(version)),
          yarn: "1.22.22",
        },
      });
      const installed = runManaged(
        ["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts=false"],
        { cwd: staging, env: packageCacheEnvironment(cacheRoot) },
      );
      if (installed.status !== 0 || !runtimeComplete(staging)) {
        throw new Error(
          `Node-${version}-Runtime konnte nicht vorinstalliert werden\n${installed.stdout ?? ""}\n${installed.stderr ?? ""}`,
        );
      }
      ensureRuntimeManagerLinks(staging);
      if (runtimeComplete(destination)) continue;
      fs.renameSync(staging, destination);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    console.error(
      `[run-prep] Phase 1/3 · Runtime ${index + 1}/${versions.length} · Node ${version} · bereit (${((Date.now() - started) / 1_000).toFixed(1)}s)`,
    );
  }
  const installedVersions = fs
    .readdirSync(runtimeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^node-\d+$/.test(entry.name))
    .map((entry) => entry.name.slice("node-".length))
    .filter((version) => runtimeComplete(path.join(runtimeRoot, `node-${version}`)))
    .sort((left, right) => Number(left) - Number(right));
  writeJsonAtomic(path.join(runtimeRoot, "manifest.json"), {
    schemaVersion: "migration-runtime-store-v1",
    versions: installedVersions,
  });
}

export interface PrepareDependenciesOptions {
  inputsRoot: string;
  outputRoot: string;
  bundleRoot?: string;
  packageCacheRoot?: string;
  runtimeCacheRoot?: string;
  installedDependencyCacheRoot?: string;
}

interface ResolvedPrepareRoots {
  inputsRoot: string;
  outputRoot: string;
  bundleRoot: string | undefined;
  packageCacheRoot: string;
  runtimeCacheRoot: string;
  installedDependencyCacheRoot: string;
}

function resolvePrepareRoots(options: PrepareDependenciesOptions): ResolvedPrepareRoots {
  const outputRoot = path.resolve(options.outputRoot);
  const packageCacheRoot = path.resolve(
    options.packageCacheRoot ?? path.join(path.dirname(outputRoot), "migration-package-cache"),
  );
  return {
    inputsRoot: path.resolve(options.inputsRoot),
    outputRoot,
    bundleRoot: options.bundleRoot ? path.resolve(options.bundleRoot) : undefined,
    packageCacheRoot,
    runtimeCacheRoot: path.resolve(
      options.runtimeCacheRoot ?? path.join(path.dirname(packageCacheRoot), "migration-runtimes"),
    ),
    installedDependencyCacheRoot: path.resolve(
      options.installedDependencyCacheRoot ??
        path.join(path.dirname(packageCacheRoot), "migration-installed-dependencies"),
    ),
  };
}

function prepareSetLogged(
  roots: ResolvedPrepareRoots,
  descriptor: DependencyDescriptor,
  position: string,
): void {
  const started = Date.now();
  const label =
    descriptor.schemaVersion === "migration-dependency-input-v3"
      ? (descriptor.label ?? descriptor.key)
      : descriptor.key;
  const detail =
    descriptor.schemaVersion === "migration-dependency-input-v3"
      ? `${descriptor.packageManager} · Node ${descriptor.runtimeVersion}`
      : descriptor.mode;
  console.error(
    `[run-prep] Phase 2/3 · Dependencies ${position} · ${label} · ${detail} · wird vorbereitet`,
  );
  const prepared = prepareSet(
    path.join(roots.inputsRoot, descriptor.key),
    roots.outputRoot,
    descriptor,
    roots.bundleRoot,
    roots.packageCacheRoot,
    roots.installedDependencyCacheRoot,
  );
  console.error(
    `[run-prep] Phase 2/3 · Dependencies ${position} · ${label} · ${prepared.reused ? "Cache-Treffer" : "bereit"} (${((Date.now() - started) / 1_000).toFixed(1)}s)`,
  );
}

function prepareConcurrency(): number {
  const parsed = Number.parseInt(process.env.MIGRATION_PREP_CONCURRENCY ?? "4", 10);
  return Number.isNaN(parsed) ? 4 : Math.max(1, parsed);
}

const SELF_SCRIPT = fileURLToPath(import.meta.url);
const TSX_BINARY = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

/**
 * Die Installationen sind synchron; Parallelität entsteht daher über Kindprozesse
 * (dateibasierte Locks im Installations-Cache greifen prozessübergreifend).
 */
async function prepareSetsInChildren(
  roots: ResolvedPrepareRoots,
  descriptors: DependencyDescriptor[],
  concurrency: number,
): Promise<void> {
  const failed: string[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < descriptors.length && !failed.length) {
      const index = next++;
      const descriptor = descriptors[index];
      const args = [
        SELF_SCRIPT,
        `--inputs=${roots.inputsRoot}`,
        `--output=${roots.outputRoot}`,
        ...(roots.bundleRoot ? [`--bundle=${roots.bundleRoot}`] : []),
        `--package-cache=${roots.packageCacheRoot}`,
        `--runtime-cache=${roots.runtimeCacheRoot}`,
        `--installed-dependency-cache=${roots.installedDependencyCacheRoot}`,
        `--only=${descriptor.key}`,
        `--position=${index + 1}/${descriptors.length}`,
      ];
      const exit = await spawnInherit(TSX_BINARY, args);
      if (exit.code !== 0) failed.push(descriptor.key);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, descriptors.length) }, () => worker()),
  );
  if (failed.length) {
    throw new Error(`Dependency-Vorbereitung fehlgeschlagen: ${failed.join(", ")}`);
  }
}

export async function prepareDependencies(options: PrepareDependenciesOptions): Promise<void> {
  const roots = resolvePrepareRoots(options);
  fs.mkdirSync(roots.outputRoot, { recursive: true });
  const descriptors = listDependencyInputs(roots.inputsRoot).descriptors;
  const runtimeVersions = [
    ...new Set(descriptors.flatMap((descriptor) => descriptor.runtimeVersions)),
  ].sort((left, right) => Number(left) - Number(right));
  prepareRuntimeStore(roots.runtimeCacheRoot, runtimeVersions, roots.packageCacheRoot);
  process.env.MIGRATION_RUNTIME_ROOT = roots.runtimeCacheRoot;
  const concurrency = prepareConcurrency();
  if (concurrency === 1 || descriptors.length === 1) {
    descriptors.forEach((descriptor, index) => {
      prepareSetLogged(roots, descriptor, `${index + 1}/${descriptors.length}`);
    });
  } else {
    await prepareSetsInChildren(roots, descriptors, concurrency);
  }
  writeJsonAtomic(path.join(roots.outputRoot, "manifest.json"), {
    schemaVersion: "migration-dependency-store-v1",
    sets: descriptors.map(({ key, mode, runtimeVersions }) => ({ key, mode, runtimeVersions })),
  });
}

/** Kindprozess-Modus des Pools: genau ein Dependency-Satz, ohne Runtime-Store und Manifest. */
export function prepareSingleDependency(
  options: PrepareDependenciesOptions & { key: string; position?: string },
): void {
  const roots = resolvePrepareRoots(options);
  fs.mkdirSync(roots.outputRoot, { recursive: true });
  const descriptor = listDependencyInputs(roots.inputsRoot).descriptors.find(
    (candidate) => candidate.key === options.key,
  );
  if (!descriptor) throw new Error(`Dependency-Deskriptor fehlt: ${options.key}`);
  process.env.MIGRATION_RUNTIME_ROOT ??= roots.runtimeCacheRoot;
  prepareSetLogged(roots, descriptor, options.position ?? "?");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const inputsRoot = flag("inputs");
  const outputRoot = flag("output");
  const bundleRoot = flag("bundle");
  const packageCacheRoot = flag("package-cache");
  const runtimeCacheRoot = flag("runtime-cache");
  const installedDependencyCacheRoot = flag("installed-dependency-cache");
  const only = flag("only");
  const position = flag("position");
  if (!inputsRoot || !outputRoot) {
    console.error("--inputs und --output sind Pflicht");
    process.exit(1);
  }
  const common = {
    inputsRoot,
    outputRoot,
    bundleRoot,
    packageCacheRoot,
    runtimeCacheRoot,
    installedDependencyCacheRoot,
  };
  runCli(() =>
    only
      ? prepareSingleDependency({ ...common, key: only, position })
      : prepareDependencies(common),
  );
}
