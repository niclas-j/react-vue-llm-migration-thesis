DROP INDEX `symbol_features_content_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `symbol_features_content_idx` ON `symbol_features` (`repo`,`artifact_id`,`direction`,`feature_sha256`);