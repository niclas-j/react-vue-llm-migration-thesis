import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";
import { readJsonOrNull as readJson } from "../../experiment-core/src/fs.js";

export const EXPERIMENT_WORKSPACE_SCHEMA = "version-experiment-workspace-v1";
export const EXPERIMENT_WORKSPACE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface WorkspaceMetadata {
  schemaVersion: typeof EXPERIMENT_WORKSPACE_SCHEMA;
  repo: string;
  afterSha: string;
  readyAt: string;
  lastUsedAt: string;
}

interface WorkspaceLock {
  pid: number;
  token: string;
  acquiredAt: string;
}

export interface ExperimentWorkspaceLease {
  treeDir: string;
  reused: boolean;
  markReady(): void;
  release(): void;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

function claimLock(lockPath: string): WorkspaceLock {
  for (let attempt = 0; attempt < 2; attempt++) {
    const lock: WorkspaceLock = {
      pid: process.pid,
      token: randomUUID(),
      acquiredAt: new Date().toISOString(),
    };
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(lock)}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return lock;
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      const current = readJson(lockPath) as WorkspaceLock | null;
      if (current && processIsAlive(current.pid)) {
        throw new Error(
          `Experiment-Arbeitsbereich ist bereits belegt (PID ${current.pid}): ${lockPath}`,
        );
      }
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new Error(`Experiment-Arbeitsbereich konnte nicht gesperrt werden: ${lockPath}`);
}

export function experimentWorkspaceRoot(workRoot: string): string {
  return path.join(workRoot, ".experiment-workspaces");
}

/**
 * Ein Slot gehört genau einem Worker und Repository. Zwischen Symbolen wird sein Baum per rsync
 * zurückgesetzt; die Abhängigkeiten bleiben verlinkt und Runner-Caches dürfen erhalten bleiben.
 */
export function acquireExperimentWorkspace(options: {
  workRoot: string;
  repo: string;
  afterSha: string;
  slot: number;
}): ExperimentWorkspaceLease {
  if (!Number.isInteger(options.slot) || options.slot < 0) {
    throw new Error("workspace-slot muss ganzzahlig >=0 sein");
  }
  if (!/^[0-9a-f]{40}$/.test(options.afterSha)) {
    throw new Error(`Ungültiger After-SHA für Experiment-Arbeitsbereich: ${options.repo}`);
  }
  const slotDir = path.join(
    experimentWorkspaceRoot(options.workRoot),
    repoSlug(options.repo),
    `slot-${options.slot}`,
  );
  const treeDir = path.join(slotDir, "tree");
  const metadataPath = path.join(slotDir, "workspace.json");
  const lockPath = path.join(slotDir, ".lock");
  fs.mkdirSync(slotDir, { recursive: true });
  const lock = claimLock(lockPath);
  const metadata = readJson(metadataPath) as WorkspaceMetadata | null;
  const reused =
    metadata?.schemaVersion === EXPERIMENT_WORKSPACE_SCHEMA &&
    metadata.repo === options.repo &&
    metadata.afterSha === options.afterSha &&
    fs.existsSync(treeDir);
  if (!reused) {
    fs.rmSync(treeDir, { recursive: true, force: true });
    fs.rmSync(metadataPath, { force: true });
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const current = readJson(lockPath) as WorkspaceLock | null;
    if (current?.token === lock.token) fs.rmSync(lockPath, { force: true });
  };
  return {
    treeDir,
    reused,
    markReady(): void {
      const now = new Date().toISOString();
      const current = readJson(metadataPath) as WorkspaceMetadata | null;
      writeJsonAtomic(metadataPath, {
        schemaVersion: EXPERIMENT_WORKSPACE_SCHEMA,
        repo: options.repo,
        afterSha: options.afterSha,
        readyAt:
          current?.repo === options.repo && current.afterSha === options.afterSha
            ? current.readyAt
            : now,
        lastUsedAt: now,
      } satisfies WorkspaceMetadata);
    },
    release,
  };
}

/** Entfernt ausschließlich ungesperrte, lange nicht verwendete Worker-Bäume. */
export function pruneExperimentWorkspaces(
  workRoot: string,
  options: { nowMs?: number; maxAgeMs?: number } = {},
): { removed: number; active: number } {
  const root = experimentWorkspaceRoot(workRoot);
  if (!fs.existsSync(root)) return { removed: 0, active: 0 };
  const cutoff =
    (options.nowMs ?? Date.now()) - (options.maxAgeMs ?? EXPERIMENT_WORKSPACE_MAX_AGE_MS);
  let removed = 0;
  let active = 0;
  for (const repository of fs.readdirSync(root, { withFileTypes: true })) {
    if (!repository.isDirectory()) continue;
    const repositoryDir = path.join(root, repository.name);
    for (const slot of fs.readdirSync(repositoryDir, { withFileTypes: true })) {
      if (!slot.isDirectory()) continue;
      const slotDir = path.join(repositoryDir, slot.name);
      const lockPath = path.join(slotDir, ".lock");
      const lock = readJson(lockPath) as WorkspaceLock | null;
      if (lock && processIsAlive(lock.pid)) {
        active++;
        continue;
      }
      if (lock) fs.rmSync(lockPath, { force: true });
      const metadata = readJson(path.join(slotDir, "workspace.json")) as WorkspaceMetadata | null;
      const lastUsed = metadata?.lastUsedAt
        ? Date.parse(metadata.lastUsedAt)
        : fs.statSync(slotDir).mtimeMs;
      if (!Number.isFinite(lastUsed) || lastUsed < cutoff) {
        fs.rmSync(slotDir, { recursive: true, force: true });
        removed++;
      }
    }
    if (fs.readdirSync(repositoryDir).length === 0) fs.rmdirSync(repositoryDir);
  }
  if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root);
  return { removed, active };
}
