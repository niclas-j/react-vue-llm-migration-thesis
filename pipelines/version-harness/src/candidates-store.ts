/**
 * Gemeinsame Ablage der Discovery-Kandidaten: eine Merge-Regel und eine Snapshot-Auflösung
 * für den Commit- und den PR-Discovery-Pfad.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Candidate } from "./types.js";

export const CANDIDATE_SCHEMA = "version-candidate-v2";

export interface MergeCandidatesOptions {
  /**
   * Discovery-Pfad, dessen Altbestand vollständig verworfen wird. Der PR-Pfad liefert einen
   * vollständigen qualifizierten Snapshot; ohne dieses Verwerfen überleben nach einer
   * Gate-Korrektur ungültig gewordene Treffer.
   */
  replaceSource?: string;
  /**
   * Unlesbares oder strukturell falsches Altmanifest tolerieren statt daran zu scheitern.
   * Der Commit-Pfad übernimmt es dann nicht still, bleibt aber schreibbar.
   */
  tolerateUnreadable?: boolean;
}

function readExisting(file: string, options: MergeCandidatesOptions): Candidate[] {
  if (!fs.existsSync(file)) return [];
  const parse = (): Candidate[] => {
    const existing = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(existing)) throw new Error(`Kandidatenmanifest ist keine Liste: ${file}`);
    return existing as Candidate[];
  };
  if (!options.tolerateUnreadable) return parse();
  try {
    return parse();
  } catch {
    return [];
  }
}

export function mergeCandidates(
  existing: readonly Candidate[],
  incoming: readonly Candidate[],
  options: MergeCandidatesOptions = {},
): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const candidate of existing) {
    if (candidate?.schemaVersion !== CANDIDATE_SCHEMA || !candidate.full_name) continue;
    if (options.replaceSource && candidate.discovery?.pairDiscovery === options.replaceSource) {
      continue;
    }
    unique.set(candidate.full_name, candidate);
  }
  for (const candidate of incoming) unique.set(candidate.full_name, candidate);
  return [...unique.values()].sort(
    (left, right) => right.stars - left.stars || left.full_name.localeCompare(right.full_name),
  );
}

export function writeCandidates(
  file: string,
  candidates: readonly Candidate[],
  options: MergeCandidatesOptions = {},
): void {
  const merged = mergeCandidates(readExisting(file, options), candidates, options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n");
}

export interface SnapshotOptions {
  /** Datei, die ein Snapshotverzeichnis für diesen Discovery-Pfad ausweist. */
  marker?: string;
  /** Benennung in der Fehlermeldung, wenn kein Snapshot existiert. */
  label?: string;
}

export function latestSnapshot(dataRoot: string, options: SnapshotOptions = {}): string {
  const root = path.join(dataRoot, "discovery");
  if (!fs.existsSync(root)) throw new Error(`kein Discovery-Verzeichnis: ${root}`);
  const directories = fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        (!options.marker || fs.existsSync(path.join(root, entry.name, options.marker))),
    )
    .map((entry) => entry.name)
    .sort();
  if (!directories.length) {
    throw new Error(`kein ${options.label ?? "Discovery"}-Snapshot unter ${root}`);
  }
  return path.join(root, directories[directories.length - 1]);
}

export function resolveSnapshot(
  dataRoot: string,
  raw: string,
  options: SnapshotOptions = {},
): string {
  if (raw === "latest") return latestSnapshot(dataRoot, options);
  if (path.isAbsolute(raw) || raw.includes(path.sep)) return path.resolve(raw);
  return path.join(dataRoot, "discovery", raw);
}
