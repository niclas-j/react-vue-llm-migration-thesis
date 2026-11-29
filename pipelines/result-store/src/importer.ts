import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { storeFile, type StoredArtifact } from "./artifact-store";
import { insertObject } from "./database";
import {
  defaultImportRoots,
  discoverFiles,
  type DiscoveredFile,
  type ImportRoot,
} from "./discovery";
import { formatOf, languageOf, mediaType, normalizeRun, pairKey, sha256Text } from "./normalize";
import type { ResultStorePaths } from "./paths";
import { readJsonFile } from "../../experiment-core/src/index.js";
import { runWorkerPool } from "../../experiment-core/src/worker-pool.js";

/**
 * Begrenzte Parallelität beim Hashen und Sichern; die Operationen sind rein I/O-gebunden.
 * Der Wert liegt hoch, weil der Objektspeicher asynchron liest und die Leselatenz des
 * Datenträgers erst bei einigen Dutzend offenen Dateien überlappt wird.
 */
const FILE_STAGING_CONCURRENCY = 64;

interface PreparedFile extends DiscoveredFile {
  artifact: StoredArtifact;
  mtimeMs: number;
  sourceKind: string;
  format: string;
}

interface ImportOptions {
  sqlite: Database;
  paths: ResultStorePaths;
  repoRoot: string;
  roots?: ImportRoot[];
  mode?: "legacy-import" | "live-run" | "corpus-refresh";
}

export interface ImportSummary {
  batchId: string;
  discoveredFiles: number;
  importedFiles: number;
  duplicateFiles: number;
  importedRuns: number;
  artifactsCreated: number;
}

function sourceKind(file: DiscoveredFile): string {
  const base = path.basename(file.absolutePath);
  const logical = file.logicalPath.split(path.sep).join("/");
  if (base === "run-result.json") return "run-result";
  // Der Config-Snapshot unter bundle/experiment/ ist die Eingabe des Laufs, kein
  // Experimentmanifest; er wird nur archiviert.
  if (logical.endsWith("bundle/experiment/experiment.json")) return "experiment-config-snapshot";
  if (base === "experiment.json") return "experiment-manifest";
  if (base === "matrix-plan.json") return "matrix-plan";
  if (base === "matrix-spec.json") return "matrix-spec";
  if (base === "summary.json" || base === "batch-summary.json") return "summary";
  if (base === "execution.jsonl") return "execution-events";
  if (base === "corpus.json") return "candidate-corpus";
  if (file.logicalPath.includes(`${path.sep}eligibility${path.sep}`)) return "eligibility";
  if (base.includes("eligibility") && base.endsWith(".json")) return "eligibility-summary";
  if (base === "meta.json" && file.logicalPath.includes("sealed")) return "sealed-metadata";
  if (base === "manifest.json" && file.logicalPath.includes("artifacts")) {
    return "artifact-manifest";
  }
  if (base.endsWith(".sqlite")) return "legacy-database";
  if (base.endsWith(".json")) return "research-json";
  if (base.endsWith(".jsonl")) return "research-jsonl";
  if (base.endsWith(".log") || base.endsWith(".txt")) return "run-log";
  return "research-artifact";
}

async function prepareFiles(
  files: DiscoveredFile[],
  artifactRoot: string,
): Promise<{ prepared: PreparedFile[]; artifactsCreated: number }> {
  // Hashen und Kopieren sind je Datei unabhängig; seriell dominiert sonst die I/O-Latenz.
  let processed = 0;
  const summary = await runWorkerPool<DiscoveredFile, PreparedFile>({
    jobs: files,
    concurrency: FILE_STAGING_CONCURRENCY,
    failed: () => false,
    execute: async (file) => {
      const stat = fs.statSync(file.absolutePath);
      const artifact = await storeFile(file.absolutePath, artifactRoot);
      processed++;
      if (processed % 500 === 0) {
        console.log(`  ${processed}/${files.length} Quelldateien gehasht und gesichert`);
      }
      return {
        ...file,
        artifact,
        mtimeMs: Math.trunc(stat.mtimeMs),
        sourceKind: sourceKind(file),
        format: formatOf(file.absolutePath),
      };
    },
  });
  // runWorkerPool liefert nach Index sortiert; die Reihenfolge entspricht damit der Eingabe.
  const prepared = summary.results.map((entry) => entry.result);
  return {
    prepared,
    artifactsCreated: prepared.filter((entry) => entry.artifact.created).length,
  };
}

