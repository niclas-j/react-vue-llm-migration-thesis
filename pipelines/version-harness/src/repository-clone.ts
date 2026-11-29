/**
 * Klont nur Commit- und Baumobjekte. Die fuer die beiden festgeschriebenen
 * Migrations-SHAs benoetigten Blobs laedt Git beim Materialisieren der
 * Worktrees nach; die gesamte historische Blob-Menge des Repositories wird
 * nicht Teil des lokalen Harness-Arbeitsverzeichnisses.
 */
export function repositoryCloneArgs(
  repository: string,
  destination: string,
  remoteUrl = `https://github.com/${repository}.git`,
): string[] {
  return ["clone", "--filter=blob:none", "--no-checkout", remoteUrl, destination];
}
