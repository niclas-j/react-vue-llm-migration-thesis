CREATE VIEW `experiment_result_summary` AS 
  SELECT
    experiment_id AS experiment_id,
    MAX(experiment_title) AS experiment_title,
    COUNT(*) AS total_runs,
    SUM(classified) AS classified_runs,
    SUM(CASE WHEN classified = 0 THEN 1 ELSE 0 END) AS unclassified_runs,
    SUM(CASE WHEN validity_code = 'EV_VALID' THEN 1 ELSE 0 END) AS valid_runs,
    SUM(CASE WHEN classified = 1 AND validity_code <> 'EV_VALID' THEN 1 ELSE 0 END)
      AS non_valid_runs,
    SUM(CASE WHEN validity_code = 'EV_VALID' AND outcome_code = 'OUT_PASS' THEN 1 ELSE 0 END)
      AS passed_valid_runs,
    SUM(
      CASE
        WHEN validity_code = 'EV_VALID'
          AND outcome_code NOT IN ('OUT_PASS', 'OUT_NOT_EVALUABLE')
        THEN 1
        ELSE 0
      END
    ) AS failed_valid_runs,
    SUM(CASE WHEN diagnostic_coverage = 'ROOT_CAUSE_DETERMINED' THEN 1 ELSE 0 END)
      AS root_cause_determined_runs,
    SUM(CASE WHEN diagnostic_coverage = 'EVIDENCE_ONLY' THEN 1 ELSE 0 END)
      AS evidence_only_runs,
    COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
    COALESCE(SUM(llm_total_tokens), 0) AS total_llm_tokens,
    MAX(finished_at) AS last_finished_at
  FROM fault_run_analysis
  GROUP BY experiment_id
;--> statement-breakpoint
CREATE VIEW `fault_run_analysis` AS 
  WITH latest_classification AS (
    SELECT annotation.*
    FROM annotations AS annotation
    WHERE annotation.entity_type = 'run-result'
      AND annotation.kind = 'fault-classification/fault-classification-v2'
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
    CAST(json_extract(classification.value_json, '$.diagnosticCoverage.status') AS TEXT)
      AS diagnostic_coverage,
    CAST(json_extract(classification.value_json, '$.diagnosticCoverage.observationCount') AS INTEGER)
      AS observation_count,
    CASE
      WHEN classification.id IS NULL THEN NULL
      ELSE json_array_length(classification.value_json, '$.faults')
    END AS fault_count,
    CAST(json_extract(classification.value_json, '$.faults[0].family') AS TEXT)
      AS primary_fault_family,
    CAST(json_extract(classification.value_json, '$.faults[0].subtype') AS TEXT)
      AS primary_fault_subtype,
    CAST(json_extract(classification.value_json, '$.nextStages.llmRootCause.status') AS TEXT)
      AS llm_root_cause_status
  FROM runs AS run
  LEFT JOIN experiments AS experiment ON experiment.id = run.experiment_id
  LEFT JOIN latest_classification AS classification
    ON classification.entity_key = run.record_sha256
;--> statement-breakpoint
CREATE VIEW `fault_run_faults` AS 
  SELECT
    analysis.run_id AS run_id,
    analysis.experiment_id AS experiment_id,
    analysis.repo AS repo,
    analysis.artifact_id AS artifact_id,
    CAST(fault.key AS INTEGER) AS fault_index,
    CAST(json_extract(fault.value, '$.faultId') AS TEXT) AS fault_id,
    CAST(json_extract(fault.value, '$.role') AS TEXT) AS role,
    CAST(json_extract(fault.value, '$.family') AS TEXT) AS family,
    CAST(json_extract(fault.value, '$.subtype') AS TEXT) AS subtype,
    CAST(json_extract(fault.value, '$.qualifier') AS TEXT) AS qualifier,
    CAST(json_extract(fault.value, '$.confidence') AS TEXT) AS confidence,
    CAST(json_extract(fault.value, '$.status') AS TEXT) AS status,
    CAST(json_extract(fault.value, '$.reason') AS TEXT) AS reason
  FROM fault_run_analysis AS analysis
  JOIN annotations AS annotation ON annotation.id = analysis.classification_annotation_id
  JOIN json_each(annotation.value_json, '$.faults') AS fault
;--> statement-breakpoint
CREATE VIEW `fault_run_observations` AS 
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
;--> statement-breakpoint
CREATE VIEW `fault_run_tags` AS 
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
;