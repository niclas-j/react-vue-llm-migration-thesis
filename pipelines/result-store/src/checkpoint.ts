import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { ARTIFACT_HASH_CACHE_FILE, ArtifactHashCache } from "./artifact-hash-cache";
import {
  acquireCheckpointLock,
  pruneCheckpointsLocked,
  releaseCheckpointLock,
  type PruneResult,
} from "./checkpoint-policy";
import { backupAndVerifyRemote, type RemoteBackupResult } from "./remote-backup";
import { hashFileWithSize } from "../../experiment-core/src/index.js";
import { checkpoint, openDatabase, snapshotDatabase } from "./database";
import type { ResultStorePaths } from "./paths";
import { verifyStore, type VerificationResult } from "./verify";

interface ArtifactRow {
  sha256: string;
  byte_len: number;
  storage_path: string;
}

interface StoreCounts {
  runs: number;
  documents: number;
  artifacts: number;
  artifact_bytes: number;
}

type RemoteState =
  | { status: "pending" }
  | { status: "skipped"; reason: string }
  | ({ status: "verified" } & RemoteBackupResult)
  | { status: "failed"; error: string };

export interface CheckpointReport {
  schemaVersion: "result-store-checkpoint-v1";
  checkpointId: string;
  reason: string;
  createdAt: string;
  completedAt: string | null;
  git: {
    sha: string | null;
    dirty: boolean | null;
  };
  source: {
    database: string;
    artifactRoot: string;
    outbox: string;
    receipts: string;
  };
  snapshot: {
    path: string;
    byteLen: number;
    sha256: string;
  };
  inventory: StoreCounts & {
    artifactIndexSha256: string;
  };
  verification: VerificationResult;
  remote: RemoteState;
}

export interface CheckpointResult {
  directory: string;
  reportPath: string;
  report: CheckpointReport;
  hashCache: { hits: number; hashed: number };
  prune: PruneResult | null;
}

