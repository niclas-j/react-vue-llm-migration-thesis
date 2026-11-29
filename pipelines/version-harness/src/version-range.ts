/**
 * Liest die deklarierte Hauptversion eines npm-Versionsbereichs. Anders als eine Suche nach
 * beliebigen Ziffern darf dabei eine Minor-Version (z. B. die `2` in `^3.2.47`) nie als Major
 * interpretiert werden.
 */
export function declaredMajor(range: string | null | undefined): number | null {
  if (!range) return null;
  let normalized = range.trim();

  // npm-Aliase wie `npm:vue@^2.7.16` und Workspace-Protokolle auf den eigentlichen Bereich
  // reduzieren. Git-/Datei-URLs und Tags ohne Versionszahl bleiben bewusst ungeeignet.
  if (normalized.startsWith("npm:")) {
    const separator = normalized.lastIndexOf("@");
    if (separator > "npm:".length) normalized = normalized.slice(separator + 1);
  }
  normalized = normalized.replace(/^workspace:/, "").trim();

  const match = normalized.match(/^[~^<>=!\s]*v?(\d+)(?=[.\-xX*\s]|$)/);
  return match ? Number(match[1]) : null;
}

/**
 * Bestimmt die im historischen Projekt tatsächlich installierte Framework-Version. Bei
 * Bibliotheken beschreibt peerDependencies nur die zulässige Consumer-Spanne; für deren eigene
 * Build-/Testsuite ist eine vorhandene dependency oder devDependency die stärkere Evidenz.
 */
export function installedDependencyRange(pkg: any, name: string): string | null {
  for (const dependencies of [pkg?.dependencies, pkg?.devDependencies, pkg?.peerDependencies]) {
    const value = dependencies?.[name];
    if (typeof value === "string") return value;
  }
  return null;
}
