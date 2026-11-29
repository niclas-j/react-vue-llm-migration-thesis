ALTER TABLE `runs` ADD `dataset_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `dataset_bundle_sha256` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `corpus_sha256` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `experiment_config_sha256` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `prompt_sha256` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `bundle_plan_sha256` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `image_digest` text;--> statement-breakpoint
CREATE INDEX `runs_experiment_config_idx` ON `runs` (`experiment_config_sha256`);