import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  type AnySQLiteColumn,
  real,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const ingestBatches = sqliteTable("ingest_batches", {
  id: text("id").primaryKey(),
  mode: text("mode").notNull(),
  status: text("status").notNull(),
  rootsJson: text("roots_json").notNull(),
  startedAt: text("started_at").notNull(),
  completedAt: text("completed_at"),
  discoveredFiles: integer("discovered_files").notNull().default(0),
  importedFiles: integer("imported_files").notNull().default(0),
  duplicateFiles: integer("duplicate_files").notNull().default(0),
  importedRuns: integer("imported_runs").notNull().default(0),
  error: text("error"),
});

export const artifacts = sqliteTable("artifacts", {
  sha256: text("sha256").primaryKey(),
  byteLen: integer("byte_len").notNull(),
  storagePath: text("storage_path").notNull().unique(),
  mediaType: text("media_type"),
  createdAt: text("created_at").notNull(),
  verifiedAt: text("verified_at").notNull(),
});

export const sourceDocuments = sqliteTable(
  "source_documents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    artifactSha256: text("artifact_sha256")
      .notNull()
      .references(() => artifacts.sha256),
    sourceKind: text("source_kind").notNull(),
    origin: text("origin").notNull(),
    sourcePath: text("source_path").notNull(),
    logicalPath: text("logical_path").notNull(),
    format: text("format").notNull(),
    mtimeMs: integer("mtime_ms").notNull(),
    firstSeenBatch: text("first_seen_batch")
      .notNull()
      .references(() => ingestBatches.id),
    lastSeenBatch: text("last_seen_batch")
      .notNull()
      .references(() => ingestBatches.id),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (table) => [
    uniqueIndex("source_documents_identity_idx").on(
      table.origin,
      table.sourcePath,
      table.artifactSha256,
    ),
    index("source_documents_logical_path_idx").on(table.logicalPath),
    index("source_documents_kind_idx").on(table.sourceKind),
  ],
);

export const experiments = sqliteTable("experiments", {
  id: text("id").primaryKey(),
  schemaVersion: text("schema_version"),
  title: text("title"),
  description: text("description"),
  status: text("status"),
  createdAt: text("created_at"),
  directionsJson: text("directions_json"),
  tagsJson: text("tags_json"),
  configurationJson: text("configuration_json"),
  manifestDocumentId: integer("manifest_document_id").references(() => sourceDocuments.id),
  synthetic: integer("synthetic", { mode: "boolean" }).notNull().default(false),
  updatedAt: text("updated_at").notNull(),
});

export const matrices = sqliteTable("matrices", {
  id: text("id").primaryKey(),
  experimentId: text("experiment_id").references(() => experiments.id),
  lifecycleStatus: text("lifecycle_status"),
  plannedJobs: integer("planned_jobs"),
  completedJobs: integer("completed_jobs"),
  infrastructureErrors: integer("infrastructure_errors"),
  specDocumentId: integer("spec_document_id").references(() => sourceDocuments.id),
  planDocumentId: integer("plan_document_id").references(() => sourceDocuments.id),
  summaryDocumentId: integer("summary_document_id").references(() => sourceDocuments.id),
  createdAt: text("created_at"),
  updatedAt: text("updated_at").notNull(),
});

export const symbolFeatures = sqliteTable(
  "symbol_features",
  {
    featureKey: text("feature_key").primaryKey(),
    schemaVersion: text("schema_version").notNull(),
    corpusSha256: text("corpus_sha256").notNull(),
    featureSha256: text("feature_sha256").notNull(),
    repo: text("repo").notNull(),
    artifactId: text("artifact_id").notNull(),
    entryPath: text("entry_path").notNull(),
    direction: text("direction").notNull(),
    stufe: text("stufe").notNull(),
    locEntry: integer("loc_entry").notNull(),
    locBundle: integer("loc_bundle").notNull(),
    physicalLocBundle: integer("physical_loc_bundle").notNull(),
    sourceFiles: integer("source_files").notNull(),
    testLoc: integer("test_loc").notNull(),
    testFiles: integer("test_files").notNull(),
    numTests: integer("num_tests").notNull(),
    numAssertions: integer("num_assertions").notNull(),
    cyclomaticApprox: integer("cyclomatic_approx").notNull(),
    closureDepth: integer("closure_depth").notNull(),
    firstPartyDependencies: integer("first_party_dependencies").notNull(),
    thirdPartyDependencies: integer("third_party_dependencies").notNull(),
    frameworkCoupledDependencies: integer("framework_coupled_dependencies").notNull(),
    mocksOnClosure: integer("mocks_on_closure").notNull(),
    markersJson: text("markers_json").notNull(),
    coverageStatementsPct: real("coverage_statements_pct"),
    coverageBranchesPct: real("coverage_branches_pct"),
    coverageStatus: text("coverage_status").notNull(),
  },
  (table) => [
    uniqueIndex("symbol_features_content_idx").on(
      table.repo,
      table.artifactId,
      table.direction,
      table.featureSha256,
    ),
    index("symbol_features_symbol_idx").on(table.repo, table.artifactId, table.direction),
  ],
);