function ensureArtifact(
  sqlite: Database,
  artifact: StoredArtifact,
  type: string,
  now: string,
): void {
  insertObject(
    sqlite,
    "artifacts",
    {
      sha256: artifact.sha256,
      byte_len: artifact.byteLen,
      storage_path: artifact.storagePath,
      media_type: type,
      created_at: now,
      verified_at: now,
    },
    "ON CONFLICT(sha256) DO UPDATE SET verified_at=excluded.verified_at",
  );
}

function ensureDocument(
  sqlite: Database,
  file: PreparedFile,
  batchId: string,
  now: string,
): { id: number; existed: boolean } {
  const existing = sqlite
    .query("SELECT id FROM source_documents WHERE origin=? AND source_path=? AND artifact_sha256=?")
    .get(file.origin, file.sourcePath, file.artifact.sha256) as { id: number } | null;
  insertObject(
    sqlite,
    "source_documents",
    {
      artifact_sha256: file.artifact.sha256,
      source_kind: file.sourceKind,
      origin: file.origin,
      source_path: file.sourcePath.split(path.sep).join("/"),
      logical_path: file.logicalPath.split(path.sep).join("/"),
      format: file.format,
      mtime_ms: file.mtimeMs,
      first_seen_batch: batchId,
      last_seen_batch: batchId,
      first_seen_at: now,
      last_seen_at: now,
    },
    `ON CONFLICT(origin, source_path, artifact_sha256) DO UPDATE SET
       last_seen_batch=excluded.last_seen_batch,
       last_seen_at=excluded.last_seen_at`,
  );
  const row =
    existing ??
    (sqlite
      .query(
        "SELECT id FROM source_documents WHERE origin=? AND source_path=? AND artifact_sha256=?",
      )
      .get(file.origin, file.sourcePath.split(path.sep).join("/"), file.artifact.sha256) as {
      id: number;
    });
  return { id: row.id, existed: Boolean(existing) };
}

function ensureExperiment(
  sqlite: Database,
  values: Record<string, unknown>,
  manifest = false,
): void {
  insertObject(
    sqlite,
    "experiments",
    values,
    manifest
      ? `ON CONFLICT(id) DO UPDATE SET
           schema_version=excluded.schema_version,
           title=excluded.title,
           description=excluded.description,
           status=excluded.status,
           created_at=COALESCE(excluded.created_at, experiments.created_at),
           directions_json=excluded.directions_json,
           tags_json=excluded.tags_json,
           configuration_json=excluded.configuration_json,
           manifest_document_id=excluded.manifest_document_id,
           synthetic=0,
           updated_at=excluded.updated_at`
      : "ON CONFLICT(id) DO NOTHING",
  );
}

function ingestExperimentManifests(
  sqlite: Database,
  prepared: PreparedFile[],
  documentIds: Map<string, number>,
  now: string,
): void {
  for (const file of prepared.filter(
    (candidate) => candidate.sourceKind === "experiment-manifest",
  )) {
    const manifest = readJsonFile<Record<string, any>>(file.absolutePath);
    const id =
      manifest.id ??
      file.logicalPath.split(path.sep).slice(0, -1).at(-1) ??
      `experiment-${file.artifact.sha256.slice(0, 12)}`;
    ensureExperiment(
      sqlite,
      {
        id,
        schema_version: manifest.schemaVersion ?? null,
        title: manifest.title ?? id,
        description: manifest.description ?? manifest.zweck ?? null,
        status: manifest.status ?? null,
        created_at: manifest.createdAt ?? null,
        directions_json: JSON.stringify(manifest.directions ?? []),
        tags_json: JSON.stringify(manifest.tags ?? []),
        configuration_json: JSON.stringify(manifest.configuration ?? {}),
        manifest_document_id: documentIds.get(fileKey(file))!,
        synthetic: 0,
        updated_at: now,
      },
      true,
    );
  }
}

