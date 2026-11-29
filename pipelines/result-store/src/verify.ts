import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { fileIdentity, type ArtifactHashCache, type FileIdentity } from "./artifact-hash-cache";
import { verifyStoredArtifact } from "./artifact-store";
import { foreignKeyViolations, quickCheck } from "./database";
import type { ResultStorePaths } from "./paths";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";

/** Begrenzte Parallelität für den Voll-Hash-Check; rein I/O-gebunden und asynchron lesend. */
const ARTIFACT_HASH_CONCURRENCY = 64;

export interface VerificationResult {
  quickCheck: string;
  foreignKeyViolations: number;
  artifacts: number;
  missingArtifacts: number;
  hashVerified: number;
}

export async function verifyStore(
  sqlite: Database,
  paths: ResultStorePaths,
  fullHashCheck: boolean,
  /** Nur für den Checkpoint: unveränderte, kürzlich geprüfte Artefakte nicht erneut hashen. */
  hashCache?: ArtifactHashCache,
): Promise<VerificationResult> {
  const check = quickCheck(sqlite);
  if (check !== "ok") throw new Error(`SQLite quick_check: ${check}`);
  const foreignKeys = foreignKeyViolations(sqlite);
  if (foreignKeys.length) {
    throw new Error(`${foreignKeys.length} Fremdschlüsselverletzung(en) gefunden.`);
  }
  const rows = sqlite
    .query("SELECT sha256, byte_len, storage_path FROM artifacts ORDER BY sha256")
    .all() as Array<{ sha256: string; byte_len: number; storage_path: string }>;
  let missingArtifacts = 0;
  let hashVerified = 0;
  // Ein stat(2) je Artefakt deckt Existenz und Größe ab; die Größe geht in die Hashprüfung ein.
  const present: Array<{ row: (typeof rows)[number]; size: number; identity: FileIdentity }> = [];
  for (const row of rows) {
    const file = path.join(paths.artifacts, row.storage_path);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.size !== row.byte_len) {
      missingArtifacts++;
      continue;
    }
    present.push({ row, size: stat.size, identity: fileIdentity(stat) });
  }
  if (missingArtifacts)
    throw new Error(`${missingArtifacts} Artefakt(e) fehlen oder sind verkürzt.`);
  if (fullHashCheck) {
    // Cache-Treffer vor dem Pool aussortieren: dessen Vergabe skaliert quadratisch in der Jobzahl.
    const toHash = hashCache
      ? present.filter(
          ({ row, identity }) =>
            !hashCache.verifiedFromCache(row.storage_path, row.sha256, identity),
        )
      : present;
    // Das vollständige Hashen dominiert jeden Checkpoint und ist je Artefakt unabhängig.
    const summary = await runWorkerPool<(typeof present)[number], void>({
      jobs: toHash,
      concurrency: ARTIFACT_HASH_CONCURRENCY,
      failed: () => false,
      execute: async ({ row, size, identity }) => {
        await verifyStoredArtifact(
          paths.artifacts,
          { sha256: row.sha256, byteLen: row.byte_len, storagePath: row.storage_path },
          size,
        );
        hashCache?.recordHashed(row.storage_path, row.sha256, identity);
      },
    });
    hashVerified = present.length - toHash.length + summary.results.length;
  }
  return {
    quickCheck: check,
    foreignKeyViolations: foreignKeys.length,
    artifacts: rows.length,
    missingArtifacts,
    hashVerified,
  };
}
