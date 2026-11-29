import {
  relevantDirtyPaths as filterRelevantDirtyPaths,
  resolveGitProvenance as resolveSharedGitProvenance,
  type GitProvenance,
} from "../../experiment-core/src/provenance.js";

export type { GitProvenance } from "../../experiment-core/src/provenance.js";

/**
 * Nur Änderungen an diesen Pfaden beeinflussen Ausführung oder Provenienz eines
 * Versions-Experiments. Externe Forschungsdaten werden über eigene SHA-256-Fingerprints gebunden
 * und erscheinen deshalb nicht im Git-Dirt. Doku und Skill-Definitionen blockieren den Preflight
 * ebenfalls nicht.
 */
export const RELEVANT_PREFIXES = [
  "pipelines/version-harness/",
  "pipelines/experiment-core/",
  "pipelines/extractor/",
  "pipelines/harness/shared/",
] as const;

/** Reine Filterfunktion über `git status --porcelain`-Ausgabe (testbar ohne Git). */
export function relevantDirtyPaths(porcelain: string): string[] {
  return filterRelevantDirtyPaths(porcelain, RELEVANT_PREFIXES);
}

export function resolveGitProvenance(repoRoot: string): GitProvenance {
  return resolveSharedGitProvenance(repoRoot, RELEVANT_PREFIXES);
}
