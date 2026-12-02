ALTER TABLE "inference_settings" ADD COLUMN "global_limit_hour_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "global_limit_day_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "new_account_min_github_age_days" integer;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "new_account_limit_5h_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "new_account_limit_week_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "new_account_credit_earn_percent" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "anthropic_beta_allowlist" jsonb DEFAULT '["interleaved-thinking-2025-05-14","mid-conversation-output-config-2026-07-01","inline-tools-2026-09-15","thinking-binding-controls-2026-08-01"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_usage" ADD COLUMN "estimated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD CONSTRAINT "inference_settings_spend_ck" CHECK (coalesce("inference_settings"."global_limit_hour_micros", 0) >= 0 and coalesce("inference_settings"."global_limit_day_micros", 0) >= 0 and coalesce("inference_settings"."new_account_min_github_age_days", 0) >= 0 and coalesce("inference_settings"."new_account_limit_5h_micros", 0) >= 0 and coalesce("inference_settings"."new_account_limit_week_micros", 0) >= 0 and "inference_settings"."new_account_credit_earn_percent" between 0 and 100);