DROP INDEX `activity_event_workspace_idx`;--> statement-breakpoint
CREATE INDEX `activity_event_workspace_time_idx` ON `activity_event` (`workspace_id`,`occurred_at`);--> statement-breakpoint
DROP INDEX `workflow_job_installation_idx`;--> statement-breakpoint
CREATE INDEX `workflow_job_installation_kind_idx` ON `workflow_job` (`installation_id`,`kind`,`github_created_at`);