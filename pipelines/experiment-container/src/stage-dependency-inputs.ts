import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import * as path from "node:path";
import {
  hashFile,
  readJsonFile as readJson,
  sha256,
  stableJsonSha256,
  writeJsonAtomic,
} from "../../experiment-core/src/index.js";
import { withCacheLock } from "./cache-lock.js";
import { dependencyInputsEvidenceSha256 } from "./prepare-dependencies.js";
import type { CompiledTask } from "./task-compilers.js";

export type DependencyStagingProgress = (message: string) => void;

interface DependencyCacheEntry {
  schemaVersion: "migration-dependency-cache-entry-v1";
  cacheKey: string;
  dependencyKey: string;
  sourceIdentitySha256: string;
  runtimeVersions: string[];
  archiveSha256: string;
}

const CACHE_LOCK_TIMEOUT_MS = 10 * 60_000;
const CACHE_LOCK_STALE_MS = 30 * 60_000;

function createSnapshotArchive(sourceRoot: string, snapshots: string[], archive: string): void {
  execFileSync(
    "tar",
    [
      "--create",
      "--use-compress-program=gzip -1",
      "--file",
      archive,
      "--directory",
      sourceRoot,
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--",
      ...snapshots,
    ],
    { stdio: "pipe" },
  );
}

function cacheEntry(
  cacheRoot: string,
  cacheKey: string,
): { entry: DependencyCacheEntry; archive: string } | null {
  const entryPath = path.join(cacheRoot, "entries", `${cacheKey}.json`);
  if (!existsSync(entryPath)) return null;
  const entry = readJson(entryPath) as DependencyCacheEntry | null;
  if (!entry || typeof entry !== "object") {
    throw new Error(`Ungültiger Dependency-Cache-Eintrag: ${entryPath}`);
  }
  const boundCacheKey = stableJsonSha256({
    schemaVersion: "migration-dependency-cache-key-v1",
    dependencyKey: entry.dependencyKey,
    sourceIdentitySha256: entry.sourceIdentitySha256,
    runtimeVersions: entry.runtimeVersions,
  });
  if (
    entry.schemaVersion !== "migration-dependency-cache-entry-v1" ||
    entry.cacheKey !== cacheKey ||
    boundCacheKey !== cacheKey ||
    !entry.dependencyKey ||
    !/^[a-f0-9]{64}$/.test(entry.sourceIdentitySha256) ||
    !Array.isArray(entry.runtimeVersions) ||
    !entry.runtimeVersions.every((version) => /^\d+$/.test(version)) ||
    !/^[a-f0-9]{64}$/.test(entry.archiveSha256)
  ) {
    throw new Error(`Ungültiger Dependency-Cache-Eintrag: ${entryPath}`);
  }
  const archive = path.join(cacheRoot, "blobs", `${entry.archiveSha256}.tar.gz`);
  if (!existsSync(archive)) throw new Error(`Dependency-Cache-Blob fehlt: ${entry.archiveSha256}`);
  return { entry, archive };
}

function cachedSnapshot(options: {
  cacheRoot: string;
  dependencyKey: string;
  sourceIdentitySha256: string;
  runtimeVersions: string[];
  sourceRoot: string;
  snapshots: string[];
}): { archive: string; archiveSha256: string; cacheHit: boolean } {
  const cacheKey = stableJsonSha256({
    schemaVersion: "migration-dependency-cache-key-v1",
    dependencyKey: options.dependencyKey,
    sourceIdentitySha256: options.sourceIdentitySha256,
    runtimeVersions: options.runtimeVersions,
  });
  const existing = cacheEntry(options.cacheRoot, cacheKey);
  if (existing)
    return {
      archive: existing.archive,
      archiveSha256: existing.entry.archiveSha256,
      cacheHit: true,
    };
  const lockPath = path.join(options.cacheRoot, "locks", `${cacheKey}.lock`);
  const lockOptions = {
    staleMs: CACHE_LOCK_STALE_MS,
    timeoutMs: CACHE_LOCK_TIMEOUT_MS,
    pollMs: 100,
  };
  return withCacheLock(lockPath, lockOptions, () => {
    const afterWait = cacheEntry(options.cacheRoot, cacheKey);
    if (afterWait)
      return {
        archive: afterWait.archive,
        archiveSha256: afterWait.entry.archiveSha256,
        cacheHit: true,
      };
    const entriesRoot = path.join(options.cacheRoot, "entries");
    const blobsRoot = path.join(options.cacheRoot, "blobs");
    const temporaryRoot = path.join(options.cacheRoot, "tmp");
    mkdirSync(entriesRoot, { recursive: true });
    mkdirSync(blobsRoot, { recursive: true });
    mkdirSync(temporaryRoot, { recursive: true });
    const temporaryArchive = path.join(
      temporaryRoot,
      `${cacheKey}.${process.pid}.${randomUUID()}.tar.gz`,
    );
    try {
      createSnapshotArchive(options.sourceRoot, options.snapshots, temporaryArchive);
      const archiveSha256 = hashFile(temporaryArchive);
      const archive = path.join(blobsRoot, `${archiveSha256}.tar.gz`);
      if (existsSync(archive)) {
        if (hashFile(archive) !== archiveSha256) {
          throw new Error(`Dependency-Cache-Blob ist beschädigt: ${archiveSha256}`);
        }
        unlinkSync(temporaryArchive);
      } else {
        chmodSync(temporaryArchive, 0o444);
        renameSync(temporaryArchive, archive);
      }
      writeJsonAtomic(path.join(entriesRoot, `${cacheKey}.json`), {
        schemaVersion: "migration-dependency-cache-entry-v1",
        cacheKey,
        dependencyKey: options.dependencyKey,
        sourceIdentitySha256: options.sourceIdentitySha256,
        runtimeVersions: options.runtimeVersions,
        archiveSha256,
      } satisfies DependencyCacheEntry);
      return { archive, archiveSha256, cacheHit: false };
    } finally {
      if (existsSync(temporaryArchive)) unlinkSync(temporaryArchive);
    }
  });
}

