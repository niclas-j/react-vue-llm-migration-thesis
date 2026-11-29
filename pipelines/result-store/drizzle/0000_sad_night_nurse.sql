CREATE TABLE `annotations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`entity_type` text NOT NULL,
	`entity_key` text NOT NULL,
	`kind` text NOT NULL,
	`value_json` text NOT NULL,
	`supersedes_annotation_id` integer,
	`created_at` text NOT NULL,
	`created_by` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `annotations_entity_idx` ON `annotations` (`entity_type`,`entity_key`,`created_at`);--> statement-breakpoint
CREATE TABLE `artifacts` (
	`sha256` text PRIMARY KEY NOT NULL,
	`byte_len` integer NOT NULL,
	`storage_path` text NOT NULL,
	`media_type` text,
	`created_at` text NOT NULL,
	`verified_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_storage_path_unique` ON `artifacts` (`storage_path`);--> statement-breakpoint
CREATE TABLE `eligibility_evaluations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol_key` text NOT NULL,
	`source_document_id` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`source` text,
	`checked_at` text,
	`raw_json` text NOT NULL,
	FOREIGN KEY (`symbol_key`) REFERENCES `research_symbols`(`symbol_key`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `eligibility_document_idx` ON `eligibility_evaluations` (`source_document_id`);--> statement-breakpoint
CREATE INDEX `eligibility_symbol_idx` ON `eligibility_evaluations` (`symbol_key`,`status`);--> statement-breakpoint
CREATE TABLE `experiments` (
	`id` text PRIMARY KEY NOT NULL,
	`schema_version` text,
	`title` text,
	`description` text,
	`status` text,
	`created_at` text,
	`directions_json` text,
	`tags_json` text,
	`configuration_json` text,
	`manifest_document_id` integer,
	`synthetic` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`manifest_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `ingest_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`roots_json` text NOT NULL,
	`started_at` text NOT NULL,
	`completed_at` text,
	`discovered_files` integer DEFAULT 0 NOT NULL,
	`imported_files` integer DEFAULT 0 NOT NULL,
	`duplicate_files` integer DEFAULT 0 NOT NULL,
	`imported_runs` integer DEFAULT 0 NOT NULL,
	`error` text
);
--> statement-breakpoint
CREATE TABLE `llm_calls` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`call_index` integer NOT NULL,
	`round` integer,
	`attempt` integer,
	`provider` text,
	`model` text,
	`response_model` text,
	`response_id` text,
	`system_fingerprint` text,
	`finish_reason` text,
	`duration_ms` integer,
	`input_tokens` integer,
	`output_tokens` integer,
	`total_tokens` integer,
	`reasoning_tokens` integer,
	`cached_input_tokens` integer,
	`visible_output_tokens` integer,
	`raw_json` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `llm_calls_run_index_idx` ON `llm_calls` (`run_id`,`call_index`);--> statement-breakpoint
CREATE TABLE `matrices` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text,
	`lifecycle_status` text,
	`planned_jobs` integer,
	`completed_jobs` integer,
	`infrastructure_errors` integer,
	`spec_document_id` integer,
	`plan_document_id` integer,
	`summary_document_id` integer,
	`created_at` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`spec_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`plan_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`summary_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `research_symbols` (
	`symbol_key` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`direction` text NOT NULL,
	`symbol_id` text NOT NULL,
	`stufe` text NOT NULL,
	`entry_path` text,
	`corpus_sha256` text,
	`corpus_status` text,
	`source_document_id` integer NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`source_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `research_symbols_natural_idx` ON `research_symbols` (`repo`,`direction`,`symbol_id`);--> statement-breakpoint
CREATE INDEX `research_symbols_analysis_idx` ON `research_symbols` (`direction`,`stufe`,`corpus_status`);--> statement-breakpoint
CREATE TABLE `run_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`artifact_sha256` text NOT NULL,
	`category` text NOT NULL,
	`side` text NOT NULL,
	`role` text NOT NULL,
	`framework` text,
	`relative_path` text NOT NULL,
	`source_path` text,
	`pair_key` text NOT NULL,
	`language` text,
	`byte_len` integer NOT NULL,
	`line_count` integer,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_sha256`) REFERENCES `artifacts`(`sha256`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_files_identity_idx` ON `run_files` (`run_id`,`role`,`relative_path`,`artifact_sha256`);--> statement-breakpoint
CREATE INDEX `run_files_run_idx` ON `run_files` (`run_id`);--> statement-breakpoint
CREATE TABLE `run_sources` (
	`run_id` integer NOT NULL,
	`document_id` integer NOT NULL,
	`role` text DEFAULT 'run-result' NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_sources_identity_idx` ON `run_sources` (`run_id`,`document_id`,`role`);--> statement-breakpoint
CREATE TABLE `runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_key` text NOT NULL,
	`semantic_key` text NOT NULL,
	`record_sha256` text NOT NULL,
	`raw_document_id` integer NOT NULL,
	`raw_json` text NOT NULL,
	`run_kind` text NOT NULL,
	`schema_version` text,
	`phase` text NOT NULL,
	`batch` text,
	`rep` text,
	`replicate` integer,
	`experiment_id` text,
	`matrix_id` text,
	`cell_id` text,
	`repo` text,
	`seal_id` text,
	`artifact_id` text NOT NULL,
	`feature_key` text,
	`direction` text NOT NULL,
	`stufe` text NOT NULL,
	`source_framework` text,
	`target_framework` text,
	`source_version` text,
	`target_version` text,
	`provider` text,
	`model` text,
	`temperature` real,
	`temperature_effective` real,
	`thinking` text,
	`reasoning_effort_effective` text,
	`max_output_tokens` integer,
	`budget_n_cap` integer,
	`budget_m_cap` integer,
	`budget_n_used` integer,
	`budget_m_used` integer,
	`budget_n_saturated` integer,
	`budget_m_saturated` integer,
	`request_timeout_ms` integer,
	`llm_max_attempts` integer,
	`llm_backoff_base_ms` integer,
	`runtime_mode` text,
	`sdk_openai` text,
	`provider_fingerprint` text,
	`response_models_json` text,
	`provider_routing_json` text,
	`started_at` text,
	`finished_at` text,
	`duration_ms` integer,
	`phase_durations_json` text,
	`harness_git_head` text,
	`harness_git_dirty` integer,
	`source_num_tests` integer,
	`source_num_assertions` integer,
	`c2_ok` integer,
	`c2_ran_tests` integer,
	`c2_failed_against_stub` integer,
	`c3_ok` integer,
	`c3_ported_num_tests` integer,
	`c3_ported_num_assertions` integer,
	`integrity_checked_files` integer,
	`integrity_match` integer,
	`hash_recheck_match` integer,
	`llm_calls` integer,
	`llm_input_tokens` integer,
	`llm_output_tokens` integer,
	`llm_total_tokens` integer,
	`llm_reasoning_tokens` integer,
	`llm_cached_input_tokens` integer,
	`llm_visible_output_tokens` integer,
	`outcome_pass` integer,
	`outcome_assertion_phase_reached` integer,
	`outcome_num_tests` integer,
	`outcome_num_passed` integer,
	`outcome_num_failed` integer,
	`baseline_pass` integer,
	`baseline_num_passed` integer,
	`baseline_num_failed` integer,
	`baseline_warning` text,
	`eligibility_eligible` integer,
	`eligibility_reason` text,
	`eligibility_source` text,
	`c5_klasse` text,
	`c5_unterklasse` text,
	`terminal_resume` text,
	`terminal_outcome` text,
	`diagnostics_json` text,
	`closure_coupled_json` text,
	`closure_agnostic_json` text,
	`output_loc_bundle` integer,
	`output_physical_loc_bundle` integer,
	`output_files` integer,
	`output_cyclomatic_approx` integer,
	`loc_delta` integer,
	`complexity_delta` integer,
	`ingested_at` text NOT NULL,
	FOREIGN KEY (`raw_document_id`) REFERENCES `source_documents`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`matrix_id`) REFERENCES `matrices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`feature_key`) REFERENCES `symbol_features`(`feature_key`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_run_key_unique` ON `runs` (`run_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_record_sha256_unique` ON `runs` (`record_sha256`);--> statement-breakpoint
CREATE INDEX `runs_experiment_idx` ON `runs` (`experiment_id`);--> statement-breakpoint
CREATE INDEX `runs_semantic_idx` ON `runs` (`semantic_key`);--> statement-breakpoint
CREATE INDEX `runs_matrix_idx` ON `runs` (`matrix_id`);--> statement-breakpoint
CREATE INDEX `runs_analysis_idx` ON `runs` (`direction`,`stufe`,`outcome_pass`);--> statement-breakpoint
CREATE INDEX `runs_symbol_idx` ON `runs` (`repo`,`artifact_id`);--> statement-breakpoint
CREATE TABLE `source_documents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`artifact_sha256` text NOT NULL,
	`source_kind` text NOT NULL,
	`origin` text NOT NULL,
	`source_path` text NOT NULL,
	`logical_path` text NOT NULL,
	`format` text NOT NULL,
	`mtime_ms` integer NOT NULL,
	`payload_json` text,
	`first_seen_batch` text NOT NULL,
	`last_seen_batch` text NOT NULL,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	FOREIGN KEY (`artifact_sha256`) REFERENCES `artifacts`(`sha256`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`first_seen_batch`) REFERENCES `ingest_batches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`last_seen_batch`) REFERENCES `ingest_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_documents_identity_idx` ON `source_documents` (`origin`,`source_path`,`artifact_sha256`);--> statement-breakpoint
CREATE INDEX `source_documents_logical_path_idx` ON `source_documents` (`logical_path`);--> statement-breakpoint
CREATE INDEX `source_documents_kind_idx` ON `source_documents` (`source_kind`);--> statement-breakpoint
CREATE TABLE `symbol_features` (
	`feature_key` text PRIMARY KEY NOT NULL,
	`schema_version` text NOT NULL,
	`corpus_sha256` text NOT NULL,
	`feature_sha256` text NOT NULL,
	`repo` text NOT NULL,
	`artifact_id` text NOT NULL,
	`entry_path` text NOT NULL,
	`direction` text NOT NULL,
	`stufe` text NOT NULL,
	`loc_entry` integer NOT NULL,
	`loc_bundle` integer NOT NULL,
	`physical_loc_bundle` integer NOT NULL,
	`source_files` integer NOT NULL,
	`test_loc` integer NOT NULL,
	`test_files` integer NOT NULL,
	`num_tests` integer NOT NULL,
	`num_assertions` integer NOT NULL,
	`cyclomatic_approx` integer NOT NULL,
	`closure_depth` integer NOT NULL,
	`first_party_dependencies` integer NOT NULL,
	`third_party_dependencies` integer NOT NULL,
	`framework_coupled_dependencies` integer NOT NULL,
	`mocks_on_closure` integer NOT NULL,
	`markers_json` text NOT NULL,
	`coverage_statements_pct` real,
	`coverage_branches_pct` real,
	`coverage_status` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `symbol_features_content_idx` ON `symbol_features` (`feature_sha256`);--> statement-breakpoint
CREATE INDEX `symbol_features_symbol_idx` ON `symbol_features` (`repo`,`artifact_id`,`direction`);