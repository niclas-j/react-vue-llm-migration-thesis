import * as fs from "node:fs";
import * as path from "node:path";

export const DISPOSABLE_REPOSITORY_PATHS = [
  "repo",
  "before",
  "after",
  "qualification-workers",
  "qualification-runs",
  "qualification-batches",
] as const;

/**
 * Entfernt ausschließlich rekonstruierbare Repository-Arbeitsdaten. Ergebnisartefakte,
 * Diagnoselogs und die kleinen Preflight-/Validation-/Symbol-Dokumente bleiben bestehen.
 */
export function disposeRepositoryWorkspace(workdir: string): string[] {
  const removed: string[] = [];
  for (const name of DISPOSABLE_REPOSITORY_PATHS) {
    const target = path.join(workdir, name);
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