/**
 * Faktentabelle für Auswertungen. Wiederholt abgefragte Messwerte sind typisiert; der vollständige
 * Originalrecord bleibt über raw_document_id und raw_json verlustfrei erreichbar.
 */
export const runs = sqliteTable(
  "runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runKey: text("run_key").notNull().unique(),
    semanticKey: text("semantic_key").notNull(),
    recordSha256: text("record_sha256").notNull().unique(),
    rawDocumentId: integer("raw_document_id")
      .notNull()
      .references(() => sourceDocuments.id),
    rawJson: text("raw_json").notNull(),
    runKind: text("run_kind").notNull(),
    schemaVersion: text("schema_version"),
    phase: text("phase").notNull(),
    batch: text("batch"),
    rep: text("rep"),
    replicate: integer("replicate"),
    experimentId: text("experiment_id").references(() => experiments.id),
    matrixId: text("matrix_id").references(() => matrices.id),
    cellId: text("cell_id"),
    repo: text("repo"),
    sealId: text("seal_id"),
    artifactId: text("artifact_id").notNull(),
    featureKey: text("feature_key").references(() => symbolFeatures.featureKey),
    direction: text("direction").notNull(),
    stufe: text("stufe").notNull(),
    sourceFramework: text("source_framework"),
    targetFramework: text("target_framework"),
    sourceVersion: text("source_version"),
    targetVersion: text("target_version"),
    provider: text("provider"),
    model: text("model"),
    temperature: real("temperature"),
    temperatureEffective: real("temperature_effective"),
    thinking: text("thinking"),
    reasoningEffortEffective: text("reasoning_effort_effective"),
    maxOutputTokens: integer("max_output_tokens"),
    budgetNCap: integer("budget_n_cap"),
    budgetMCap: integer("budget_m_cap"),
    budgetNUsed: integer("budget_n_used"),
    budgetMUsed: integer("budget_m_used"),
    budgetNSaturated: integer("budget_n_saturated", { mode: "boolean" }),
    budgetMSaturated: integer("budget_m_saturated", { mode: "boolean" }),
    requestTimeoutMs: integer("request_timeout_ms"),
    llmMaxAttempts: integer("llm_max_attempts"),
    llmBackoffBaseMs: integer("llm_backoff_base_ms"),
    runtimeMode: text("runtime_mode"),
    sdkOpenai: text("sdk_openai"),
    providerFingerprint: text("provider_fingerprint"),
    responseModelsJson: text("response_models_json"),
    providerRoutingJson: text("provider_routing_json"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    durationMs: integer("duration_ms"),
    phaseDurationsJson: text("phase_durations_json"),
    harnessGitHead: text("harness_git_head"),
    harnessGitDirty: integer("harness_git_dirty", { mode: "boolean" }),
    datasetId: text("dataset_id"),
    datasetBundleSha256: text("dataset_bundle_sha256"),
    corpusSha256: text("corpus_sha256"),
    experimentConfigSha256: text("experiment_config_sha256"),
    promptSha256: text("prompt_sha256"),
    bundlePlanSha256: text("bundle_plan_sha256"),
    imageDigest: text("image_digest"),
    sourceNumTests: integer("source_num_tests"),
    sourceNumAssertions: integer("source_num_assertions"),
    synthEnabled: integer("synth_enabled", { mode: "boolean" }).notNull().default(false),
    synthVisibility: text("synth_visibility"),
    passOg: integer("pass_og", { mode: "boolean" }),
    passSyn: integer("pass_syn", { mode: "boolean" }),
    passAll: integer("pass_all", { mode: "boolean" }),
    synthOnlyFailure: integer("synth_only_failure", { mode: "boolean" }),
    c2Ok: integer("c2_ok", { mode: "boolean" }),
    c2RanTests: integer("c2_ran_tests"),
    c2FailedAgainstStub: integer("c2_failed_against_stub"),
    c3Ok: integer("c3_ok", { mode: "boolean" }),
    c3PortedNumTests: integer("c3_ported_num_tests"),
    c3PortedNumAssertions: integer("c3_ported_num_assertions"),
    integrityCheckedFiles: integer("integrity_checked_files"),
    integrityMatch: integer("integrity_match", { mode: "boolean" }),
    hashRecheckMatch: integer("hash_recheck_match", { mode: "boolean" }),
    llmCalls: integer("llm_calls"),
    llmInputTokens: integer("llm_input_tokens"),
    llmOutputTokens: integer("llm_output_tokens"),
    llmTotalTokens: integer("llm_total_tokens"),
    llmReasoningTokens: integer("llm_reasoning_tokens"),
    llmCachedInputTokens: integer("llm_cached_input_tokens"),
    llmVisibleOutputTokens: integer("llm_visible_output_tokens"),
    outcomePass: integer("outcome_pass", { mode: "boolean" }),
    outcomeAssertionPhaseReached: integer("outcome_assertion_phase_reached", { mode: "boolean" }),
    outcomeNumTests: integer("outcome_num_tests"),
    outcomeNumPassed: integer("outcome_num_passed"),
    outcomeNumFailed: integer("outcome_num_failed"),
    baselinePass: integer("baseline_pass", { mode: "boolean" }),
    baselineNumPassed: integer("baseline_num_passed"),
    baselineNumFailed: integer("baseline_num_failed"),
    baselineWarning: text("baseline_warning"),
    eligibilityEligible: integer("eligibility_eligible", { mode: "boolean" }),
    eligibilityReason: text("eligibility_reason"),
    eligibilitySource: text("eligibility_source"),
    c5Klasse: text("c5_klasse"),
    c5Unterklasse: text("c5_unterklasse"),
    terminalResume: text("terminal_resume"),
    terminalOutcome: text("terminal_outcome"),
    diagnosticsJson: text("diagnostics_json"),
    closureCoupledJson: text("closure_coupled_json"),
    closureAgnosticJson: text("closure_agnostic_json"),
    outputLocBundle: integer("output_loc_bundle"),
    outputPhysicalLocBundle: integer("output_physical_loc_bundle"),
    outputFiles: integer("output_files"),
    outputCyclomaticApprox: integer("output_cyclomatic_approx"),
    locDelta: integer("loc_delta"),
    complexityDelta: integer("complexity_delta"),
    /**
     * Gesetzt, wenn dieser nicht auswertbare Lauf in einem Fortsetzungslauf wiederholt wurde:
     * Verweis auf die Ersatzzeile. Superseded Zeilen bleiben als Beleg erhalten, fallen aber
     * aus jeder Zählung und aus der Analyse.
     */
    supersededByRunId: integer("superseded_by_run_id").references((): AnySQLiteColumn => runs.id),
    ingestedAt: text("ingested_at").notNull(),
  },
  (table) => [
    index("runs_experiment_idx").on(table.experimentId),
    index("runs_semantic_idx").on(table.semanticKey),
    index("runs_matrix_idx").on(table.matrixId),
    index("runs_analysis_idx").on(table.direction, table.stufe, table.outcomePass),
    index("runs_symbol_idx").on(table.repo, table.artifactId),
    index("runs_experiment_config_idx").on(table.experimentConfigSha256),
    index("runs_superseded_idx").on(table.supersededByRunId),
  ],
);

