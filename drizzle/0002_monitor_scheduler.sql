CREATE TABLE `heartbeats` (
	`monitor_id` text NOT NULL,
	`ts` integer NOT NULL,
	`ok` integer NOT NULL,
	`status` text NOT NULL,
	`latency` integer,
	`message` text,
	`data` text,
	PRIMARY KEY(`monitor_id`, `ts`),
	FOREIGN KEY (`monitor_id`) REFERENCES `monitors`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
ALTER TABLE `monitors` ADD `next_check_at` integer;--> statement-breakpoint
ALTER TABLE `monitors` ADD `runner_state` text;--> statement-breakpoint
ALTER TABLE `monitors` ADD `legacy_history` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- every monitor that exists now has up to 30 days of checks inside its Durable Object; the
-- scheduler copies them into `heartbeats` and clears this flag
UPDATE `monitors` SET `legacy_history` = true;
