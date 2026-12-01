CREATE TABLE "banned_github_accounts" (
	"github_id" text PRIMARY KEY NOT NULL,
	"ban_reason" text,
	"banned_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "legal_hold_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "content_purged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "tos_version" text;--> statement-breakpoint
-- Existing removals start their retention clock at the last update (when they were removed).
UPDATE "traces" SET "removed_at" = "updated_at" WHERE "status" = 'removed' AND "removed_at" IS NULL;
