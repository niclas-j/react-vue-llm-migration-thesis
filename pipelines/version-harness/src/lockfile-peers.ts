/**
 * Resolved version and peerDependencies of one package from a committed lockfile (npm, yarn,
 * pnpm). Used by static gate G5 to decide whether a removed package was coupled to the framework
 * major. Pure text parsing: no install, no registry.
 */
import * as path from "node:path";
import semver from "semver";

export interface LockedPackage {
  version: string | null;
  /** null when the lockfile format does not record peer dependencies (yarn v1, npm v1). */
  peerDependencies: Record<string, string> | null;
  source: "package-lock" | "yarn" | "pnpm";
}

export interface LockfileReader {
  read(rel: string): string | null;
}

function joinRel(packageRoot: string, rel: string): string {
  return path.posix.normalize(packageRoot === "." ? rel : `${packageRoot}/${rel}`);
}

function pickVersion(versions: string[], range: string | undefined): string | null {
  const valid = [...new Set(versions.filter((version) => semver.valid(version)))];
  if (!valid.length) return versions[0] ?? null;
  if (range && semver.validRange(range)) {
    const matching = semver.maxSatisfying(valid, range);
    if (matching) return matching;
  }
  return valid.length === 1 ? valid[0] : semver.rsort(valid)[0];
}

function stringRecord(value: unknown): Record<string, string> {
  const record: Record<string, string> = {};
  if (!value || typeof value !== "object") return record;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") record[key] = entry;
  }
  return record;
}

function fromPackageLock(content: string, packageRoot: string, name: string): LockedPackage | null {
  let lock: any;
  try {
    lock = JSON.parse(content);
  } catch {
    return null;
  }
  const packages = lock?.packages;
  if (packages && typeof packages === "object") {
    const keys =
      packageRoot === "."
        ? [`node_modules/${name}`]
        : [`${packageRoot}/node_modules/${name}`, `node_modules/${name}`];
    for (const key of keys) {
      const entry = packages[key];
      if (entry && typeof entry === "object") {
        return {
          version: typeof entry.version === "string" ? entry.version : null,
          peerDependencies: stringRecord(entry.peerDependencies),
          source: "package-lock",
        };
      }
    }
  }
  const legacy = lock?.dependencies?.[name];
  if (legacy && typeof legacy === "object") {
    return {
      version: typeof legacy.version === "string" ? legacy.version : null,
      peerDependencies: null,
      source: "package-lock",
    };
  }
  return null;
}

interface YamlBlock {
  key: string;
  lines: string[];
}

/** Top-level blocks of a YAML-like lockfile section (`key:` at the given indent). */
function blocksAt(lines: string[], indent: number): YamlBlock[] {
  const blocks: YamlBlock[] = [];
  const prefix = " ".repeat(indent);
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const depth = line.length - line.trimStart().length;
    if (depth === indent && line.startsWith(prefix) && /:\s*$/.test(line)) {
      blocks.push({ key: line.trim().replace(/:\s*$/, ""), lines: [] });
    } else if (depth > indent && blocks.length) {
      blocks[blocks.length - 1].lines.push(line);
    } else if (depth <= indent) {
      blocks.push({ key: line.trim(), lines: [] });
    }
  }
  return blocks;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return /^(['"]).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

function scalar(lines: string[], key: string): string | null {
  const pattern = new RegExp(`^\\s+${key}:?\\s+(.+)$`);
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return unquote(match[1]);
  }
  return null;
}

function mapping(lines: string[], key: string): Record<string, string> | null {
  const start = lines.findIndex((line) => new RegExp(`^\\s+${key}:\\s*$`).test(line));
  if (start < 0) return null;
  const depth = lines[start].length - lines[start].trimStart().length;
  const record: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (line.length - line.trimStart().length <= depth) break;
    const match = /^\s+(['"]?)([^'":]+?|@[^'":]+?)\1:?\s+(.+)$/.exec(line);
    if (match) record[match[2]] = unquote(match[3]);
  }
  return record;
}

