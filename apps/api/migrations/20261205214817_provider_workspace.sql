CREATE TABLE `provider_workspace` (
	`provider` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`linked_by` text NOT NULL,
	`linked_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspace`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `provider_workspace_workspace_id_unique` ON `provider_workspace` (`workspace_id`);