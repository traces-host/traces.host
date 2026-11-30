ALTER TABLE "traces" ADD COLUMN "estimated_cost_usd" double precision;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "cost_unpriced_models" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "pricing_version" text;