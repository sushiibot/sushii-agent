CREATE TABLE `pending_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`guild_id` text NOT NULL,
	`thread_id` text NOT NULL,
	`message_id` text,
	`requester_id` text NOT NULL,
	`requester_tainted` integer DEFAULT 0 NOT NULL,
	`batch` text NOT NULL,
	`status` text NOT NULL,
	`results` text,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_pending_approvals_status_expires` ON `pending_approvals` (`status`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `idx_pending_approvals_guild_status` ON `pending_approvals` (`guild_id`,`status`);