function linkOrCopyArchive(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch (error: any) {
    if (error?.code !== "EXDEV") throw error;
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    chmodSync(target, 0o444);
  }
}

export function stageDependencyInputs(
  root: string,
  compiled: CompiledTask[],
  cacheRoot?: string,
  progress: DependencyStagingProgress = () => {},
): string {
  mkdirSync(root, { recursive: false });
  const unique = [
    ...new Map(compiled.map((task) => [task.dependency.key, task.dependency])).values(),
  ];
  for (const [index, dependency] of unique.entries()) {
    progress(`[plan] Dependencies ${index + 1}/${unique.length}: ${dependency.key}`);
    const target = path.join(root, dependency.key);
    const tree = path.join(target, "tree");
    mkdirSync(target, { recursive: false });
    if (dependency.mode === "locked-install") {
      if (
        !dependency.workspaceLayerPath ||
        !dependency.packageManager ||
        !dependency.packageManagerRoot ||
        !dependency.lockfilePath ||
        !dependency.lockfileSha256 ||
        !dependency.runtimeVersion
      ) {
        throw new Error(`${dependency.key}: Lockfile-Installvertrag ist unvollständig`);
      }
      writeJsonAtomic(path.join(target, "dependency.json"), {
        schemaVersion: "migration-dependency-input-v3",
        key: dependency.key,
        mode: dependency.mode,
        runtimeVersions: dependency.runtimeVersions,
        workspaceLayerPath: dependency.workspaceLayerPath,
        packageManager: dependency.packageManager,
        packageManagerRoot: dependency.packageManagerRoot,
        lockfilePath: dependency.lockfilePath,
        lockfileSha256: dependency.lockfileSha256,
        runtimeVersion: dependency.runtimeVersion,
        label: dependency.label,
      });
      progress(`[plan] Dependencies ${index + 1}/${unique.length}: bereit (Lockfile-Vertrag)`);
    } else if (dependency.mode === "install") {
      mkdirSync(tree, { recursive: false });
      const packageJson = path.join(dependency.sourceRoot, "package.json");
      if (!existsSync(packageJson)) throw new Error(`${dependency.key}: package.json fehlt`);
      copyFileSync(packageJson, path.join(tree, "package.json"));
      // Bündel ohne eigenes Lockfile bringen die zur Plan-Zeit eingefrorene Auflösung mit; der
      // Messlauf fährt in beiden Fällen denselben npm-ci-Pfad gegen ein festes Lock.
      const lockfile =
        dependency.generatedLockfilePath ?? path.join(dependency.sourceRoot, "package-lock.json");
      if (!existsSync(lockfile)) throw new Error(`${dependency.key}: package-lock.json fehlt`);
      const stagedLockfile = path.join(tree, "package-lock.json");
      copyFileSync(lockfile, stagedLockfile);
      if (
        dependency.generatedLockfileSha256 &&
        sha256(readFileSync(stagedLockfile, "utf8")) !== dependency.generatedLockfileSha256
      ) {
        throw new Error(`${dependency.key}: erzeugtes Lockfile wurde beim Kopieren verändert`);
      }
      writeJsonAtomic(path.join(target, "dependency.json"), {
        schemaVersion: "migration-dependency-input-v1",
        key: dependency.key,
        mode: dependency.mode,
        runtimeVersions: dependency.runtimeVersions,
        ...(dependency.generatedLockfileSha256
          ? { lockfileSource: "plan-generated", lockfileSha256: dependency.generatedLockfileSha256 }
          : {}),
      });
      progress(`[plan] Dependencies ${index + 1}/${unique.length}: bereit (Install-Input)`);
    } else {
      const snapshots: string[] = [];
      const visit = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name === ".git") continue;
          const source = path.join(directory, entry.name);
          if (entry.name === "node_modules") {
            snapshots.push(path.relative(dependency.sourceRoot, source).split(path.sep).join("/"));
          } else visit(source);
        }
      };
      visit(dependency.sourceRoot);
      if (!snapshots.length)
        throw new Error(`${dependency.key}: kein node_modules-Snapshot gefunden`);
      snapshots.sort((left, right) => left.localeCompare(right));
      const archive = path.join(target, "tree.tar.gz");
      let archiveSha256: string;
      let cacheStatus = "neu archiviert";
      if (cacheRoot && dependency.cacheIdentitySha256) {
        const cached = cachedSnapshot({
          cacheRoot,
          dependencyKey: dependency.key,
          sourceIdentitySha256: dependency.cacheIdentitySha256,
          runtimeVersions: dependency.runtimeVersions,
          sourceRoot: dependency.sourceRoot,
          snapshots,
        });
        linkOrCopyArchive(cached.archive, archive);
        archiveSha256 = cached.archiveSha256;
        cacheStatus = cached.cacheHit ? "Cache-Treffer" : "neu archiviert";
      } else {
        createSnapshotArchive(dependency.sourceRoot, snapshots, archive);
        archiveSha256 = hashFile(archive);
      }
      writeJsonAtomic(path.join(target, "dependency.json"), {
        schemaVersion: "migration-dependency-input-v2",
        key: dependency.key,
        mode: dependency.mode,
        runtimeVersions: dependency.runtimeVersions,
        archive: "tree.tar.gz",
        archiveSha256,
      });
      progress(`[plan] Dependencies ${index + 1}/${unique.length}: bereit (${cacheStatus})`);
    }
  }
  return dependencyInputsEvidenceSha256(root);
}
