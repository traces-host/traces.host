ALTER TABLE "inference_settings" DROP CONSTRAINT "inference_settings_credit_ck";--> statement-breakpoint
ALTER TABLE "inference_credit_events" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "inference_credit_events" ADD COLUMN "output_tokens" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_input_micros_per_mtok" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_output_micros_per_mtok" bigint;--> statement-breakpoint
-- The single rate becomes both the input and the output rate, so earning stays where it was.
UPDATE "inference_settings" SET "credit_input_micros_per_mtok" = "credit_micros_per_mtok", "credit_output_micros_per_mtok" = "credit_micros_per_mtok";--> statement-breakpoint
ALTER TABLE "inference_settings" DROP COLUMN "credit_micros_per_mtok";--> statement-breakpoint
ALTER TABLE "inference_settings" ADD CONSTRAINT "inference_settings_credit_ck" CHECK (coalesce("inference_settings"."credit_input_micros_per_mtok", 0) >= 0 and coalesce("inference_settings"."credit_output_micros_per_mtok", 0) >= 0 and coalesce("inference_settings"."credit_max_per_trace_micros", 0) >= 0 and coalesce("inference_settings"."credit_max_per_week_micros", 0) >= 0 and coalesce("inference_settings"."credit_max_balance_micros", 0) >= 0);
