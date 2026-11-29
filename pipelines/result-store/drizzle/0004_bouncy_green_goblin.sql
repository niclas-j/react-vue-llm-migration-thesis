CREATE TABLE `run_coverage_profiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`benchmark_id` text NOT NULL,
	`symbol_id` text NOT NULL,
	`side` text NOT NULL,
	`suite` text NOT NULL,
	`scope` text NOT NULL,
	`range_json` text,
	`statements_covered` integer NOT NULL,
	`statements_total` integer NOT NULL,
	`statements_pct` real,
	`branches_covered` integer NOT NULL,
	`branches_total` integer NOT NULL,
	`branches_pct` real,
	`functions_covered` integer NOT NULL,
	`functions_total` integer NOT NULL,
	`functions_pct` real,
	`lines_covered` integer NOT NULL,
	`lines_total` integer NOT NULL,
	`lines_pct` real,
	`covered_point_ids_json` text NOT NULL,
	`all_point_ids_json` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_coverage_profiles_identity_idx` ON `run_coverage_profiles` (`run_id`,`side`,`suite`,`scope`,`symbol_id`);--> statement-breakpoint
CREATE INDEX `run_coverage_profiles_analysis_idx` ON `run_coverage_profiles` (`side`,`suite`,`scope`);--> statement-breakpoint
CREATE TABLE `run_test_artifacts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`test_id` text NOT NULL,
	`lineage_id` text NOT NULL,
	`benchmark_id` text NOT NULL,
	`origin` text NOT NULL,
	`side` text NOT NULL,
	`transformation` text NOT NULL,
	`parent_test_id` text,
	`focal_symbol_id` text NOT NULL,
	`execution_path` text,
	`artifact_path` text NOT NULL,
	`test_sha256` text NOT NULL,
	`visibility` text NOT NULL,
	`generator_json` text,
	`validation_json` text,
	`coverage_delta_json` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_test_artifacts_identity_idx` ON `run_test_artifacts` (`run_id`,`test_id`);--> statement-breakpoint
CREATE INDEX `run_test_artifacts_analysis_idx` ON `run_test_artifacts` (`origin`,`side`,`transformation`);--> statement-breakpoint
CREATE TABLE `run_test_suite_outcomes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` integer NOT NULL,
	`suite` text NOT NULL,
	`pass` integer NOT NULL,
	`evaluable` integer NOT NULL,
	`num_tests` integer NOT NULL,
	`num_passed` integer NOT NULL,
	`num_failed` integer NOT NULL,
	`error_kind` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `run_test_suite_outcomes_identity_idx` ON `run_test_suite_outcomes` (`run_id`,`suite`);--> statement-breakpoint
CREATE INDEX `run_test_suite_outcomes_analysis_idx` ON `run_test_suite_outcomes` (`suite`,`pass`);--> statement-breakpoint
ALTER TABLE `runs` ADD `synth_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `synth_visibility` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `pass_og` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `pass_syn` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `pass_all` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `synth_only_failure` integer;