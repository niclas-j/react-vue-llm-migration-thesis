import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const DEFAULT_MANIFEST = path.resolve(
  REPO_ROOT,
  "decisions",
  "candidates",
  "version-migrations",
  "vue-2-to-3",
  "candidates.json",
);

/** Ohne Override wird das kanonische Vue-Kandidatenmanifest verwendet. */
export function candidateManifestPath(raw?: string): string {
  return raw ? (path.isAbsolute(raw) ? raw : path.resolve(REPO_ROOT, raw)) : DEFAULT_MANIFEST;
}