export const runSources = sqliteTable(
  "run_sources",
  {
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    documentId: integer("document_id")
      .notNull()
      .references(() => sourceDocuments.id),
    role: text("role").notNull().default("run-result"),
  },
  (table) => [
    uniqueIndex("run_sources_identity_idx").on(table.runId, table.documentId, table.role),
  ],
);

export const runTestArtifacts = sqliteTable(
  "run_test_artifacts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    testId: text("test_id").notNull(),
    lineageId: text("lineage_id").notNull(),
    benchmarkId: text("benchmark_id").notNull(),
    origin: text("origin").notNull(),
    side: text("side").notNull(),
    transformation: text("transformation").notNull(),
    parentTestId: text("parent_test_id"),
    focalSymbolId: text("focal_symbol_id").notNull(),
    executionPath: text("execution_path"),
    artifactPath: text("artifact_path").notNull(),
    testSha256: text("test_sha256").notNull(),
    visibility: text("visibility").notNull(),
    generatorJson: text("generator_json"),
    validationJson: text("validation_json"),
    coverageDeltaJson: text("coverage_delta_json"),
  },
  (table) => [
    uniqueIndex("run_test_artifacts_identity_idx").on(table.runId, table.testId),
    index("run_test_artifacts_analysis_idx").on(table.origin, table.side, table.transformation),
  ],
);

export const runTestSuiteOutcomes = sqliteTable(
  "run_test_suite_outcomes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    suite: text("suite").notNull(),
    pass: integer("pass", { mode: "boolean" }).notNull(),
    evaluable: integer("evaluable", { mode: "boolean" }).notNull(),
    numTests: integer("num_tests").notNull(),
    numPassed: integer("num_passed").notNull(),
    numFailed: integer("num_failed").notNull(),
    errorKind: text("error_kind"),
  },
  (table) => [
    uniqueIndex("run_test_suite_outcomes_identity_idx").on(table.runId, table.suite),
    index("run_test_suite_outcomes_analysis_idx").on(table.suite, table.pass),
  ],
);

export const runCoverageProfiles = sqliteTable(
  "run_coverage_profiles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    benchmarkId: text("benchmark_id").notNull(),
    symbolId: text("symbol_id").notNull(),
    side: text("side").notNull(),
    suite: text("suite").notNull(),
    scope: text("scope").notNull(),
    rangeJson: text("range_json"),
    statementsCovered: integer("statements_covered").notNull(),
    statementsTotal: integer("statements_total").notNull(),
    statementsPct: real("statements_pct"),
    branchesCovered: integer("branches_covered").notNull(),
    branchesTotal: integer("branches_total").notNull(),
    branchesPct: real("branches_pct"),
    functionsCovered: integer("functions_covered").notNull(),
    functionsTotal: integer("functions_total").notNull(),
    functionsPct: real("functions_pct"),
    linesCovered: integer("lines_covered").notNull(),
    linesTotal: integer("lines_total").notNull(),
    linesPct: real("lines_pct"),
    coveredPointIdsJson: text("covered_point_ids_json").notNull(),
    allPointIdsJson: text("all_point_ids_json").notNull(),
  },
  (table) => [
    uniqueIndex("run_coverage_profiles_identity_idx").on(
      table.runId,
      table.side,
      table.suite,
      table.scope,
      table.symbolId,
    ),
    index("run_coverage_profiles_analysis_idx").on(table.side, table.suite, table.scope),
  ],
);