function writeAtomic(file: string, content: string | Uint8Array, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writeReport(file: string, report: CheckpointReport): void {
  const content = `${JSON.stringify(report, null, 2)}\n`;
  writeAtomic(file, content);
  writeAtomic(
    `${file}.sha256`,
    `${createHash("sha256").update(content).digest("hex")}  ${path.basename(file)}\n`,
  );
}

function gitState(repoRoot: string): { sha: string | null; dirty: boolean | null } {
  const sha = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const status = spawnSync("git", ["status", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    sha: sha.status === 0 ? sha.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
  };
}

function storeInventory(sqlite: Database): {
  counts: StoreCounts;
  rows: ArtifactRow[];
  artifactIndexSha256: string;
} {
  const counts = sqlite
    .query(
      `SELECT
         (SELECT COUNT(*) FROM runs) AS runs,
         (SELECT COUNT(*) FROM source_documents) AS documents,
         (SELECT COUNT(*) FROM artifacts) AS artifacts,
         (SELECT COALESCE(SUM(byte_len), 0) FROM artifacts) AS artifact_bytes`,
    )
    .get() as StoreCounts;
  const rows = sqlite
    .query("SELECT sha256, byte_len, storage_path FROM artifacts ORDER BY sha256")
    .all() as ArtifactRow[];
  const digest = createHash("sha256");
  for (const row of rows) {
    digest.update(`${row.sha256}\0${row.byte_len}\0${row.storage_path}\n`);
  }
  return { counts, rows, artifactIndexSha256: digest.digest("hex") };
}

function sampleArtifacts(rows: ArtifactRow[], artifactRoot: string): ArtifactRow[] {
  const candidates = rows.filter((row) => row.byte_len <= 8 * 1024 * 1024);
  if (candidates.length <= 5) return candidates;
  const indices = [0, 0.25, 0.5, 0.75, 1].map((fraction) =>
    Math.min(candidates.length - 1, Math.floor((candidates.length - 1) * fraction)),
  );
  return [...new Set(indices)]
    .map((index) => candidates[index])
    .filter((row) => {
      const file = path.join(artifactRoot, row.storage_path);
      return fs.existsSync(file);
    });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function createCheckpoint(options: {
  paths: ResultStorePaths;
  repoRoot: string;
  reason: string;
  localOnly?: boolean;
  /**
   * Unveränderte, höchstens sieben Tage zuvor gehashte Artefakte aus dem Hash-Cache bestätigen
   * statt neu zu lesen. Ohne diese Option bleibt es bei der vollständigen Hashprüfung; der Cache
   * wird in beiden Fällen fortgeschrieben.
   */
  useHashCache?: boolean;
  /** Nach erfolgreichem Checkpoint lokale Vollkopien nach der Aufbewahrungsregel löschen. */
  prune?: boolean;
}): Promise<CheckpointResult> {
  const lock = acquireCheckpointLock(options.paths.checkpoints);
  let temporaryDirectory: string | null = null;
  try {
    const createdAt = new Date().toISOString();
    const checkpointId = `${createdAt.replaceAll(":", "-")}-${process.pid}`;
    const directory = path.join(options.paths.checkpoints, checkpointId);
    temporaryDirectory = `${directory}.tmp`;
    fs.mkdirSync(temporaryDirectory, { recursive: false, mode: 0o700 });
    const snapshotPath = path.join(temporaryDirectory, "results.sqlite");

    const hashCache = ArtifactHashCache.load(
      path.join(options.paths.checkpoints, ARTIFACT_HASH_CACHE_FILE),
      { ignorePrevious: !options.useHashCache },
    );
    const sqlite = openDatabase(options.paths.database);
    let verification: VerificationResult;
    let inventory: ReturnType<typeof storeInventory>;
    try {
      checkpoint(sqlite);
      verification = await verifyStore(sqlite, options.paths, true, hashCache);
      inventory = storeInventory(sqlite);
      if (verification.hashVerified !== inventory.counts.artifacts) {
        throw new Error(
          `Vollprüfung erfasste ${verification.hashVerified} von ${inventory.counts.artifacts} Artefakten.`,
        );
      }
      snapshotDatabase(sqlite, snapshotPath);
    } finally {
      sqlite.close();
    }
    hashCache.save();

    const snapshotDigest = hashFileWithSize(snapshotPath);
    const snapshot = openDatabase(snapshotPath, true);
    try {
      await verifyStore(snapshot, options.paths, false);
    } finally {
      snapshot.close();
    }

    const report: CheckpointReport = {
      schemaVersion: "result-store-checkpoint-v1",
      checkpointId,
      reason: options.reason,
      createdAt,
      completedAt: null,
      git: gitState(options.repoRoot),
      source: {
        database: options.paths.database,
        artifactRoot: options.paths.artifacts,
        outbox: options.paths.outbox,
        receipts: options.paths.receipts,
      },
      snapshot: {
        path: path.join(directory, "results.sqlite"),
        byteLen: snapshotDigest.bytes,
        sha256: snapshotDigest.sha256,
      },
      inventory: {
        ...inventory.counts,
        artifactIndexSha256: inventory.artifactIndexSha256,
      },
      verification,
      remote: options.localOnly
        ? { status: "skipped", reason: "Explizit mit --local-only angefordert." }
        : { status: "pending" },
    };
    const temporaryReport = path.join(temporaryDirectory, "checkpoint.json");
    writeReport(temporaryReport, report);
    fs.renameSync(temporaryDirectory, directory);
    temporaryDirectory = null;
    const reportPath = path.join(directory, "checkpoint.json");

    if (!options.localOnly) {
      const backupPaths = [
        directory,
        options.paths.artifacts,
        options.paths.receipts,
        options.paths.outbox,
      ].filter((entry) => fs.existsSync(entry));
      const verificationFiles = [
        { path: report.snapshot.path, sha256: report.snapshot.sha256 },
        ...sampleArtifacts(inventory.rows, options.paths.artifacts).map((row) => ({
          path: path.join(options.paths.artifacts, row.storage_path),
          sha256: row.sha256,
        })),
      ];
      try {
        const remote = await backupAndVerifyRemote({
          checkpointId,
          backupPaths,
          verificationFiles,
        });
        report.remote = { status: "verified", ...remote };
      } catch (error) {
        report.remote = { status: "failed", error: message(error) };
        report.completedAt = new Date().toISOString();
        writeReport(reportPath, report);
        throw new Error(
          `Lokaler Checkpoint ${directory} ist vollständig, aber das Remote-Backup schlug fehl: ${message(error)}`,
        );
      }
    }

    report.completedAt = new Date().toISOString();
    writeReport(reportPath, report);
    const prune =
      options.prune === false
        ? null
        : pruneCheckpointsLocked(options.paths.checkpoints, { dryRun: false });
    return {
      directory,
      reportPath,
      report,
      hashCache: { hits: hashCache.hits, hashed: hashCache.hashed },
      prune,
    };
  } finally {
    if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    releaseCheckpointLock(lock);
  }
}
