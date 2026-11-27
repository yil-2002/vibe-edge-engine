CREATE TABLE `filters` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`route_id` integer NOT NULL,
	`type` text NOT NULL,
	`pattern` text NOT NULL,
	`replacement` text,
	FOREIGN KEY (`route_id`) REFERENCES `routes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `filters_route_idx` ON `filters` (`route_id`);--> statement-breakpoint
CREATE TABLE `radar_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`url` text NOT NULL,
	`source_type` text NOT NULL,
	`title` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`stars_current` integer DEFAULT 0 NOT NULL,
	`stars_velocity_24h` integer DEFAULT 0 NOT NULL,
	`category` text NOT NULL,
	`mcp_install_cmd` text,
	`llms_r2_key` text,
	`score` integer DEFAULT 0 NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `radar_items_url_unique` ON `radar_items` (`url`);--> statement-breakpoint
CREATE INDEX `radar_category_velocity_idx` ON `radar_items` (`category`,`stars_velocity_24h`);--> statement-breakpoint
CREATE INDEX `radar_score_idx` ON `radar_items` (`score`);--> statement-breakpoint
CREATE TABLE `routes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`source_chat_id` text NOT NULL,
	`target_chat_id` text NOT NULL,
	`mode` text DEFAULT 'copy' NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`remove_links` integer DEFAULT false NOT NULL,
	`custom_footer` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `routes_source_idx` ON `routes` (`source_chat_id`,`is_active`);--> statement-breakpoint
CREATE TABLE `vault_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`title` text NOT NULL,
	`note` text,
	`source_url` text,
	`r2_image_key` text,
	`tags` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