function ingestMatrices(
  sqlite: Database,
  prepared: PreparedFile[],
  documentIds: Map<string, number>,
  now: string,
): void {
  for (const file of prepared.filter((candidate) => candidate.sourceKind === "matrix-plan")) {
    const plan = readJsonFile<Record<string, any>>(file.absolutePath);
    const id = plan.matrixId ?? path.basename(path.dirname(file.absolutePath));
    const experimentId = plan.experimentId ?? null;
    if (experimentId) {
      ensureExperiment(sqlite, {
        id: experimentId,
        schema_version: null,
        title: experimentId,
        description: "Automatisch aus einem Matrixplan übernommen.",
        status: "erfasst",
        created_at: plan.createdAt ?? null,
        directions_json: "[]",
        tags_json: '["importiert","matrix"]',
        configuration_json: "{}",
        manifest_document_id: null,
        synthetic: 1,
        updated_at: now,
      });
    }
    const directory = path.dirname(file.absolutePath);
    const byBasename = (name: string): number | null => {
      const sibling = prepared.find(
        (candidate) =>
          candidate.origin === file.origin && candidate.absolutePath === path.join(directory, name),
      );
      return sibling ? (documentIds.get(fileKey(sibling)) ?? null) : null;
    };
    insertObject(
      sqlite,
      "matrices",
      {
        id,
        experiment_id: experimentId,
        lifecycle_status: plan.lifecycleStatus ?? null,
        planned_jobs: plan.taskCellCount ?? null,
        completed_jobs: null,
        infrastructure_errors: null,
        spec_document_id: byBasename("matrix-spec.json"),
        plan_document_id: documentIds.get(fileKey(file))!,
        summary_document_id: byBasename("summary.json"),
        created_at: plan.createdAt ?? null,
        updated_at: now,
      },
      `ON CONFLICT(id) DO UPDATE SET
         experiment_id=COALESCE(excluded.experiment_id, matrices.experiment_id),
         planned_jobs=excluded.planned_jobs,
         spec_document_id=COALESCE(excluded.spec_document_id, matrices.spec_document_id),
         plan_document_id=excluded.plan_document_id,
         summary_document_id=COALESCE(excluded.summary_document_id, matrices.summary_document_id),
         updated_at=excluded.updated_at`,
    );
  }
}

function fileKey(file: Pick<PreparedFile, "origin" | "sourcePath" | "artifact">): string {
  return `${file.origin}\0${file.sourcePath}\0${file.artifact.sha256}`;
}

function ensureMatrixForRun(
  sqlite: Database,
  matrixId: unknown,
  experimentId: unknown,
  now: string,
): void {
  if (!matrixId) return;
  insertObject(
    sqlite,
    "matrices",
    {
      id: matrixId,
      experiment_id: experimentId ?? null,
      lifecycle_status: "importiert",
      planned_jobs: null,
      completed_jobs: null,
      infrastructure_errors: null,
      spec_document_id: null,
      plan_document_id: null,
      summary_document_id: null,
      created_at: null,
      updated_at: now,
    },
    "ON CONFLICT(id) DO NOTHING",
  );
}

/** Rundenantworten liegen als `rounds/<runde>/response.txt` im Artefakt-Snapshot. */
const ROUND_RESPONSE = /^rounds\/[^/]+\/response\.txt$/;

function ingestArtifactManifest(
  sqlite: Database,
  file: PreparedFile,
  runId: number,
  result: Record<string, any>,
): void {
  const manifestPath = path.join(path.dirname(file.absolutePath), "artifacts", "manifest.json");
  if (!fs.existsSync(manifestPath)) return;
  const bytes = fs.readFileSync(manifestPath);
  const actualManifestSha = sha256Text(bytes.toString("utf8"));
  const expectedManifestSha = result.artifacts?.manifestSha256;
  if (expectedManifestSha && actualManifestSha !== expectedManifestSha) {
    throw new Error(`Artefaktmanifest stimmt nicht mit run-result.json überein: ${manifestPath}`);
  }
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(manifest.files))
    throw new Error(`Ungültiges Artefaktmanifest: ${manifestPath}`);
  for (const entry of manifest.files) {
    const relative = String(entry.path ?? "");
    const absolute = path.resolve(path.dirname(manifestPath), ...relative.split("/"));
    if (!absolute.startsWith(path.dirname(manifestPath) + path.sep) || !fs.existsSync(absolute)) {
      throw new Error(`Artefaktdatei fehlt oder verlässt den Snapshot: ${relative}`);
    }
    const sha = String(entry.sha256 ?? "");
    const row = sqlite.query("SELECT byte_len FROM artifacts WHERE sha256=?").get(sha) as {
      byte_len: number;
    } | null;
    if (!row || row.byte_len !== Number(entry.bytes)) {
      throw new Error(`Artefakt ist nicht korrekt im Objektspeicher registriert: ${absolute}`);
    }
    const normalized = relative.replaceAll("\\", "/");
    const match = /^(code\/before|code\/after|tests\/before|tests\/after|tests)\/(.+)$/.exec(
      normalized,
    );
    // Die sichtbare Modellantwort einer Runde behält ihren vollen Pfad `rounds/<n>/response.txt`.
    const response = ROUND_RESPONSE.test(normalized);
    const group = match?.[1] ?? "artifact";
    const rel = response ? normalized : (match?.[2] ?? normalized);
    const category = response
      ? "response"
      : group.startsWith("tests")
        ? "test"
        : group.startsWith("code")
          ? "code"
          : "artifact";
    const side = group === "code/before" || group === "tests/before" ? "before" : "after";
    const framework =
      side === "before"
        ? (result.sourceFramework ?? result.framework ?? null)
        : (result.targetFramework ?? result.framework ?? null);
    const content =
      category === "artifact" || Number(entry.bytes) > 8 * 1024 * 1024
        ? null
        : fs.readFileSync(absolute, "utf8");
    insertObject(
      sqlite,
      "run_files",
      {
        run_id: runId,
        artifact_sha256: sha,
        category,
        side,
        role: response ? "model" : (entry.category ?? group),
        framework,
        relative_path: rel,
        source_path: entry.sourcePath ?? null,
        pair_key: pairKey(rel),
        language: languageOf(rel),
        byte_len: Number(entry.bytes),
        line_count: content === null ? null : content.length ? content.split("\n").length : 0,
      },
      "ON CONFLICT(run_id, role, relative_path, artifact_sha256) DO NOTHING",
    );
  }
  const metrics = sqlite
    .query(
      `SELECT COUNT(*) AS files,
              COALESCE(SUM(line_count), 0) AS lines
       FROM run_files WHERE run_id=? AND category='code' AND side='after'`,
    )
    .get(runId) as { files: number; lines: number };
  sqlite
    .query("UPDATE runs SET output_files=?, output_physical_loc_bundle=? WHERE id=?")
    .run(metrics.files, metrics.lines, runId);
}