export const llmCalls = sqliteTable(
  "llm_calls",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    callIndex: integer("call_index").notNull(),
    round: integer("round"),
    attempt: integer("attempt"),
    provider: text("provider"),
    model: text("model"),
    responseModel: text("response_model"),
    responseId: text("response_id"),
    systemFingerprint: text("system_fingerprint"),
    finishReason: text("finish_reason"),
    durationMs: integer("duration_ms"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    totalTokens: integer("total_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    visibleOutputTokens: integer("visible_output_tokens"),
    rawJson: text("raw_json").notNull(),
  },
  (table) => [uniqueIndex("llm_calls_run_index_idx").on(table.runId, table.callIndex)],
);

export const runFiles = sqliteTable(
  "run_files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: integer("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    artifactSha256: text("artifact_sha256")
      .notNull()
      .references(() => artifacts.sha256),
    category: text("category").notNull(),
    side: text("side").notNull(),
    role: text("role").notNull(),
    framework: text("framework"),
    relativePath: text("relative_path").notNull(),
    sourcePath: text("source_path"),
    pairKey: text("pair_key").notNull(),
    language: text("language"),
    byteLen: integer("byte_len").notNull(),
    lineCount: integer("line_count"),
  },
  (table) => [
    uniqueIndex("run_files_identity_idx").on(
      table.runId,
      table.role,
      table.relativePath,
      table.artifactSha256,
    ),
    index("run_files_run_idx").on(table.runId),
  ],
);

export const researchSymbols = sqliteTable(
  "research_symbols",
  {
    symbolKey: text("symbol_key").primaryKey(),
    repo: text("repo").notNull(),
    direction: text("direction").notNull(),
    symbolId: text("symbol_id").notNull(),
    stufe: text("stufe").notNull(),
    entryPath: text("entry_path"),
    corpusSha256: text("corpus_sha256"),
    corpusStatus: text("corpus_status"),
    sourceDocumentId: integer("source_document_id")
      .notNull()
      .references(() => sourceDocuments.id),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("research_symbols_natural_idx").on(table.repo, table.direction, table.symbolId),
    index("research_symbols_analysis_idx").on(table.direction, table.stufe, table.corpusStatus),
  ],
);

export const eligibilityEvaluations = sqliteTable(
  "eligibility_evaluations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    symbolKey: text("symbol_key")
      .notNull()
      .references(() => researchSymbols.symbolKey),
    sourceDocumentId: integer("source_document_id")
      .notNull()
      .references(() => sourceDocuments.id),
    status: text("status").notNull(),
    reason: text("reason"),
    source: text("source"),
    checkedAt: text("checked_at"),
    rawJson: text("raw_json").notNull(),
  },
  (table) => [
    uniqueIndex("eligibility_document_idx").on(table.sourceDocumentId),
    index("eligibility_symbol_idx").on(table.symbolKey, table.status),
  ],
);

export const annotations = sqliteTable(
  "annotations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    entityType: text("entity_type").notNull(),
    entityKey: text("entity_key").notNull(),
    kind: text("kind").notNull(),
    valueJson: text("value_json").notNull(),
    supersedesAnnotationId: integer("supersedes_annotation_id"),
    createdAt: text("created_at").notNull(),
    createdBy: text("created_by").notNull(),
  },
  (table) => [
    index("annotations_entity_idx").on(table.entityType, table.entityKey, table.createdAt),
    index("annotations_kind_entity_idx").on(
      table.entityType,
      table.kind,
      table.entityKey,
      table.id,
    ),
  ],
);

/**
 * Auswertungsfertige Sicht auf die jeweils neueste deterministische Klassifikation eines Runs.
 * Nicht klassifizierte Runs bleiben sichtbar, damit Dashboard und Backfill ihre Abdeckung messen
 * können. Die verschachtelten Evidenzen bleiben unverändert in annotations.value_json erhalten.
 */
