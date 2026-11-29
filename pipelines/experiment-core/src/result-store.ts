import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonFileIfExists, writeFileAtomic, writeJsonAtomic } from "./fs.js";
import { ingestFinalizedRun } from "./result-store-client.js";

export interface FinalizeRunOptions {
  runDir: string;
  result: unknown;
  supportingFiles?: Record<string, string | Buffer>;
  resultFileName?: string;
}

/**
 * Veröffentlicht einen Lauf fail-closed: erst alle Begleitdateien, zuletzt das Resultat als
 * atomarer Completion-Marker. Ein bereits finalisierter Lauf wird nie überschrieben.
 */
export function finalizeRun(options: FinalizeRunOptions): string {
  const resultFile = path.join(options.runDir, options.resultFileName ?? "run-result.json");
  if (fs.existsSync(resultFile)) {
    throw new Error(`Finalisierter Lauf darf nicht überschrieben werden: ${resultFile}`);
  }
  for (const [relative, content] of Object.entries(options.supportingFiles ?? {})) {
    const target = path.resolve(options.runDir, relative);
    if (
      target === path.resolve(options.runDir) ||
      !target.startsWith(path.resolve(options.runDir) + path.sep)
    ) {
      throw new Error(`Begleitdatei verlässt das Laufverzeichnis: ${relative}`);
    }
    writeFileAtomic(target, content);
  }
  writeJsonAtomic(resultFile, options.result);
  ingestFinalizedRun(resultFile);
  return resultFile;
}

export function finalizedResult<T = unknown>(
  runDir: string,
  isComplete: (value: T) => boolean,
): T | null {
  const value = readJsonFileIfExists<T>(path.join(runDir, "run-result.json"));
  return value !== null && isComplete(value) ? value : null;
}
