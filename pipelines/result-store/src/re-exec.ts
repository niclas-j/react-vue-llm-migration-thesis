import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import {
  RE_EXEC_ANNOTATION_KIND,
  RE_EXEC_INPUT_SCHEMA,
  RE_EXEC_RESULTS_SCHEMA,
  resolveInside,
  sha256Bytes,
  stableJsonSha256,
  walkFiles,
  writeJsonAtomic,
  type MigrationTaskManifest,
  type ReExecFileEntry,
  type ReExecInput,
  type ReExecJobInput,
  type ReExecResults,
} from "../../experiment-core/src/index.js";
import { persistVersionedAnnotation } from "./fault-classification-annotation";
import type { ResultStorePaths } from "./paths";

interface StoredRun {
  id: number;
  record_sha256: string;
  experiment_id: string | null;
  artifact_id: string;
  dataset_id: string | null;
  dataset_bundle_sha256: string | null;
  raw_json: string;
}

interface StoredModelFile {
  source_path: string;
  storage_path: string;
}

export interface ReExecExportOptions {
  sqlite: Database;
  paths: ResultStorePaths;
  runIds?: readonly number[];
  experimentId?: string;
  outRoot: string;
  extraTestsRoot?: string;
  now?: Date;
}

export interface ReExecExportSummary {
  inputPath: string;
  inputSha256: string;
  jobs: number;
  extraTestFiles: number;
  /** Läufe ohne wiederausführbaren Modellcode — etwa provider-terminal oder Infrastrukturabbruch. */
  skipped: Array<{ runId: number; reason: string }>;
}

function selectRuns(options: ReExecExportOptions): StoredRun[] {
  const columns =
    "id, record_sha256, experiment_id, artifact_id, dataset_id, dataset_bundle_sha256, raw_json";
  if (options.runIds?.length) {
    const placeholders = options.runIds.map(() => "?").join(", ");
    const rows = options.sqlite
      .query(`SELECT ${columns} FROM runs WHERE id IN (${placeholders}) ORDER BY id`)
      .all(...(options.runIds as number[])) as StoredRun[];
    const found = new Set(rows.map((row) => row.id));
    const missing = options.runIds.filter((id) => !found.has(id));
    if (missing.length) throw new Error(`Unbekannte Läufe: ${missing.join(", ")}`);
    return rows;
  }
  if (!options.experimentId) throw new Error("re-exec-export benötigt --run= oder --experiment=");
  const rows = options.sqlite
    .query(`SELECT ${columns} FROM runs WHERE experiment_id = ? ORDER BY id`)
    .all(options.experimentId) as StoredRun[];
  if (!rows.length) throw new Error(`Experiment ohne Läufe: ${options.experimentId}`);
  return rows;
}

// Die Rolle `model` trägt auch die Rohantworten je Runde (`rounds/<n>/response.txt`); in den
// Arbeitsbaum gehört nur der Endstand unter `code/result/`.
function readModelFiles(sqlite: Database, runId: number): StoredModelFile[] {
  return sqlite
    .query(
      `SELECT run_file.source_path, artifact.storage_path
       FROM run_files AS run_file
       JOIN artifacts AS artifact ON artifact.sha256 = run_file.artifact_sha256
       WHERE run_file.run_id = ?
         AND run_file.role = 'model'
         AND run_file.source_path IS NOT NULL
         AND run_file.relative_path LIKE 'code/result/%'
       ORDER BY run_file.source_path`,
    )
    .all(runId) as StoredModelFile[];
}

function readTaskManifest(
  paths: ResultStorePaths,
  run: StoredRun,
  taskId: string,
): { manifest: MigrationTaskManifest; file: string } {
  if (!run.experiment_id) throw new Error(`Lauf ${run.id} hat keine experiment_id`);
  const bundleRoot = path.join(paths.outbox, "runs", run.experiment_id, "bundle");
  const file = path.join(bundleRoot, "tasks", taskId, "task.json");
  if (!fs.existsSync(file)) {
    throw new Error(`Task-Manifest des Laufs ${run.id} fehlt in der Outbox: ${file}`);
  }
  const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as MigrationTaskManifest;
  if (manifest.taskId !== taskId) {
    throw new Error(`Task-Manifest ${file} trägt taskId ${manifest.taskId}, erwartet ${taskId}`);
  }
  const runManifestPath = path.join(bundleRoot, "run-manifest.json");
  if (!fs.existsSync(runManifestPath)) {
    throw new Error(`Run-Manifest fehlt: ${runManifestPath}`);
  }
  const runManifest = JSON.parse(fs.readFileSync(runManifestPath, "utf8")) as {
    datasetBundleSha256?: string;
  };
  if (runManifest.datasetBundleSha256 !== run.dataset_bundle_sha256) {
    throw new Error(
      `Bundle-Hash des Laufs ${run.id} weicht ab: ${String(runManifest.datasetBundleSha256)} != ` +
        `${String(run.dataset_bundle_sha256)}`,
    );
  }
  return { manifest, file };
}

