/**
 * Fills `static-gate-peer-snapshot.json` with the npm peerDependencies of every removed package a
 * static-gate report saw without lockfile peer data. One-off and networked (`npm view`); the gates
 * themselves only read the committed snapshot.
 *
 *   npm run peer-snapshot -- --report=/var/tmp/static-gates-v7b-dryrun/vue-2-to-3/static-gates-report.jsonl [--report=…]
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import {
  PEER_SNAPSHOT_PATH,
  type PeerSnapshot,
  type PeerSnapshotEntry,
} from "./static-gate-rules.js";

interface Wanted {
  name: string;
  spec: string;
}

export function wantedPeerLookups(reportLines: string[]): Wanted[] {
  const wanted = new Map<string, Wanted>();
  for (const line of reportLines) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    for (const check of row.checks ?? []) {
      if (check.gate !== "G5" || check.reason !== "dependency-removed") continue;
      const details = check.details ?? {};
      if (details.peerSource === "lockfile" || typeof details.package !== "string") continue;
      const spec: unknown = details.beforeVersion ?? details.before;
      if (typeof spec !== "string" || !spec) continue;
      wanted.set(`${details.package}@${spec}`, { name: details.package, spec });
    }
  }
  return [...wanted.values()].sort((a, b) =>
    `${a.name}@${a.spec}`.localeCompare(`${b.name}@${b.spec}`),
  );
}

/** Highest published version matching `spec` with its peerDependencies, from `npm view --json`. */
export function snapshotEntryFromNpmView(output: string): PeerSnapshotEntry | null {
  if (!output.trim()) return null;
  const parsed = JSON.parse(output);
  // Without any peerDependencies npm prints only the version string instead of an object.
  const entries = (Array.isArray(parsed) ? parsed : [parsed])
    .map((entry) => (typeof entry === "string" ? { version: entry } : entry))
    .filter((entry) => entry && typeof entry === "object" && typeof entry.version === "string");
  if (!entries.length) return null;
  const best = entries.reduce((left, right) =>
    semver.valid(right.version) &&
    semver.valid(left.version) &&
    semver.gt(right.version, left.version)
      ? right
      : left,
  );
  const peers: Record<string, string> = {};
  for (const [key, value] of Object.entries(best.peerDependencies ?? {})) {
    if (typeof value === "string") peers[key] = value;
  }
  return { version: best.version, peerDependencies: peers };
}

function npmView(name: string, spec: string): PeerSnapshotEntry | null {
  try {
    const output = execFileSync(
      "npm",
      ["view", `${name}@${spec}`, "version", "peerDependencies", "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 },
    );
    return snapshotEntryFromNpmView(output);
  } catch {
    return null;
  }
}

function main(): void {
  const reports = process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--report="))
    .map((arg) => arg.slice("--report=".length));
  if (!reports.length)
    throw new Error("at least one --report=<static-gates-report.jsonl> is required");
  const lines = reports.flatMap((file) => fs.readFileSync(file, "utf8").split("\n"));
  const snapshot: PeerSnapshot = fs.existsSync(PEER_SNAPSHOT_PATH)
    ? JSON.parse(fs.readFileSync(PEER_SNAPSHOT_PATH, "utf8"))
    : { schemaVersion: "version-static-gate-peer-snapshot-v1", packages: {} };
  const missing: string[] = [];
  let added = 0;
  for (const { name, spec } of wantedPeerLookups(lines)) {
    const key = `${name}@${spec}`;
    if (snapshot.packages[key]) continue;
    if (!semver.validRange(spec, { loose: true })) {
      missing.push(`${key} (not a registry range)`);
      continue;
    }
    const entry = npmView(name, spec);
    if (!entry) {
      missing.push(key);
      continue;
    }
    snapshot.packages[key] = entry;
    added++;
  }
  const sorted: PeerSnapshot = {
    schemaVersion: "version-static-gate-peer-snapshot-v1",
    packages: Object.fromEntries(
      Object.entries(snapshot.packages).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  fs.writeFileSync(PEER_SNAPSHOT_PATH, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`peer snapshot: ${added} added, ${Object.keys(sorted.packages).length} total`);
  if (missing.length)
    console.log(`not resolvable (count as not coupled):\n  ${missing.join("\n  ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
