import * as path from "node:path";
import { researchDataRoot } from "../../experiment-core/src/index.js";

export interface ResultStorePaths {
  root: string;
  database: string;
  artifacts: string;
  outbox: string;
  exports: string;
  backups: string;
  checkpoints: string;
  receipts: string;
}

/**
 * Alle veränderlichen Forschungsdaten liegen absichtlich außerhalb des Git-Repositories.
 * MA_DATA_ROOT kann später auf eine größere Platte umgebogen werden, ohne das Schema zu ändern.
 */
export function resultStorePaths(root = process.env.MA_DATA_ROOT): ResultStorePaths {
  const resolvedRoot = root === undefined ? researchDataRoot() : path.resolve(root);
  return {
    root: resolvedRoot,
    database: path.resolve(
      process.env.RESULTS_DB ?? path.join(resolvedRoot, "db", "results.sqlite"),
    ),
    artifacts: path.resolve(
      process.env.RESULT_ARTIFACTS_ROOT ?? path.join(resolvedRoot, "artifacts", "sha256"),
    ),
    outbox: path.resolve(process.env.RESULT_OUTBOX_ROOT ?? path.join(resolvedRoot, "outbox")),
    exports: path.resolve(path.join(resolvedRoot, "exports")),
    backups: path.resolve(path.join(resolvedRoot, "backups")),
    checkpoints: path.resolve(path.join(resolvedRoot, "checkpoints")),
    receipts: path.resolve(path.join(resolvedRoot, "receipts")),
  };
}

export function artifactRelativePath(sha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`Ungültiger SHA-256: ${sha256}`);
  return path.join(sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}
