import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import {
  buildDeferredDiagnosisRequest,
  categorizeRun,
  DETERMINISTIC_ENGINE_VERSION,
  type ClassificationArtifactText,
  type FaultClassification,
} from "./fault-categorizer";
import {
  persistClassificationAnnotation,
  persistDiagnosisRequestAnnotation,
} from "./fault-classification-annotation";
import { validateFaultClassification } from "./fault-classification-validator";
import { resultStorePaths } from "./paths";

interface StoredRun {
  id: number;
  record_sha256: string;
  superseded_by_run_id: number | null;
  logical_path: string;
}

interface StoredArtifactText {
  role: "model" | "source" | "test";
  source_path: string;
  storage_path: string;
}

export function readStoredArtifactTexts(
  sqlite: Database,
  runId: number,
  artifactRoot: string,
): ClassificationArtifactText[] {
  const rows = sqlite
    .query(
      `SELECT run_file.role, run_file.source_path, artifact.storage_path
       FROM run_files AS run_file
       JOIN artifacts AS artifact ON artifact.sha256 = run_file.artifact_sha256
       WHERE run_file.run_id = ?
         AND run_file.role IN ('model', 'source', 'test')
         -- Rundenantworten tragen ebenfalls role='model', sind aber Prosa und kein Quelltext.
         AND run_file.category <> 'response'
         AND run_file.source_path IS NOT NULL
       ORDER BY run_file.role, run_file.source_path`,
    )
    .all(runId) as StoredArtifactText[];
  const root = path.resolve(artifactRoot);
  const texts: ClassificationArtifactText[] = [];
  for (const row of rows) {
    const absolute = path.resolve(root, row.storage_path);
    if (!absolute.startsWith(`${root}${path.sep}`) || !fs.existsSync(absolute)) continue;
    texts.push({
      sourcePath: row.source_path,
      role: row.role,
      content: fs.readFileSync(absolute, "utf8"),
      sourcePointer: `artifact:${row.role}:${row.source_path}`,
    });
  }
  return texts;
}

export interface ClassificationBatchSummary {
  /** Klassifizierte Läufe ohne die von einem Fortsetzungslauf ersetzten. */
  selectedRuns: number;
  /** Ersetzte Läufe: weiterhin klassifiziert, aber in keiner Zählung mehr enthalten. */
  supersededRuns: number;
  persistedClassifications: number;
  reusedClassifications: number;
  persistedDiagnosisRequests: number;
  reusedDiagnosisRequests: number;
}

export function persistClassificationBundle(
  sqlite: Database,
  result: Record<string, any>,
  classification: FaultClassification,
): Omit<ClassificationBatchSummary, "selectedRuns" | "supersededRuns"> {
  const classificationResult = persistClassificationAnnotation(sqlite, classification);
  const request = buildDeferredDiagnosisRequest(result, classification);
  const requestResult = request
    ? persistDiagnosisRequestAnnotation(sqlite, classification, request)
    : null;
  return {
    persistedClassifications: Number(classificationResult.persisted),
    reusedClassifications: Number(!classificationResult.persisted),
    persistedDiagnosisRequests: Number(requestResult?.persisted ?? false),
    reusedDiagnosisRequests: Number(requestResult ? !requestResult.persisted : false),
  };
}

export function categorizeStoredRuns(
  sqlite: Database,
  options: {
    experimentId?: string;
    includeCurrent?: boolean;
    artifactRoot?: string;
  } = {},
): ClassificationBatchSummary {
  const predicates: string[] = [];
  const bindings: string[] = [];
  if (options.experimentId) {
    predicates.push("run.experiment_id = ?");
    bindings.push(options.experimentId);
  }
  if (!options.includeCurrent) {
    predicates.push(
      `NOT EXISTS (
        SELECT 1
        FROM annotations AS annotation
        WHERE annotation.entity_type = 'run-result'
          AND annotation.entity_key = run.record_sha256
          AND annotation.kind = 'fault-classification/fault-classification-v3'
          AND json_extract(annotation.value_json, '$.engine.version') = ?
      )`,
    );
    bindings.push(DETERMINISTIC_ENGINE_VERSION);
  }
  const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
  // Nur die Kopfdaten werden gesammelt; raw_json wird je Lauf einzeln nachgeladen,
  // damit ein vollständiger Reclassify nicht den gesamten Rohbestand im Speicher hält.
  const rows = sqlite
    .query(
      `SELECT run.id, run.record_sha256, run.superseded_by_run_id, document.logical_path
       FROM runs AS run
       JOIN source_documents AS document ON document.id = run.raw_document_id
       ${where}
       ORDER BY run.id`,
    )
    .all(...bindings) as StoredRun[];
  const rawJson = sqlite.query("SELECT raw_json FROM runs WHERE id = ?");

  const supersededRuns = rows.filter((row) => row.superseded_by_run_id !== null).length;
  const summary: ClassificationBatchSummary = {
    selectedRuns: rows.length - supersededRuns,
    supersededRuns,
    persistedClassifications: 0,
    reusedClassifications: 0,
    persistedDiagnosisRequests: 0,
    reusedDiagnosisRequests: 0,
  };
  const artifactRoot = options.artifactRoot ?? resultStorePaths().artifacts;
  const classifiedAt = new Date().toISOString();
  const transaction = sqlite.transaction(() => {
    for (const row of rows) {
      const raw = rawJson.get(row.id) as { raw_json: string };
      const result = JSON.parse(raw.raw_json) as Record<string, any>;
      const classification = validateFaultClassification(
        categorizeRun(result, {
          sourcePath: row.logical_path,
          sha256: row.record_sha256,
          classifiedAt,
          artifactTexts: readStoredArtifactTexts(sqlite, row.id, artifactRoot),
        }),
      );
      const persisted = persistClassificationBundle(sqlite, result, classification);
      summary.persistedClassifications += persisted.persistedClassifications;
      summary.reusedClassifications += persisted.reusedClassifications;
      summary.persistedDiagnosisRequests += persisted.persistedDiagnosisRequests;
      summary.reusedDiagnosisRequests += persisted.reusedDiagnosisRequests;
    }
  });
  transaction();
  return summary;
}