export const faultRunAnalysis = sqliteView("fault_run_analysis", {
  runId: integer("run_id"),
  runKey: text("run_key"),
  recordSha256: text("record_sha256"),
  experimentId: text("experiment_id"),
  experimentTitle: text("experiment_title"),
  matrixId: text("matrix_id"),
  cellId: text("cell_id"),
  repo: text("repo"),
  artifactId: text("artifact_id"),
  direction: text("direction"),
  stufe: text("stufe"),
  provider: text("provider"),
  model: text("model"),
  replicate: integer("replicate"),
  supersededByRunId: integer("superseded_by_run_id"),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  durationMs: integer("duration_ms"),
  llmCalls: integer("llm_calls"),
  llmTotalTokens: integer("llm_total_tokens"),
  harnessPass: integer("harness_pass"),
  classified: integer("classified"),
  classificationAnnotationId: integer("classification_annotation_id"),
  classificationId: text("classification_id"),
  classifiedAt: text("classified_at"),
  taxonomyVersion: text("taxonomy_version"),
  classifierVersion: text("classifier_version"),
  validityCode: text("validity_code"),
  outcomeCode: text("outcome_code"),
  outcomeStage: text("outcome_stage"),
  outcomeSubtype: text("outcome_subtype"),
  observationCount: integer("observation_count"),
  explainedObservationCount: integer("explained_observation_count"),
  unresolvedObservationCount: integer("unresolved_observation_count"),
  observationCoverage: real("observation_coverage"),
  faultCount: integer("fault_count"),
  llmRootCauseStatus: text("llm_root_cause_status"),
}).as(sql`
  WITH latest_classification AS (
    SELECT annotation.*
    FROM annotations AS annotation
    WHERE annotation.entity_type = 'run-result'
      AND annotation.kind IN (
        'fault-classification/fault-classification-v2',
        'fault-classification/fault-classification-v3'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM annotations AS newer
        WHERE newer.entity_type = annotation.entity_type
          AND newer.entity_key = annotation.entity_key
          AND newer.kind IN (
            'fault-classification/fault-classification-v2',
            'fault-classification/fault-classification-v3'
          )
          AND newer.id > annotation.id
      )
  ), classification_values AS (
    SELECT
      classification.*,
      json_array_length(classification.value_json, '$.evidence.observations')
        AS observation_count,
      (
        SELECT COUNT(DISTINCT CAST(observation_id.value AS TEXT))
        FROM json_each(classification.value_json, '$.faults') AS fault
        JOIN json_each(fault.value, '$.evidence') AS fault_evidence
        JOIN json_each(fault_evidence.value, '$.observationIds') AS observation_id
        WHERE CAST(json_extract(fault.value, '$.family') AS TEXT) NOT IN (
          'RC_UNDETERMINED',
          'ROOT_CAUSE_UNDETERMINED'
        )
      ) AS explained_observation_count
    FROM latest_classification AS classification
  )
  SELECT
    run.id AS run_id,
    run.run_key AS run_key,
    run.record_sha256 AS record_sha256,
    run.experiment_id AS experiment_id,
    COALESCE(experiment.title, run.experiment_id) AS experiment_title,
    run.matrix_id AS matrix_id,
    run.cell_id AS cell_id,
    run.repo AS repo,
    run.artifact_id AS artifact_id,
    run.direction AS direction,
    run.stufe AS stufe,
    run.provider AS provider,
    run.model AS model,
    run.replicate AS replicate,
    run.superseded_by_run_id AS superseded_by_run_id,
    run.started_at AS started_at,
    run.finished_at AS finished_at,
    run.duration_ms AS duration_ms,
    run.llm_calls AS llm_calls,
    run.llm_total_tokens AS llm_total_tokens,
    run.outcome_pass AS harness_pass,
    CASE WHEN classification.id IS NULL THEN 0 ELSE 1 END AS classified,
    classification.id AS classification_annotation_id,
    CAST(json_extract(classification.value_json, '$.classificationId') AS TEXT) AS classification_id,
    CAST(json_extract(classification.value_json, '$.classifiedAt') AS TEXT) AS classified_at,
    CAST(json_extract(classification.value_json, '$.taxonomyVersion') AS TEXT) AS taxonomy_version,
    CAST(json_extract(classification.value_json, '$.engine.version') AS TEXT) AS classifier_version,
    CAST(json_extract(classification.value_json, '$.validity.code') AS TEXT) AS validity_code,
    CAST(json_extract(classification.value_json, '$.outcome.code') AS TEXT) AS outcome_code,
    CAST(json_extract(classification.value_json, '$.outcome.stage') AS TEXT) AS outcome_stage,
    CAST(json_extract(classification.value_json, '$.outcome.subtype') AS TEXT) AS outcome_subtype,
    classification.observation_count AS observation_count,
    classification.explained_observation_count AS explained_observation_count,
    classification.observation_count - classification.explained_observation_count
      AS unresolved_observation_count,
    CASE
      WHEN classification.observation_count > 0
      THEN 1.0 * classification.explained_observation_count / classification.observation_count
      ELSE NULL
    END AS observation_coverage,
    CASE
      WHEN classification.id IS NULL THEN NULL
      ELSE (
        SELECT COUNT(*)
        FROM json_each(classification.value_json, '$.faults') AS fault
        WHERE CAST(json_extract(fault.value, '$.family') AS TEXT) NOT IN (
          'RC_UNDETERMINED',
          'ROOT_CAUSE_UNDETERMINED'
        )
      )
    END AS fault_count,
    CAST(json_extract(classification.value_json, '$.nextStages.llmRootCause.status') AS TEXT)
      AS llm_root_cause_status
  FROM runs AS run
  LEFT JOIN experiments AS experiment ON experiment.id = run.experiment_id
  LEFT JOIN classification_values AS classification
    ON classification.entity_key = run.record_sha256
`);

