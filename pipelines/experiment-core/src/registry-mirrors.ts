/**
 * Umgebungsreparatur vor Dependency-Installationen: Lockfiles und Registry-Konfigurationen
 * historischer Repositories pinnen Tarballs auf abgeschaltete bzw. zertifikatslose chinesische
 * npm-Spiegel (ENOTFOUND, CERT_HAS_EXPIRED). Die URLs werden auf die offizielle Registry
 * umgeschrieben; Integritätshashes bleiben unverändert, der Paketmanager prüft den Inhalt also
 * weiterhin gegen den eingefrorenen Stand. Validierung (version-harness) und Experiment-
 * Vorbereitung (experiment-container, harness) nutzen dieselbe Funktion, damit ein qualifiziertes
 * Repository im Experiment identisch installierbar bleibt.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const REGISTRY_MIRROR_HOSTS = [
  "registry.nlark.com",
  "registry.npm.taobao.org",
  "npm.taobao.org",
  "registry.npmmirror.com",
  "r.cnpmjs.org",
  "registry.cnpmjs.org",
  "r.npm.taobao.org",
] as const;

export const NPM_REGISTRY_URL = "https://registry.npmjs.org/";

export const REGISTRY_MIRROR_FILE_NAMES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
] as const;

const MIRROR_HOSTS = new Set<string>(REGISTRY_MIRROR_HOSTS);
const FILE_NAMES = new Set<string>(REGISTRY_MIRROR_FILE_NAMES);
const URL_PATTERN = /https?:\/\/[^\s"'`<>,{}()[\]\\]+/gi;
const URL_PARTS = /^(https?):\/\/([^/?#:]+)(?::\d+)?([^?#]*)(\?[^#]*)?(#.*)?$/i;
const NAME_PART = /^[A-Za-z0-9._~-]+$/;
const SEMVER = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;
const UNMATCHED_URL_LIMIT = 20;

export type MirrorUrlRewrite =
  | { kind: "registry" | "tarball"; host: string; url: string }
  | { kind: "unmatched"; host: string; url: null };

/**
 * Normalisiert eine Mirror-URL auf das npmjs-Format. `null`: kein bekannter Spiegelhost.
 * `unmatched`: Spiegelhost, aber weder Registry-Wurzel noch Tarball (etwa Binär-Spiegel).
 */
export function rewriteMirrorUrl(url: string): MirrorUrlRewrite | null {
  const parts = URL_PARTS.exec(url);
  if (!parts) return null;
  const host = parts[2].toLowerCase();
  if (!MIRROR_HOSTS.has(host)) return null;
  const pathname = parts[3].replace(/%2f/gi, "/");
  const fragment = parts[5] ?? "";
  if (pathname === "" || pathname === "/") return { kind: "registry", host, url: NPM_REGISTRY_URL };
  const tarball = normalizedTarballPath(pathname);
  return tarball
    ? { kind: "tarball", host, url: `${NPM_REGISTRY_URL}${tarball.slice(1)}${fragment}` }
    : { kind: "unmatched", host, url: null };
}

function normalizedTarballPath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  const scoped = segments[0]?.startsWith("@");
  const scope = scoped ? segments[0] : null;
  const base = scoped ? segments[1] : segments[0];
  if (!base || !NAME_PART.test(base) || (scope && !NAME_PART.test(scope.slice(1)))) return null;
  const rest = segments.slice(scoped ? 2 : 1);
  if (rest[0] !== "-" && rest[0] !== "download") return null;
  let file = rest.slice(1).join("/");
  if (scope && file.startsWith(`${scope}/`)) file = file.slice(scope.length + 1);
  if (!file.startsWith(`${base}-`) || !file.endsWith(".tgz")) return null;
  const version = file.slice(base.length + 1, -".tgz".length);
  if (!SEMVER.test(version)) return null;
  const name = scope ? `${scope}/${base}` : base;
  return `/${name}/-/${base}-${version}.tgz`;
}

export interface MirrorTextRewrite {
  content: string;
  urlsRewritten: number;
  hosts: Record<string, number>;
  unmatchedUrls: string[];
}

export function rewriteMirrorUrlsInText(
  content: string,
  options: { rewrite?: boolean } = {},
): MirrorTextRewrite {
  const rewrite = options.rewrite ?? true;
  const hosts: Record<string, number> = {};
  const unmatchedUrls: string[] = [];
  let urlsRewritten = 0;
  const next = content.replace(URL_PATTERN, (url) => {
    const result = rewriteMirrorUrl(url);
    if (!result) return url;
    if (result.kind === "unmatched" || !rewrite) {
      unmatchedUrls.push(url);
      return url;
    }
    urlsRewritten++;
    hosts[result.host] = (hosts[result.host] ?? 0) + 1;
    return result.url;
  });
  return { content: next, urlsRewritten, hosts, unmatchedUrls };
}

