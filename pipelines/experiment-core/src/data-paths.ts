import * as os from "node:os";
import * as path from "node:path";

/** Externe, persistente Datenwurzel. Das Git-Repository enthält ausschließlich Code und Schema. */
export function researchDataRoot(): string {
  return path.resolve(
    process.env.MA_DATA_ROOT ?? path.join(os.homedir(), "ma-data", "masterarbeit"),
  );
}

/** Temporäre, nach bestätigter Ingestion löschbare Dateibündel neuer Experimentläufe. */
export function resultOutboxRoot(): string {
  return path.resolve(process.env.RESULT_OUTBOX_ROOT ?? path.join(researchDataRoot(), "outbox"));
}

/** Ephemere Checkouts, Dependency-Caches und Arbeitsbäume des Versions-Harness. */
export function versionWorkRoot(): string {
  return path.resolve(
    process.env.VERSION_HARNESS_WORK_ROOT ??
      path.join(researchDataRoot(), "work", "version-harness"),
  );
}

/** Materialisierte Kandidaten-, Korpus- und versiegelte Inputartefakte außerhalb von Git. */
export function researchCandidatesRoot(): string {
  return path.resolve(
    process.env.CANDIDATES_ROOT ?? path.join(researchDataRoot(), "decisions", "candidates"),
  );
}

/** Replay bundles of continued runs, addressed by content hash (`execution.replay`). */
export function replayBundleRoot(): string {
  return path.resolve(process.env.REPLAY_BUNDLE_ROOT ?? path.join(researchDataRoot(), "replay"));
}

export function replayBundlePath(bundleSha256: string, root = replayBundleRoot()): string {
  return path.join(root, `${bundleSha256}.json`);
}

/**
 * Löst historische, repo-relative Forschungsdatenpfade auf die externe Datenwurzel um.
 *
 * Alte Matrix-Spezifikationen bleiben damit reproduzierbar, obwohl ihre Provenienz noch
 * `decisions/candidates`, `pipelines/version-harness/work` oder `runs` nennt. Andere relative
 * Pfade bleiben bewusst relativ zum Repository, damit versionierte Code- und Konfigurationspfade
 * weiterhin funktionieren.
 */
export function resolveResearchDataPath(repoRoot: string, raw: string): string {
  if (path.isAbsolute(raw)) return path.resolve(raw);

  const normalized = raw.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const mappings: Array<[prefix: string, root: string]> = [
    ["decisions/candidates", researchCandidatesRoot()],
    ["pipelines/version-harness/work", versionWorkRoot()],
    ["runs", path.join(resultOutboxRoot(), "runs")],
  ];
  for (const [prefix, root] of mappings) {
    if (normalized === prefix) return root;
    if (normalized.startsWith(`${prefix}/`)) {
      return path.join(root, normalized.slice(prefix.length + 1));
    }
  }
  return path.resolve(repoRoot, raw);
}

/** Repo-Pfade relativ, externe Pfade eindeutig absolut in Provenienzdateien schreiben. */
export function provenancePath(repoRoot: string, absolutePath: string): string {
  const absolute = path.resolve(absolutePath);
  const relative = path.relative(path.resolve(repoRoot), absolute);
  return relative.startsWith("..") || path.isAbsolute(relative)
    ? absolute
    : relative.split(path.sep).join("/");
}