function headerSpecs(key: string): Array<{ name: string; range: string }> {
  return unquote(key)
    .split(/,\s*/)
    .map(unquote)
    .map((spec) => {
      const at = spec.lastIndexOf("@");
      if (at <= 0) return { name: spec, range: "" };
      return { name: spec.slice(0, at), range: spec.slice(at + 1).replace(/^npm:/, "") };
    });
}

function fromYarnLock(content: string, name: string, range?: string): LockedPackage | null {
  const lines = content.split(/\r?\n/);
  const candidates = blocksAt(lines, 0).filter((block) =>
    headerSpecs(block.key).some((spec) => spec.name === name),
  );
  if (!candidates.length) return null;
  const exact = candidates.find((block) =>
    headerSpecs(block.key).some((spec) => spec.name === name && spec.range === range),
  );
  const versions = candidates.map((block) => scalar(block.lines, "version") ?? "");
  const chosen =
    exact ?? candidates[versions.indexOf(pickVersion(versions, range) ?? "")] ?? candidates[0];
  const berry = /^__metadata:/m.test(content);
  return {
    version: scalar(chosen.lines, "version"),
    peerDependencies: berry ? (mapping(chosen.lines, "peerDependencies") ?? {}) : null,
    source: "yarn",
  };
}

/** `/name@1.2.3`, `/name/1.2.3`, `name@1.2.3`, each optionally followed by `(peer...)`/`_peer`. */
function pnpmKey(key: string): { name: string; version: string } | null {
  const clean = unquote(key)
    .replace(/^\//, "")
    .replace(/[(_].*$/, "");
  const at = clean.lastIndexOf("@");
  if (at > 0) return { name: clean.slice(0, at), version: clean.slice(at + 1) };
  const slash = clean.lastIndexOf("/");
  if (slash > 0) return { name: clean.slice(0, slash), version: clean.slice(slash + 1) };
  return null;
}

function fromPnpmLock(content: string, name: string, range?: string): LockedPackage | null {
  const lines = content.split(/\r?\n/);
  const section = (title: string): string[] => {
    const start = lines.findIndex((line) => line === `${title}:`);
    if (start < 0) return [];
    const end = lines.findIndex((line, index) => index > start && /^\S/.test(line));
    return lines.slice(start + 1, end < 0 ? undefined : end);
  };
  const entries = blocksAt(section("packages"), 2)
    .map((block) => ({ block, key: pnpmKey(block.key) }))
    .filter((entry) => entry.key?.name === name);
  if (!entries.length) return null;
  const version = pickVersion(
    entries.map((entry) => entry.key!.version),
    range,
  );
  const chosen = entries.find((entry) => entry.key!.version === version) ?? entries[0];
  return {
    version: chosen.key!.version,
    peerDependencies: mapping(chosen.block.lines, "peerDependencies") ?? {},
    source: "pnpm",
  };
}

/** The before-tree lockfile entry of `name`, looked up at the package root, then the repo root. */
export function lockedPackage(
  reader: LockfileReader,
  packageRoot: string,
  name: string,
  range?: string,
): LockedPackage | null {
  const roots = packageRoot === "." ? ["."] : [packageRoot, "."];
  for (const root of roots) {
    const npm = reader.read(joinRel(root, "package-lock.json"));
    if (npm) {
      const found = fromPackageLock(npm, root === "." ? packageRoot : ".", name);
      if (found) return found;
    }
    const pnpm = reader.read(joinRel(root, "pnpm-lock.yaml"));
    if (pnpm) {
      const found = fromPnpmLock(pnpm, name, range);
      if (found) return found;
    }
    const yarn = reader.read(joinRel(root, "yarn.lock"));
    if (yarn) {
      const found = fromYarnLock(yarn, name, range);
      if (found) return found;
    }
  }
  return null;
}
