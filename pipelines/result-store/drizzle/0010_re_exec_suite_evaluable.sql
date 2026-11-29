DROP VIEW `re_exec_run_suites`;--> statement-breakpoint
CREATE VIEW `re_exec_run_suites` AS 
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
;