export const faultRunFaults = sqliteView("fault_run_faults", {
  runId: integer("run_id"),
  experimentId: text("experiment_id"),
  repo: text("repo"),
  artifactId: text("artifact_id"),
  faultIndex: integer("fault_index"),
  faultId: text("fault_id"),
  family: text("family"),
  subtype: text("subtype"),
  qualifier: text("qualifier"),
  confidence: text("confidence"),
  status: text("status"),
  reason: text("reason"),
  observationIdsJson: text("observation_ids_json"),
}).as(sql`
  SELECT
    analysis.run_id AS run_id,
    analysis.experiment_id AS experiment_id,
    analysis.repo AS repo,
    analysis.artifact_id AS artifact_id,
    CAST(fault.key AS INTEGER) AS fault_index,
    CAST(json_extract(fault.value, '$.faultId') AS TEXT) AS fault_id,
    CAST(json_extract(fault.value, '$.family') AS TEXT) AS family,
    CAST(json_extract(fault.value, '$.subtype') AS TEXT) AS subtype,
    CAST(json_extract(fault.value, '$.qualifier') AS TEXT) AS qualifier,
    CAST(json_extract(fault.value, '$.confidence') AS TEXT) AS confidence,
    CAST(json_extract(fault.value, '$.status') AS TEXT) AS status,
    CAST(json_extract(fault.value, '$.reason') AS TEXT) AS reason,
    COALESCE(
      (
        SELECT json_group_array(DISTINCT CAST(observation_id.value AS TEXT))
        FROM json_each(fault.value, '$.evidence') AS fault_evidence
        JOIN json_each(fault_evidence.value, '$.observationIds') AS observation_id
      ),
      '[]'
    ) AS observation_ids_json
  FROM fault_run_analysis AS analysis
  JOIN annotations AS annotation ON annotation.id = analysis.classification_annotation_id
  JOIN json_each(annotation.value_json, '$.faults') AS fault
  WHERE CAST(json_extract(fault.value, '$.family') AS TEXT) NOT IN (
    'RC_UNDETERMINED',
    'ROOT_CAUSE_UNDETERMINED'
  )
`);

export const faultRunObservations = sqliteView("fault_run_observations", {
  runId: integer("run_id"),
  experimentId: text("experiment_id"),
  repo: text("repo"),
  artifactId: text("artifact_id"),
  observationIndex: integer("observation_index"),
  observationId: text("observation_id"),
  kind: text("kind"),
  phase: text("phase"),
  summary: text("summary"),
  message: text("message"),
  testName: text("test_name"),
  expected: text("expected"),
  actual: text("actual"),
  tagsJson: text("tags_json"),
  locationPath: text("location_path"),
  locationOrigin: text("location_origin"),
  locationLine: integer("location_line"),
  locationColumn: integer("location_column"),
}).as(sql`
  SELECT
    analysis.run_id AS run_id,
    analysis.experiment_id AS experiment_id,
    analysis.repo AS repo,
    analysis.artifact_id AS artifact_id,
    CAST(observation.key AS INTEGER) AS observation_index,
    CAST(json_extract(observation.value, '$.observationId') AS TEXT) AS observation_id,
    CAST(json_extract(observation.value, '$.kind') AS TEXT) AS kind,
    CAST(json_extract(observation.value, '$.phase') AS TEXT) AS phase,
    CAST(json_extract(observation.value, '$.summary') AS TEXT) AS summary,
    CAST(json_extract(observation.value, '$.message') AS TEXT) AS message,
    CAST(json_extract(observation.value, '$.assertion.testName') AS TEXT) AS test_name,
    CAST(json_extract(observation.value, '$.assertion.expected') AS TEXT) AS expected,
    CAST(json_extract(observation.value, '$.assertion.actual') AS TEXT) AS actual,
    json_extract(observation.value, '$.diagnostic.tags') AS tags_json,
    CAST(json_extract(observation.value, '$.location.path') AS TEXT) AS location_path,
    CAST(json_extract(observation.value, '$.location.origin') AS TEXT) AS location_origin,
    CAST(json_extract(observation.value, '$.location.line') AS INTEGER) AS location_line,
    CAST(json_extract(observation.value, '$.location.column') AS INTEGER) AS location_column
  FROM fault_run_analysis AS analysis
  JOIN annotations AS annotation ON annotation.id = analysis.classification_annotation_id
  JOIN json_each(annotation.value_json, '$.evidence.observations') AS observation
`);

