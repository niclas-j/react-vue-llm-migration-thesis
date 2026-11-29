import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile, writeJsonAtomic } from "./fs.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "..", "..", "result-store", "src", "cli.ts");

function enabled(): boolean {
  if (process.env.RESULT_STORE_AUTO_INGEST === "0") return false;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return false;
  return true;
}

export function resolveBunExecutable(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const configured = env.BUN_BIN?.trim();
  if (configured) return configured;
  const userBun = path.join(home, ".bun", "bin", "bun");
  return fs.existsSync(userBun) ? userBun : "bun";
}

/**
 * Übergibt einen finalisierten Lauf synchron an die kanonische SQLite-Ingestion. Bei einem Fehler
 * bleibt das vollständige Outbox-Bündel erhalten und der aufrufende Harness schlägt laut fehl.
 */
export function ingestFinalizedRun(resultFile: string): void {
  if (!enabled()) return;
  if (!fs.existsSync(cli)) throw new Error(`Result-Store-CLI fehlt: ${cli}`);
  const child = spawnSync(resolveBunExecutable(), [cli, "ingest-run", `--file=${resultFile}`], {
    cwd: path.dirname(cli),
    encoding: "utf8",
    env: process.env,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (child.status !== 0) {
    const processFailure = child.error
      ? `${child.error.name}: ${child.error.message}`
      : child.signal
        ? `Signal ${child.signal}`
        : `Exit ${child.status}`;
    throw new Error(
      `SQLite-Ingestion des finalisierten Laufs fehlgeschlagen (${resultFile}):\n` +
        `${child.stderr || child.stdout || processFailure}`,
    );
  }
  writeJsonAtomic(path.join(path.dirname(resultFile), "ingest-receipt.json"), {
    schemaVersion: "result-store-ingest-receipt-v1",
    resultSha256: hashFile(resultFile),
    ingestedAt: new Date().toISOString(),
    database: process.env.RESULTS_DB ?? null,
  });
}
