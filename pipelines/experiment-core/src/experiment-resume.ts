import * as fs from "node:fs";
import { sha256Bytes } from "./fs.js";
import { integer, record, sha256Hex, string } from "./schema.js";

export const EXPERIMENT_RESUME_SCHEMA = "experiment-resume-v1" as const;
export const EXPERIMENT_RESUME_FILE = "resume.json";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESUME_KEYS = [
  "schemaVersion",
  "sourceExperimentId",
  "sourceResultManifestSha256",
  "sourceRunBundleContentSha256",
  "runs",
] as const;

/** Ein wiederholbarer Einzellauf: Aufgabe plus Replikatnummer des Quelllaufs. */
export interface ExperimentResumeRun {
  taskId: string;
  replicate: number;
}

/**
 * Auswahl der zu wiederholenden Läufe, die als `resume.json` neben `experiment.json` ins
 * Experimentimage wandert. Die Quellhashes binden die Auswahl an genau ein Result-Bundle;
 * `experiment.json` und `prompt.json` bleiben byteidentisch und damit auch die experimentId.
 */
export interface ExperimentResumeSelection {
  schemaVersion: typeof EXPERIMENT_RESUME_SCHEMA;
  sourceExperimentId: string;
  sourceResultManifestSha256: string;
  sourceRunBundleContentSha256: string;
  runs: ExperimentResumeRun[];
}

export function resumeRunKey(taskId: string, replicate: number): string {
  return `${taskId}#${replicate}`;
}

function parseResumeRuns(value: unknown): ExperimentResumeRun[] {
  if (!Array.isArray(value)) throw new Error("runs muss eine Liste sein");
  if (!value.length) throw new Error("runs darf nicht leer sein");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const item = record(entry, `runs[${index}]`);
    const unknown = Object.keys(item).filter((key) => !["taskId", "replicate"].includes(key));
    if (unknown.length) {
      throw new Error(`runs[${index}] enthält unbekannte Felder: ${unknown.join(", ")}`);
    }
    const taskId = string(item.taskId, `runs[${index}].taskId`);
    if (!ID.test(taskId)) throw new Error(`runs[${index}].taskId ist ungültig: ${taskId}`);
    const replicate = integer(item.replicate, `runs[${index}].replicate`, 1);
    const key = resumeRunKey(taskId, replicate);
    if (seen.has(key)) throw new Error(`runs enthält ${key} doppelt`);
    seen.add(key);
    return { taskId, replicate };
  });
}

export function parseExperimentResume(value: unknown): ExperimentResumeSelection {
  const source = record(value, "Resume-Auswahl");
  if (source.schemaVersion !== EXPERIMENT_RESUME_SCHEMA) {
    throw new Error(`Resume-Auswahl benötigt schemaVersion=${EXPERIMENT_RESUME_SCHEMA}`);
  }
  const unknown = Object.keys(source).filter(
    (key) => !(RESUME_KEYS as readonly string[]).includes(key),
  );
  if (unknown.length) {
    throw new Error(`Resume-Auswahl enthält unbekannte Felder: ${unknown.join(", ")}`);
  }
  const sourceExperimentId = string(source.sourceExperimentId, "sourceExperimentId");
  if (!ID.test(sourceExperimentId)) throw new Error("sourceExperimentId ist ungültig");
  return {
    schemaVersion: EXPERIMENT_RESUME_SCHEMA,
    sourceExperimentId,
    sourceResultManifestSha256: sha256Hex(
      source.sourceResultManifestSha256,
      "sourceResultManifestSha256",
    ),
    sourceRunBundleContentSha256: sha256Hex(
      source.sourceRunBundleContentSha256,
      "sourceRunBundleContentSha256",
    ),
    runs: parseResumeRuns(source.runs),
  };
}

export function loadExperimentResumeFile(file: string): ExperimentResumeSelection {
  return parseExperimentResume(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** Identität der Auswahl: Hash der kanonisch sortierten Paare, unabhängig von ihrer Reihenfolge. */
export function resumeSelectionSha256(selection: Pick<ExperimentResumeSelection, "runs">): string {
  const pairs = selection.runs
    .map((run) => [run.taskId, run.replicate] as const)
    .sort((left, right) => left[0].localeCompare(right[0]) || left[1] - right[1]);
  return sha256Bytes(JSON.stringify({ schemaVersion: EXPERIMENT_RESUME_SCHEMA, runs: pairs }));
}

export function resumeSelectionKeys(
  selection: Pick<ExperimentResumeSelection, "runs">,
): Set<string> {
  return new Set(selection.runs.map((run) => resumeRunKey(run.taskId, run.replicate)));
}
