/**
 * Harness-Git-Zustand (Commit-SHA + dirty) als geteilter Baustein für die Provenienz. Eine Quelle
 * für migration/batch.ts (Batch-Meta) und migration/run.ts (Harness-SHA je Lauf, Protokoll 09)
 * — separate Kopien würden bei Anpassungen auseinanderlaufen.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGitProvenance } from "../../experiment-core/src/provenance.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", ".."); // pipelines/harness/shared -> repo-root

export const FRAMEWORK_RELEVANT_PREFIXES = [
  "pipelines/harness/",
  "pipelines/experiment-core/",
  "decisions/candidates/sealed/",
  "runs/",
] as const;

export function gitState(cwd: string = REPO_ROOT): {
  head: string;
  dirty: boolean;
  dirtyFiles: string[];
} {
  const provenance = resolveGitProvenance(cwd, FRAMEWORK_RELEVANT_PREFIXES);
  return { head: provenance.sha, dirty: provenance.dirty, dirtyFiles: provenance.dirtyFiles };
}
