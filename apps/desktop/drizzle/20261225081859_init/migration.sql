CREATE TABLE `project` (
	`id` text PRIMARY KEY,
	`slug` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`source` text DEFAULT 'local' NOT NULL,
	`folder` text NOT NULL UNIQUE,
	`default_branch` text NOT NULL,
	`github_repo` text,
	`created_at` integer NOT NULL,
	`last_opened_at` integer
);
--> statement-breakpoint
CREATE TABLE `run` (
	`id` text PRIMARY KEY,
	`project_id` text,
	`title` text NOT NULL,
	`status` text DEFAULT 'planning' NOT NULL,
	`branch` text NOT NULL,
	`budget_cents` integer NOT NULL,
	`worktree` integer DEFAULT true NOT NULL,
	`team` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_run_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `run_event` (
	`run_id` text NOT NULL,
	`seq` integer NOT NULL,
	`event_json` text NOT NULL,
	CONSTRAINT `run_event_pk` PRIMARY KEY(`run_id`, `seq`),
	CONSTRAINT `fk_run_event_run_id_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `run`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `run_project_created_idx` ON `run` (`project_id`,`created_at`);