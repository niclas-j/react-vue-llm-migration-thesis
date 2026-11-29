import type { Database } from "bun:sqlite";
import { insertObject } from "./database";
import type { DeferredDiagnosisRequest, FaultClassification } from "./fault-categorizer";

interface PersistedAnnotation {
  persisted: boolean;
  annotationId: number | null;
}

export function persistVersionedAnnotation(options: {
  sqlite: Database;
  entityKey: string;
  kind: string;
  identityPath: string;
  identity: string;
  value: unknown;
  createdAt: string;
  createdBy: string;
}): PersistedAnnotation {
  const existing = options.sqlite
    .query(
      `SELECT id FROM annotations
       WHERE entity_type='run-result'
         AND entity_key=?
         AND kind=?
         AND json_extract(value_json, ?) = ?`,
    )
    .get(options.entityKey, options.kind, options.identityPath, options.identity) as {
    id: number;
  } | null;
  if (existing) return { persisted: false, annotationId: existing.id };

  const previous = options.sqlite
    .query(
      `SELECT id FROM annotations
       WHERE entity_type='run-result' AND entity_key=? AND kind=?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(options.entityKey, options.kind) as { id: number } | null;
  insertObject(options.sqlite, "annotations", {
    entity_type: "run-result",
    entity_key: options.entityKey,
    kind: options.kind,
    value_json: JSON.stringify(options.value),
    supersedes_annotation_id: previous?.id ?? null,
    created_at: options.createdAt,
    created_by: options.createdBy,
  });
  const inserted = options.sqlite
    .query(
      `SELECT id FROM annotations
       WHERE entity_type='run-result'
         AND entity_key=?
         AND kind=?
         AND json_extract(value_json, ?) = ?`,
    )
    .get(options.entityKey, options.kind, options.identityPath, options.identity) as { id: number };
  return { persisted: true, annotationId: inserted.id };
}

export function persistClassificationAnnotation(
  sqlite: Database,
  classification: FaultClassification,
): PersistedAnnotation {
  return persistVersionedAnnotation({
    sqlite,
    entityKey: classification.input.sha256,
    kind: `fault-classification/${classification.schemaVersion}`,
    identityPath: "$.classificationId",
    identity: classification.classificationId,
    value: classification,
    createdAt: classification.classifiedAt,
    createdBy: `deterministic-categorizer@${classification.engine.version}`,
  });
}

export function persistDiagnosisRequestAnnotation(
  sqlite: Database,
  classification: FaultClassification,
  request: DeferredDiagnosisRequest,
): PersistedAnnotation {
  return persistVersionedAnnotation({
    sqlite,
    entityKey: classification.input.sha256,
    kind: `fault-diagnosis-request/${request.schemaVersion}`,
    identityPath: "$.requestId",
    identity: request.requestId,
    value: request,
    createdAt: classification.classifiedAt,
    createdBy: `deterministic-categorizer@${classification.engine.version}`,
  });
}