function ingestRuns(
  sqlite: Database,
  prepared: PreparedFile[],
  documentIds: Map<string, number>,
  now: string,
): number {
  let imported = 0;
  for (const file of prepared.filter((candidate) => candidate.sourceKind === "run-result")) {
    const result = readJsonFile<Record<string, any>>(file.absolutePath);
    const documentId = documentIds.get(fileKey(file))!;
    const normalized = normalizeRun(
      result,
      file,
      file.artifact.sha256,
      documentId,
      now,
      file.root.provenance,
    );
    ensureExperiment(sqlite, normalized.experiment);
    ensureMatrixForRun(sqlite, normalized.values.matrix_id, normalized.values.experiment_id, now);
    const existing = sqlite
      .query("SELECT id FROM runs WHERE record_sha256=?")
      .get(file.artifact.sha256) as { id: number } | null;
    if (!existing) {
      insertObject(sqlite, "runs", normalized.values);
      imported++;
    }
    const run =
      existing ??
      (sqlite.query("SELECT id FROM runs WHERE record_sha256=?").get(file.artifact.sha256) as {
        id: number;
      });
    insertObject(
      sqlite,
      "run_sources",
      { run_id: run.id, document_id: documentId, role: "run-result" },
      "ON CONFLICT(run_id, document_id, role) DO NOTHING",
    );
    if (!existing) {
      for (const call of normalized.calls) {
        call.run_id = run.id;
        insertObject(sqlite, "llm_calls", call, "ON CONFLICT(run_id, call_index) DO NOTHING");
      }
      for (const artifact of normalized.testArtifacts) {
        artifact.run_id = run.id;
        insertObject(
          sqlite,
          "run_test_artifacts",
          artifact,
          "ON CONFLICT(run_id, test_id) DO NOTHING",
        );
      }
      for (const outcome of normalized.testSuiteOutcomes) {
        outcome.run_id = run.id;
        insertObject(
          sqlite,
          "run_test_suite_outcomes",
          outcome,
          "ON CONFLICT(run_id, suite) DO NOTHING",
        );
      }
      for (const profile of normalized.coverageProfiles) {
        profile.run_id = run.id;
        insertObject(
          sqlite,
          "run_coverage_profiles",
          profile,
          "ON CONFLICT(run_id, side, suite, scope, symbol_id) DO NOTHING",
        );
      }
      ingestArtifactManifest(sqlite, file, run.id, result);
    }
  }
  return imported;
}