export const faultRunTags = sqliteView("fault_run_tags", {
  runId: integer("run_id"),
  experimentId: text("experiment_id"),
  repo: text("repo"),
  artifactId: text("artifact_id"),
  tag: text("tag"),
}).as(sql`
  SELECT DISTINCT
    analysis.run_id AS run_id,
    analysis.experiment_id AS experiment_id,
    analysis.repo AS repo,
    analysis.artifact_id AS artifact_id,
    CAST(tag.value AS TEXT) AS tag
  FROM fault_run_analysis AS analysis
  JOIN annotations AS annotation ON annotation.id = analysis.classification_annotation_id
  JOIN json_each(annotation.value_json, '$.evidence.observations') AS observation
  JOIN json_each(observation.value, '$.diagnostic.tags') AS tag
`);

export const experimentResultSummary = sqliteView("experiment_result_summary", {
  experimentId: text("experiment_id"),
  experimentTitle: text("experiment_title"),
  totalRuns: integer("total_runs"),
  classifiedRuns: integer("classified_runs"),
  unclassifiedRuns: integer("unclassified_runs"),
  validRuns: integer("valid_runs"),
  nonValidRuns: integer("non_valid_runs"),
  passedValidRuns: integer("passed_valid_runs"),
  failedValidRuns: integer("failed_valid_runs"),
  runsWithFaults: integer("runs_with_faults"),
  runsWithoutFaults: integer("runs_without_faults"),
  observations: integer("observations"),
  explainedObservations: integer("explained_observations"),
  unresolvedObservations: integer("unresolved_observations"),
  totalDurationMs: integer("total_duration_ms"),
  totalLlmTokens: integer("total_llm_tokens"),
  lastFinishedAt: text("last_finished_at"),
}).as(sql`
  SELECT
    experiment_id AS experiment_id,
    MAX(experiment_title) AS experiment_title,
    COUNT(*) AS total_runs,
    SUM(classified) AS classified_runs,
    SUM(CASE WHEN classified = 0 THEN 1 ELSE 0 END) AS unclassified_runs,
    SUM(CASE WHEN validity_code = 'EVALUATION_VALID' THEN 1 ELSE 0 END) AS valid_runs,
    SUM(CASE WHEN classified = 1 AND validity_code <> 'EVALUATION_VALID' THEN 1 ELSE 0 END)
      AS non_valid_runs,
    SUM(CASE WHEN validity_code = 'EVALUATION_VALID' AND outcome_code = 'OUTCOME_PASS'
      THEN 1 ELSE 0 END)
      AS passed_valid_runs,
    SUM(
      CASE
        WHEN validity_code = 'EVALUATION_VALID'
          AND outcome_code NOT IN ('OUTCOME_PASS', 'OUTCOME_NOT_EVALUABLE')
        THEN 1
        ELSE 0
      END
    ) AS failed_valid_runs,
    SUM(
      CASE
        WHEN validity_code = 'EVALUATION_VALID'
          AND outcome_code NOT IN ('OUTCOME_PASS', 'OUTCOME_NOT_EVALUABLE')
          AND fault_count > 0
        THEN 1 ELSE 0
      END
    ) AS runs_with_faults,
    SUM(
      CASE
        WHEN validity_code = 'EVALUATION_VALID'
          AND outcome_code NOT IN ('OUTCOME_PASS', 'OUTCOME_NOT_EVALUABLE')
          AND fault_count = 0
        THEN 1 ELSE 0
      END
    ) AS runs_without_faults,
    COALESCE(SUM(observation_count), 0) AS observations,
    COALESCE(SUM(explained_observation_count), 0) AS explained_observations,
    COALESCE(SUM(unresolved_observation_count), 0) AS unresolved_observations,
    COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
    COALESCE(SUM(llm_total_tokens), 0) AS total_llm_tokens,
    MAX(finished_at) AS last_finished_at
  FROM fault_run_analysis
  GROUP BY experiment_id
`);

export const runsRelations = relations(runs, ({ one, many }) => ({
  experiment: one(experiments, {
    fields: [runs.experimentId],
    references: [experiments.id],
  }),
  matrix: one(matrices, { fields: [runs.matrixId], references: [matrices.id] }),
  rawDocument: one(sourceDocuments, {
    fields: [runs.rawDocumentId],
    references: [sourceDocuments.id],
  }),
  calls: many(llmCalls),
  files: many(runFiles),
  sources: many(runSources),
}));

export const artifactsRelations = relations(artifacts, ({ many }) => ({
  documents: many(sourceDocuments),
  runFiles: many(runFiles),
}));

export const sourceDocumentsRelations = relations(sourceDocuments, ({ one, many }) => ({
  artifact: one(artifacts, {
    fields: [sourceDocuments.artifactSha256],
    references: [artifacts.sha256],
  }),
  runSources: many(runSources),
}));

export const runSourcesRelations = relations(runSources, ({ one }) => ({
  run: one(runs, {
    fields: [runSources.runId],
    references: [runs.id],
  }),
  document: one(sourceDocuments, {
    fields: [runSources.documentId],
    references: [sourceDocuments.id],
  }),
}));

export const llmCallsRelations = relations(llmCalls, ({ one }) => ({
  run: one(runs, { fields: [llmCalls.runId], references: [runs.id] }),
}));

