import * as fs from "node:fs";
import * as path from "node:path";
import { resolveInside } from "../../experiment-core/src/fs.js";
import { writeFilesTransactionally } from "../../experiment-core/src/model-output.js";
export {
  validateExpectedFiles,
  type ValidatedOutputFiles,
} from "../../experiment-core/src/model-output.js";
export { writeFilesTransactionally };

export interface MigrationFilePair {
  before: string | null;
  after: string;
}

export interface ValidatedChangedFiles {
  accepted: Map<string, string>;
  unexpected: string[];
}

/**
 * Akzeptiert eine nicht notwendigerweise vollständige Teilmenge der Closure. Nicht ausgegebene
 * Dateien bleiben im transplantierten Before-Stand; die Tests entscheiden, ob weitere Dateien
 * migriert werden müssen.
 */
export function validateChangedFiles(
  parsed: Map<string, string>,
  allowedFiles: string[],
): ValidatedChangedFiles {
  const allowed = new Set(allowedFiles);
  const accepted = new Map<string, string>();
  const unexpected: string[] = [];
  for (const [relative, content] of parsed) {
    if (allowed.has(relative)) accepted.set(relative, content);
    else unexpected.push(relative);
  }
  return { accepted, unexpected: unexpected.sort() };
}

/**
 * Setzt die komplette Task-Closure im Zielbaum auf den Before-Stand zurück. Damit bleiben
 * ausgelassene Modell-Dateien echte Quellfassungen statt verdeckter Gold-Implementierungen.
 */
export function transplantBeforeClosure(
  beforeDir: string,
  treeDir: string,
  filePairs: MigrationFilePair[],
): void {
  const writes = new Map<string, string>();
  const removals: string[] = [];
  const seenTargets = new Set<string>();
  for (const pair of filePairs) {
    const target = resolveInside(treeDir, pair.after, "Unsicherer Closure-Zielpfad");
    if (seenTargets.has(target)) throw new Error(`Doppelter Closure-Zielpfad: ${pair.after}`);
    seenTargets.add(target);
    if (pair.before === null) {
      removals.push(target);
      continue;
    }
    const source = resolveInside(beforeDir, pair.before, "Unsicherer Closure-Quellpfad");
    const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) {
      throw new Error(`Closure-Quelldatei fehlt: ${pair.before}`);
    }
    const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (targetStat?.isSymbolicLink()) {
      throw new Error(`Closure-Zieldatei ist ein Symlink: ${pair.after}`);
    }
    writes.set(pair.after, fs.readFileSync(source, "utf8"));
  }
  writeFilesTransactionally(treeDir, writes);
  for (const target of removals) fs.rmSync(target, { force: true });
}