/**
 * Yarn-Berry-Lockfiles tragen Registry-Pakete ohne URL; URLs stehen dort nur für URL-Abhängigkeiten
 * aus der package.json. Deren Umschreiben entkoppelte Lockfile und Manifest, sie werden daher nur
 * gemeldet. Die Registry selbst kommt bei Berry aus `.yarnrc.yml`.
 */
function isYarnBerryLock(fileName: string, content: string): boolean {
  return fileName === "yarn.lock" && /^__metadata:/m.test(content);
}

export interface RegistryMirrorSummary {
  filesChanged: string[];
  urlsRewritten: number;
  hosts: Record<string, number>;
  unmatched: number;
  unmatchedUrls: string[];
}

export interface RegistryMirrorRepair {
  summary: RegistryMirrorSummary;
  /** Schreibt die Originalbytes aller geänderten Dateien zurück; idempotent. */
  restore(): void;
}

function portable(relative: string): string {
  return relative.split(path.sep).join("/").replace(/^\.\//, "");
}

function isCandidatePath(relative: string): boolean {
  const segments = portable(relative).split("/");
  return (
    FILE_NAMES.has(segments[segments.length - 1]) &&
    !segments.includes("node_modules") &&
    !segments.includes("..") &&
    !path.isAbsolute(relative)
  );
}

/** Lock-/Konfigurationsdateien unterhalb von `root`, nie aus `node_modules` oder `.git`. */
export function registryMirrorCandidateFiles(root: string, files?: Iterable<string>): string[] {
  if (files) return [...new Set([...files].map(portable))].filter(isCandidatePath).sort();
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && FILE_NAMES.has(entry.name))
        found.push(portable(path.relative(root, absolute)));
    }
  };
  visit(root);
  return found.sort();
}

export function emptyRegistryMirrorSummary(): RegistryMirrorSummary {
  return { filesChanged: [], urlsRewritten: 0, hosts: {}, unmatched: 0, unmatchedUrls: [] };
}

/**
 * Schreibt Mirror-URLs in den Lock-/Konfigurationsdateien unterhalb von `root` um. `files`
 * (relativ zu `root`) beschränkt die Kandidaten, etwa auf die in Git versionierten Dateien.
 */
export function rewriteRegistryMirrors(
  root: string,
  options: { files?: Iterable<string> } = {},
): RegistryMirrorRepair {
  const summary = emptyRegistryMirrorSummary();
  const originals = new Map<string, Buffer>();
  const unmatched = new Set<string>();
  for (const relative of registryMirrorCandidateFiles(root, options.files)) {
    const absolute = path.join(root, relative);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      continue;
    }
    // Symlinks könnten aus dem Baum hinauszeigen; versionierte Lockfiles sind reguläre Dateien.
    if (!stat.isFile()) continue;
    const original = fs.readFileSync(absolute);
    const text = original.toString("utf8");
    const result = rewriteMirrorUrlsInText(text, {
      rewrite: !isYarnBerryLock(path.basename(relative), text),
    });
    summary.unmatched += result.unmatchedUrls.length;
    for (const url of result.unmatchedUrls) unmatched.add(url);
    if (!result.urlsRewritten) continue;
    summary.urlsRewritten += result.urlsRewritten;
    for (const [host, count] of Object.entries(result.hosts))
      summary.hosts[host] = (summary.hosts[host] ?? 0) + count;
    fs.writeFileSync(absolute, result.content);
    originals.set(absolute, original);
    summary.filesChanged.push(relative);
  }
  summary.unmatchedUrls = [...unmatched].sort().slice(0, UNMATCHED_URL_LIMIT);
  summary.hosts = Object.fromEntries(
    Object.entries(summary.hosts).sort(([left], [right]) => left.localeCompare(right)),
  );
  return {
    summary,
    restore: () => {
      for (const [absolute, original] of originals) fs.writeFileSync(absolute, original);
      originals.clear();
    },
  };
}

export function hasRegistryMirrorFindings(summary: RegistryMirrorSummary): boolean {
  return summary.urlsRewritten > 0 || summary.unmatched > 0;
}

export function formatRegistryMirrorSummary(summary: RegistryMirrorSummary): string {
  const files = summary.filesChanged.length ? summary.filesChanged.join(", ") : "keine";
  const unmatched = summary.unmatched
    ? `; ${summary.unmatched} Mirror-URLs ohne bekanntes Muster unverändert`
    : "";
  return `${summary.urlsRewritten} Mirror-URLs auf registry.npmjs.org umgeschrieben (Dateien ${files})${unmatched}`;
}
