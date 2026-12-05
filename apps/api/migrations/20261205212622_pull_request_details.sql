ALTER TABLE `pull_request` ADD `author_login` text;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `assignee_login` text;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `head_ref` text;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `base_ref` text;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `additions` integer;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `deletions` integer;--> statement-breakpoint
ALTER TABLE `pull_request` ADD `changed_files` integer;