function copyExtraTests(root: string, targetRoot: string): ReExecFileEntry[] {
  if (!fs.existsSync(root)) return [];
  const entries: ReExecFileEntry[] = [];
  for (const relative of walkFiles(root).sort()) {
    const portable = relative.split(path.sep).join("/");
    const target = resolveInside(targetRoot, portable, "Zusatztest");
    const content = fs.readFileSync(path.join(root, relative));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    entries.push({ path: portable, sha256: sha256Bytes(content) });
  }
  return entries;
}

/**
 * Baut das Eingabeverzeichnis eines Re-Exec-Laufs: Modellcode, Task-Manifest und optionale
 * Zusatztests je Lauf, plus ein Inhaltsverzeichnis mit stabilem Hash über alle Jobs.
 */
export function exportReExecInput(options: ReExecExportOptions): ReExecExportSummary {
  const runs = selectRuns(options);
  const outRoot = path.resolve(options.outRoot);
  fs.mkdirSync(outRoot, { recursive: true });
  const jobs: ReExecJobInput[] = [];
  const skipped: ReExecExportSummary["skipped"] = [];
  let extraTestFiles = 0;

  for (const run of runs) {
    const raw = JSON.parse(run.raw_json) as Record<string, any>;
    const taskId = raw.taskId as string | undefined;
    if (!taskId) throw new Error(`Lauf ${run.id} trägt keine taskId`);
    const { manifest, file } = readTaskManifest(options.paths, run, taskId);

    const stored = readModelFiles(options.sqlite, run.id);
    if (!stored.length) {
      // Ein abgebrochener Lauf hat keinen Code hinterlassen; er darf den Batch nicht kippen.
      skipped.push({ runId: run.id, reason: "keine Modelldateien im Store" });
      continue;
    }

    const jobRoot = path.join(outRoot, "jobs", String(run.id));
    const filesRoot = path.join(jobRoot, "files");
    fs.mkdirSync(filesRoot, { recursive: true });
    fs.copyFileSync(file, path.join(jobRoot, "task.json"));

    const modelFiles: ReExecFileEntry[] = [];
    for (const storedFile of stored) {
      const artifactRoot = path.resolve(options.paths.artifacts);
      const absolute = path.resolve(artifactRoot, storedFile.storage_path);
      if (!absolute.startsWith(`${artifactRoot}${path.sep}`) || !fs.existsSync(absolute)) {
        throw new Error(`Artefakt des Laufs ${run.id} fehlt: ${storedFile.storage_path}`);
      }
      const portable = storedFile.source_path.split(path.sep).join("/");
      const target = resolveInside(filesRoot, portable, "Modelldatei");
      const content = fs.readFileSync(absolute);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      modelFiles.push({ path: portable, sha256: sha256Bytes(content) });
    }
    const extraTests = options.extraTestsRoot
      ? copyExtraTests(
          path.join(path.resolve(options.extraTestsRoot), taskId),
          path.join(jobRoot, "extra-tests"),
        )
      : [];
    extraTestFiles += extraTests.length;

    const outcome = raw.outcome ?? {};
    jobs.push({
      runId: run.id,
      recordSha256: run.record_sha256,
      experimentId: run.experiment_id ?? "",
      taskId,
      datasetId: run.dataset_id ?? "",
      datasetBundleSha256: run.dataset_bundle_sha256 ?? "",
      testVisibility: raw.config?.testVisibility ?? null,
      modelFiles,
      originalTests: (raw.tests?.plan?.files ?? manifest.tests.files) as string[],
      extraTests,
      originalOutcome: {
        pass: Boolean(outcome.pass),
        numTests: Number(outcome.numTests ?? 0),
        numPassed: Number(outcome.numPassed ?? 0),
        numFailed: Number(outcome.numFailed ?? 0),
      },
    });
  }

  if (!jobs.length) {
    throw new Error(
      `Kein Lauf mit Modellcode übrig; ${skipped.length} übersprungen: ` +
        skipped.map((entry) => `${entry.runId} (${entry.reason})`).join(", "),
    );
  }

  const input: ReExecInput = {
    schemaVersion: RE_EXEC_INPUT_SCHEMA,
    createdAt: (options.now ?? new Date()).toISOString(),
    inputSha256: stableJsonSha256(jobs),
    jobs,
  };
  const inputPath = path.join(outRoot, "re-exec-input.json");
  writeJsonAtomic(inputPath, input);
  return { inputPath, inputSha256: input.inputSha256, jobs: jobs.length, extraTestFiles, skipped };
}

