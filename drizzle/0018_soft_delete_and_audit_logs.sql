-- Soft delete: rows written through MCP are never hard-deleted; readers
-- skip rows whose deleted_at (epoch ms) is set.
ALTER TABLE `meal_logs` ADD `deleted_at` integer;
--> statement-breakpoint
ALTER TABLE `foods` ADD `deleted_at` integer;
--> statement-breakpoint
ALTER TABLE `recipes` ADD `deleted_at` integer;
--> statement-breakpoint
ALTER TABLE `consumption_groups` ADD `deleted_at` integer;
--> statement-breakpoint
-- Every MCP write, with who made it and what it was given.
CREATE TABLE `audit_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`tool` text NOT NULL,
	`target_type` text,
	`target_id` integer,
	`input_json` text NOT NULL,
	`result_json` text,
	`ok` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_logs_at_idx` ON `audit_logs` (`at`);