function directionFromCandidatePath(file: PreparedFile, payload: Record<string, any>): string {
  if (payload.migration?.framework && payload.migration?.from && payload.migration?.to) {
    return `${payload.migration.framework}@${payload.migration.from}->${payload.migration.framework}@${payload.migration.to}`;
  }
  if (payload.meta?.direction) return payload.meta.direction;
  if (file.logicalPath.includes("react-17-to-18")) return "react@17->react@18";
  if (file.logicalPath.includes("vue-2-to-3")) return "vue@2->vue@3";
  return "unbekannt";
}

function upsertResearchSymbol(
  sqlite: Database,
  documentId: number,
  direction: string,
  repo: string,
  symbolId: string,
  symbol: Record<string, any>,
  corpusSha: string | null,
  now: string,
): string {
  const symbolKey = sha256Text(`${repo}\0${direction}\0${symbolId}`);
  insertObject(
    sqlite,
    "research_symbols",
    {
      symbol_key: symbolKey,
      repo,
      direction,
      symbol_id: symbolId,
      stufe: symbol.stufe ?? symbolId.match(/^(S[1-4])/)?.[1] ?? "—",
      entry_path:
        symbol.entryPath ??
        symbol.entry?.file ??
        symbolId.replace(/^S[1-4]:/, "").split("#")[0] ??
        null,
      corpus_sha256: corpusSha,
      corpus_status: symbol.status ?? null,
      source_document_id: documentId,
      updated_at: now,
    },
    `ON CONFLICT(symbol_key) DO UPDATE SET
       entry_path=COALESCE(excluded.entry_path, research_symbols.entry_path),
       corpus_sha256=COALESCE(excluded.corpus_sha256, research_symbols.corpus_sha256),
       corpus_status=COALESCE(excluded.corpus_status, research_symbols.corpus_status),
       source_document_id=excluded.source_document_id,
       updated_at=excluded.updated_at`,
  );
  return symbolKey;
}

/** Übernimmt ausschließlich die im Corpus-Freeze versiegelten Symbolkovariaten. */
function upsertSymbolFeatures(
  sqlite: Database,
  direction: string,
  repo: string,
  symbolId: string,
  symbol: Record<string, any>,
  corpusSha: string,
): void {
  const features = symbol.features;
  const featureSha256 = symbol.featureSha256;
  if (
    !features ||
    typeof features !== "object" ||
    typeof featureSha256 !== "string" ||
    typeof features.schemaVersion !== "string"
  ) {
    return;
  }
  const featureKey = sha256Text(`${repo}\0${direction}\0${symbolId}\0${featureSha256}`);
  insertObject(
    sqlite,
    "symbol_features",
    {
      feature_key: featureKey,
      schema_version: features.schemaVersion,
      corpus_sha256: corpusSha,
      feature_sha256: featureSha256,
      repo,
      artifact_id: symbolId,
      entry_path:
        symbol.entryPath ?? symbol.entry?.file ?? symbolId.replace(/^S[1-4]:/, "").split("#")[0],
      direction,
      stufe: symbol.stufe ?? symbolId.match(/^(S[1-4])/)?.[1] ?? "—",
      loc_entry: features.locEntry,
      loc_bundle: features.locBundle,
      physical_loc_bundle: features.physicalLocBundle,
      source_files: features.sourceFiles,
      test_loc: features.testLoc,
      test_files: features.testFiles,
      num_tests: features.numTests,
      num_assertions: features.numAssertions,
      cyclomatic_approx: features.cyclomaticApprox,
      closure_depth: features.closureDepth,
      first_party_dependencies: features.firstPartyDependencies,
      third_party_dependencies: features.thirdPartyDependencies,
      framework_coupled_dependencies: features.frameworkCoupledDependencies,
      mocks_on_closure: features.mocksOnClosure,
      markers_json: JSON.stringify(features.markers ?? []),
      coverage_statements_pct: features.coverageStatementsPct ?? null,
      coverage_branches_pct: features.coverageBranchesPct ?? null,
      coverage_status: features.coverageStatus,
    },
    `ON CONFLICT(repo, artifact_id, direction, feature_sha256) DO UPDATE SET
       corpus_sha256=excluded.corpus_sha256`,
  );
}