export interface ReExecIngestSummary {
  persisted: number;
  reused: number;
  errors: Array<{ runId: number; error: string }>;
}

/** Ob eine Suite lief oder aus dem `og`-Cache kam, ändert ihr Ergebnis nicht. */
function suitesIdentity(suites: ReExecResults["jobs"][number]["suites"]): unknown {
  return Object.fromEntries(
    Object.entries(suites).map(([name, suite]) => {
      if (!suite) return [name, suite];
      const { reusedFrom: _reusedFrom, ...outcome } = suite;
      return [name, outcome];
    }),
  );
}

/** Identität einer Wiederausführung: gleiche Eingabe und gleicher Harness ⇒ gleiche Annotation. */
export function reExecId(results: ReExecResults, job: ReExecResults["jobs"][number]): string {
  return stableJsonSha256({
    recordSha256: job.recordSha256,
    inputSha256: results.inputSha256,
    modelFiles: job.modelFiles,
    extraTests: job.extraTests,
    suites: suitesIdentity(job.suites),
    staticFailure: job.staticFailure,
    harnessGitSha: results.harnessGitSha,
    // Nur bei fremder Datensatzfassung, damit bestehende Identitäten unverändert bleiben.
    ...(job.datasetMismatch ? { datasetMismatch: job.datasetMismatch } : {}),
  });
}

export function ingestReExecResults(options: {
  sqlite: Database;
  resultsRoot: string;
}): ReExecIngestSummary {
  const file = path.join(path.resolve(options.resultsRoot), "re-exec-results.json");
  if (!fs.existsSync(file)) throw new Error(`Re-Exec-Ergebnisse fehlen: ${file}`);
  const results = JSON.parse(fs.readFileSync(file, "utf8")) as ReExecResults;
  if (results.schemaVersion !== RE_EXEC_RESULTS_SCHEMA) {
    throw new Error(`Unbekanntes Re-Exec-Ergebnisschema: ${String(results.schemaVersion)}`);
  }
  // Ein Referenzlauf misst die Referenzimplementierung, nicht den Modellcode des Laufs; als
  // Annotation am Lauf wuerde er dessen Suitenergebnis verfaelschen.
  if (results.mode === "reference") {
    throw new Error("Re-Exec-Ergebnisse im Referenzmodus werden nicht in den Store übernommen");
  }
  const summary: ReExecIngestSummary = { persisted: 0, reused: 0, errors: [] };
  for (const job of results.jobs) {
    const known = options.sqlite
      .query("SELECT id FROM runs WHERE record_sha256 = ?")
      .get(job.recordSha256) as { id: number } | null;
    if (!known) {
      summary.errors.push({
        runId: job.runId,
        error: `record_sha256 ${job.recordSha256} ist im Store unbekannt`,
      });
      continue;
    }
    const identity = reExecId(results, job);
    const persisted = persistVersionedAnnotation({
      sqlite: options.sqlite,
      entityKey: job.recordSha256,
      kind: RE_EXEC_ANNOTATION_KIND,
      identityPath: "$.reExecId",
      identity,
      value: {
        ...job,
        reExecId: identity,
        inputSha256: results.inputSha256,
        datasetId: results.datasetId,
        datasetBundleSha256: results.datasetBundleSha256,
        harnessGitSha: results.harnessGitSha,
        harnessSourceDirty: results.harnessSourceDirty,
        executedAt: results.executedAt,
        // Tells a suite that was not needed (`null` under `lazy`) from one that could not run.
        ...(results.suiteMode === "lazy" ? { suiteMode: results.suiteMode } : {}),
      },
      createdAt: results.executedAt,
      createdBy: `re-exec@${results.harnessGitSha}`,
    });
    if (persisted.persisted) summary.persisted += 1;
    else summary.reused += 1;
  }
  return summary;
}
