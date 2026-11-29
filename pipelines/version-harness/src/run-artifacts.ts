import * as fs from "node:fs";
import * as path from "node:path";
import {
  removeRunPaths,
  snapshotArtifacts,
  type ArtifactSource,
} from "../../experiment-core/src/artifact-store.js";
import { readJsonFileIfExists } from "../../experiment-core/src/fs.js";
import { repoSlug } from "./config.js";

export interface ArtifactFilePair {
  before: string | null;
  after: string;
}

export interface RunArtifactEntry {
  path: string;
  sourcePath: string;
  category: "source" | "model" | "test";
  sha256: string;
  bytes: number;
}

/**
 * Sichert die für eine spätere Auswertung benötigten Dateien als atomaren Snapshot.
 * Erst ein vollständig aufgebautes Staging-Verzeichnis wird als artifacts/ sichtbar.
 */
export function snapshotRunArtifacts(options: {
  runDir: string;
  beforeDir: string;
  treeDir: string;
  filePairs: ArtifactFilePair[];
  testFiles: string[];
}): { manifestPath: string; manifestSha256: string; files: RunArtifactEntry[] } {
  const sources: ArtifactSource[] = [];
  const add = (
    sourceRoot: string,
    relative: string,
    targetRelative: string,
    category: RunArtifactEntry["category"],
  ): void => {
    sources.push({
      sourceRoot,
      sourcePath: relative,
      targetPath: targetRelative,
      category,
    });
  };

  for (const pair of options.filePairs) {
    if (pair.before)
      add(options.beforeDir, pair.before, path.join("code", "before", pair.before), "source");
    add(options.treeDir, pair.after, path.join("code", "after", pair.after), "model");
  }
  for (const testFile of [...new Set(options.testFiles)].sort()) {
    add(options.treeDir, testFile, path.join("tests", testFile), "test");
  }
  const snapshot = snapshotArtifacts({
    runDir: options.runDir,
    schemaVersion: "version-run-artifacts-v1",
    sources,
  });
  return {
    manifestPath: snapshot.manifestPath,
    manifestSha256: snapshot.manifestSha256,
    files: snapshot.files as RunArtifactEntry[],
  };
}

/** Nur der Baum dieses erfolgreich finalisierten Laufs wird entfernt. */
export function removeCompletedRunTree(treeDir: string): void {
  removeRunPaths(path.dirname(treeDir), [path.basename(treeDir)]);
}

export interface RunResultEntry {
  repo: string;
  runId: string;
  path: string;
  result: any;
}

/**
 * Einzige Stelle, die das Layout <workRoot>/<repoSlug>/runs/<runId>/run-result.json kennt.
 * Liest je Repository genau einmal, auch wenn mehrere Tasks dasselbe Repository betreffen.
 */
export function readRunResults(
  workRoot: string,
  repos: Iterable<string>,
): Map<string, RunResultEntry[]> {
  const byRepo = new Map<string, RunResultEntry[]>();
  for (const repo of new Set(repos)) {
    const root = path.join(workRoot, repoSlug(repo), "runs");
    const entries: RunResultEntry[] = [];
    if (fs.existsSync(root)) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = path.join(root, entry.name, "run-result.json");
        entries.push({
          repo,
          runId: entry.name,
          path: file,
          result: readJsonFileIfExists<any>(file),
        });
      }
    }
    byRepo.set(repo, entries);
  }
  return byRepo;
}