function ingestCandidateMetadata(
  sqlite: Database,
  prepared: PreparedFile[],
  documentIds: Map<string, number>,
  now: string,
): void {
  for (const file of prepared) {
    if (!["candidate-corpus", "eligibility", "sealed-metadata"].includes(file.sourceKind)) continue;
    if (file.artifact.byteLen > 32 * 1024 * 1024) continue;
    let payload: Record<string, any>;
    try {
      payload = readJsonFile<Record<string, any>>(file.absolutePath);
    } catch {
      continue;
    }
    const documentId = documentIds.get(fileKey(file))!;
    const direction = directionFromCandidatePath(file, payload);
    if (file.sourceKind === "candidate-corpus") {
      const corpusSha = payload.aggregateSha256 ?? file.artifact.sha256;
      for (const symbol of payload.symbols ?? []) {
        const symbolId = symbol.symbolId ?? symbol.id;
        if (!symbolId) continue;
        const repo = symbol.repo ?? payload.repo ?? "unbekannt";
        upsertSymbolFeatures(sqlite, direction, repo, symbolId, symbol, corpusSha);
        upsertResearchSymbol(sqlite, documentId, direction, repo, symbolId, symbol, corpusSha, now);
      }
      continue;
    }
    if (file.sourceKind === "sealed-metadata" && payload.artifactId) {
      upsertResearchSymbol(
        sqlite,
        documentId,
        direction,
        payload.provenance?.repo ?? "unbekannt",
        payload.artifactId,
        payload,
        payload.provenance?.repoCommit ?? null,
        now,
      );
      continue;
    }
    const task = payload.task ?? payload;
    const symbolId = task.symbolId ?? payload.symbolId ?? payload.symbol?.id;
    const repo = task.repo ?? payload.repo;
    if (!symbolId || !repo) continue;
    const symbolKey = upsertResearchSymbol(
      sqlite,
      documentId,
      direction,
      repo,
      symbolId,
      task,
      null,
      now,
    );
    insertObject(
      sqlite,
      "eligibility_evaluations",
      {
        symbol_key: symbolKey,
        source_document_id: documentId,
        status: payload.status ?? payload.eligible ?? "unbekannt",
        reason: payload.reason ?? payload.diagnostics?.reason ?? null,
        source: payload.source ?? null,
        checked_at: payload.checkedAt ?? payload.finishedAt ?? null,
        raw_json: JSON.stringify(payload),
      },
      "ON CONFLICT(source_document_id) DO NOTHING",
    );
  }
}

export async function importLegacyData(options: ImportOptions): Promise<ImportSummary> {
  const roots = options.roots ?? defaultImportRoots(options.repoRoot, options.paths.root);
  const files = discoverFiles(roots);
  const batchId = randomUUID();
  const now = new Date().toISOString();
  insertObject(options.sqlite, "ingest_batches", {
    id: batchId,
    mode: options.mode ?? "legacy-import",
    status: "running",
    roots_json: JSON.stringify(roots),
    started_at: now,
    completed_at: null,
    discovered_files: files.length,
    imported_files: 0,
    duplicate_files: 0,
    imported_runs: 0,
    error: null,
  });

  try {
    console.log(`Bereite ${files.length} Quelldateien für den Import vor …`);
    const { prepared, artifactsCreated } = await prepareFiles(files, options.paths.artifacts);
    const documentIds = new Map<string, number>();
    let duplicateFiles = 0;
    const transaction = options.sqlite.transaction(() => {
      for (const file of prepared) {
        ensureArtifact(options.sqlite, file.artifact, mediaType(file.absolutePath), now);
        const document = ensureDocument(options.sqlite, file, batchId, now);
        documentIds.set(fileKey(file), document.id);
        if (document.existed) duplicateFiles++;
      }
      ingestExperimentManifests(options.sqlite, prepared, documentIds, now);
      ingestMatrices(options.sqlite, prepared, documentIds, now);
      const importedRuns = ingestRuns(options.sqlite, prepared, documentIds, now);
      ingestCandidateMetadata(options.sqlite, prepared, documentIds, now);
      options.sqlite
        .query(
          `UPDATE ingest_batches SET status='completing', imported_files=?,
             duplicate_files=?, imported_runs=? WHERE id=?`,
        )
        .run(prepared.length - duplicateFiles, duplicateFiles, importedRuns, batchId);
      return importedRuns;
    });
    const importedRuns = transaction();
    options.sqlite
      .query("UPDATE ingest_batches SET status='complete', completed_at=? WHERE id=?")
      .run(new Date().toISOString(), batchId);
    return {
      batchId,
      discoveredFiles: files.length,
      importedFiles: prepared.length - duplicateFiles,
      duplicateFiles,
      importedRuns,
      artifactsCreated,
    };
  } catch (error) {
    options.sqlite
      .query("UPDATE ingest_batches SET status='failed', completed_at=?, error=? WHERE id=?")
      .run(new Date().toISOString(), String(error), batchId);
    throw error;
  }
}
