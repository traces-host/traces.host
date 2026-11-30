ALTER TABLE "traces" ADD COLUMN "content_score" double precision;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "content_confidence" double precision;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "content_signals" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "content_scorer_version" text;