import * as fs from "node:fs";
import * as path from "node:path";
import {
  EXPERIMENT_RESUME_SCHEMA,
  finalizedRunDisposition,
  hashFile,
  loadExperimentResumeFile,
  parseResultBundleManifest,
  readJsonFile,
  resolveInside,
  resumeRunKey,
  resumeSelectionKeys,
  writeJsonAtomic,
  type ExperimentResumeSelection,
} from "../../experiment-core/src/index.js";

export interface ResumePlanReport {
  outputPath: string;
  selection: ExperimentResumeSelection;
  /** Alle Einzelläufe des Quellbundles — die Auswahl ist eine Teilmenge davon. */
  totalRuns: number;
}

/**
 * Liest ein abgeschlossenes Result-Bundle — auch ein Fortsetzungsbundle — und wählt die Läufe aus, deren Abbruch an der
 * Ausführungsumgebung lag (`terminal.resume === "retryable"`, `outcome === "not-evaluable"`).
 * Das volle `validateResultBundle` bleibt außen vor: es hasht das gesamte Inventar, während hier
 * nur Manifest und Einzelergebnisse gebraucht werden. In einer Kette bleibt `sourceExperimentId`
 * dieselbe; `sourceResultManifestSha256` bindet die Auswahl an das Fortsetzungsbundle, dessen
 * nicht auswertbare Zeilen die nächste Ingestion ersetzt.
 */
export function planResume(options: { bundleRoot: string; outputPath: string }): ResumePlanReport {
  const bundleRoot = path.resolve(options.bundleRoot);
  const manifestPath = path.join(bundleRoot, "result-manifest.json");
  const manifest = parseResultBundleManifest(readJsonFile(manifestPath));
  // Ein Fortsetzungsbundle ist eine gültige Quelle (Kette); seine Auswahl muss aber in sich
  // stimmen, sonst zeigt die nächste Supersession auf Läufe eines anderen Experiments.
  if (manifest.resume && manifest.resume.sourceExperimentId !== manifest.experimentId) {
    throw new Error(
      `Fortsetzungsbundle ${manifestPath} nennt fremde Quelle ` +
        `${manifest.resume.sourceExperimentId} (Experiment ${manifest.experimentId})`,
    );
  }
  const runFiles = manifest.files
    .map((entry) => entry.path)
    .filter((file) => file.startsWith("runs/") && file.endsWith("/run-result.json"))
    .sort();
  if (!runFiles.length) throw new Error(`Result-Bundle ohne Einzelläufe: ${bundleRoot}`);
  const runs = runFiles
    .map((file) => readJsonFile<Record<string, any>>(resolveInside(bundleRoot, file, "Einzellauf")))
    .filter(
      (result) =>
        finalizedRunDisposition(result) === "retryable" &&
        result.terminal?.outcome === "not-evaluable",
    )
    .map((result) => ({
      taskId: String(result.taskId),
      replicate: Number(result.repetition ?? result.config?.replicate ?? 1),
    }));
  if (manifest.resume) {
    const chosen = resumeSelectionKeys(manifest.resume);
    const outside = runs.filter((run) => !chosen.has(resumeRunKey(run.taskId, run.replicate)));
    if (outside.length) {
      throw new Error(
        `Fortsetzungsbundle ${bundleRoot} enthält Läufe außerhalb seiner Auswahl: ` +
          outside.map((run) => resumeRunKey(run.taskId, run.replicate)).join(", "),
      );
    }
  }
  if (!runs.length) {
    throw new Error(
      `Kein wiederholbarer Lauf in ${bundleRoot}: alle ${runFiles.length} Läufe sind abgeschlossen`,
    );
  }
  const selection: ExperimentResumeSelection = {
    schemaVersion: EXPERIMENT_RESUME_SCHEMA,
    sourceExperimentId: manifest.experimentId,
    sourceResultManifestSha256: hashFile(manifestPath),
    sourceRunBundleContentSha256: manifest.runBundleContentSha256,
    runs,
  };
  const outputPath = path.resolve(options.outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  writeJsonAtomic(outputPath, selection);
  // Gegenprobe mit demselben Loader, den der Container benutzt: die Datei muss ihn passieren.
  return {
    outputPath,
    selection: loadExperimentResumeFile(outputPath),
    totalRuns: runFiles.length,
  };
}