export const runFilesRelations = relations(runFiles, ({ one }) => ({
  run: one(runs, { fields: [runFiles.runId], references: [runs.id] }),
  artifact: one(artifacts, {
    fields: [runFiles.artifactSha256],
    references: [artifacts.sha256],
  }),
}));

/**
 * Auswertungsfertige Sicht auf die jeweils neueste Wiederausführung eines Laufs. Die Suiten
 * `og`/`syn`/`all` stammen aus der Annotation, nicht aus `run_test_suite_outcomes`: Re-Exec
 * verändert den ursprünglichen Lauf nicht.
 */
export const reExecRunSuites = sqliteView("re_exec_run_suites", {
  runId: integer("run_id"),
  recordSha256: text("record_sha256"),
  experimentId: text("experiment_id"),
  annotationId: integer("annotation_id"),
  executedAt: text("executed_at"),
  ogPass: integer("og_pass"),
  ogNumTests: integer("og_num_tests"),
  ogNumPassed: integer("og_num_passed"),
  ogNumFailed: integer("og_num_failed"),
  ogEvaluable: integer("og_evaluable"),
  ogErrorKind: text("og_error_kind"),
  synPass: integer("syn_pass"),
  synNumTests: integer("syn_num_tests"),
  synNumPassed: integer("syn_num_passed"),
  synNumFailed: integer("syn_num_failed"),
  synEvaluable: integer("syn_evaluable"),
  synErrorKind: text("syn_error_kind"),
  allPass: integer("all_pass"),
  allNumTests: integer("all_num_tests"),
  allNumPassed: integer("all_num_passed"),
  allNumFailed: integer("all_num_failed"),
  allEvaluable: integer("all_evaluable"),
  allErrorKind: text("all_error_kind"),
  allSkippedAfter: text("all_skipped_after"),
  synthOnlyFailure: integer("synth_only_failure"),
  reproducesOriginal: integer("reproduces_original"),
  protectedFilesIntact: integer("protected_files_intact"),
  staticFailure: text("static_failure"),
  extraTestCount: integer("extra_test_count"),
}).as(sql`
  WITH latest_re_exec AS (
    SELECT annotation.*
    FROM annotations AS annotation
    WHERE annotation.entity_type = 'run-result'
      AND annotation.kind = 're-exec/test-suites-v1'
      AND NOT EXISTS (
        SELECT 1
        FROM annotations AS newer
        WHERE newer.entity_type = annotation.entity_type
          AND newer.entity_key = annotation.entity_key
          AND newer.kind = annotation.kind
          AND newer.id > annotation.id
      )
  )
  SELECT
    run.id AS run_id,
    run.record_sha256 AS record_sha256,
    run.experiment_id AS experiment_id,
    latest.id AS annotation_id,
    json_extract(latest.value_json, '$.executedAt') AS executed_at,
    json_extract(latest.value_json, '$.suites.og.pass') AS og_pass,
    json_extract(latest.value_json, '$.suites.og.numTests') AS og_num_tests,
    json_extract(latest.value_json, '$.suites.og.numPassed') AS og_num_passed,
    json_extract(latest.value_json, '$.suites.og.numFailed') AS og_num_failed,
    json_extract(latest.value_json, '$.suites.og.evaluable') AS og_evaluable,
    json_extract(latest.value_json, '$.suites.og.errorKind') AS og_error_kind,
    json_extract(latest.value_json, '$.suites.syn.pass') AS syn_pass,
    json_extract(latest.value_json, '$.suites.syn.numTests') AS syn_num_tests,
    json_extract(latest.value_json, '$.suites.syn.numPassed') AS syn_num_passed,
    json_extract(latest.value_json, '$.suites.syn.numFailed') AS syn_num_failed,
    json_extract(latest.value_json, '$.suites.syn.evaluable') AS syn_evaluable,
    json_extract(latest.value_json, '$.suites.syn.errorKind') AS syn_error_kind,
    json_extract(latest.value_json, '$.suites.all.pass') AS all_pass,
    json_extract(latest.value_json, '$.suites.all.numTests') AS all_num_tests,
    json_extract(latest.value_json, '$.suites.all.numPassed') AS all_num_passed,
    json_extract(latest.value_json, '$.suites.all.numFailed') AS all_num_failed,
    json_extract(latest.value_json, '$.suites.all.evaluable') AS all_evaluable,
    json_extract(latest.value_json, '$.suites.all.errorKind') AS all_error_kind,
    json_extract(latest.value_json, '$.suites.all.skippedAfter') AS all_skipped_after,
    json_extract(latest.value_json, '$.synthOnlyFailure') AS synth_only_failure,
    json_extract(latest.value_json, '$.reproducesOriginal') AS reproduces_original,
    json_extract(latest.value_json, '$.protectedFilesIntact') AS protected_files_intact,
    json_extract(latest.value_json, '$.staticFailure.script') AS static_failure,
    json_array_length(json_extract(latest.value_json, '$.extraTests')) AS extra_test_count
  FROM runs AS run
  JOIN latest_re_exec AS latest ON latest.entity_key = run.record_sha256
`);
