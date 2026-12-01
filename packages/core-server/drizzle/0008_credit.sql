CREATE TABLE "inference_credit_debts" (
	"user_id" text PRIMARY KEY NOT NULL,
	"debt_micros" bigint DEFAULT 0 NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inference_credit_debts_amount_ck" CHECK ("inference_credit_debts"."debt_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inference_credit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"trace_id" text,
	"source_key_hash" text,
	"lot_id" text,
	"tokens" bigint,
	"amount_micros" bigint NOT NULL,
	"from_credit_micros" bigint DEFAULT 0 NOT NULL,
	"to_debt_micros" bigint DEFAULT 0 NOT NULL,
	"actor_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_credit_events_kind_ck" CHECK ("inference_credit_events"."kind" in ('earn', 'debt_repaid', 'clawback_unpublish', 'clawback_delete', 'clawback_moderation', 'expire', 'debt_forgiven', 'admin_grant', 'admin_revoke', 'admin_debt_cleared')),
	CONSTRAINT "inference_credit_events_amount_ck" CHECK ("inference_credit_events"."amount_micros" >= 0 and "inference_credit_events"."from_credit_micros" >= 0 and "inference_credit_events"."to_debt_micros" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inference_credit_flags" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"trace_id" text,
	"amount_micros" bigint,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" text,
	"review_note" text,
	CONSTRAINT "inference_credit_flags_kind_ck" CHECK ("inference_credit_flags"."kind" in ('delete_after_credit', 'spent_then_clawed', 'debt_forgiven', 'repeat_unpublish', 'repeat_debt_forgiven')),
	CONSTRAINT "inference_credit_flags_severity_ck" CHECK ("inference_credit_flags"."severity" in ('info', 'warn', 'high')),
	CONSTRAINT "inference_credit_flags_status_ck" CHECK ("inference_credit_flags"."status" in ('open', 'reviewed', 'dismissed')),
	CONSTRAINT "inference_credit_flags_count_ck" CHECK ("inference_credit_flags"."count" >= 1)
);
--> statement-breakpoint
CREATE TABLE "inference_credit_lots" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"source" text NOT NULL,
	"trace_id" text,
	"source_key_hash" text,
	"amount_micros" bigint NOT NULL,
	"remaining_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "inference_credit_lots_source_ck" CHECK ("inference_credit_lots"."source" in ('earned', 'admin')),
	CONSTRAINT "inference_credit_lots_amount_ck" CHECK ("inference_credit_lots"."amount_micros" > 0 and "inference_credit_lots"."remaining_micros" >= 0 and "inference_credit_lots"."remaining_micros" <= "inference_credit_lots"."amount_micros")
);
--> statement-breakpoint
CREATE TABLE "inference_session_totals" (
	"user_id" text NOT NULL,
	"session_key" text NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	CONSTRAINT "inference_session_totals_user_id_session_key_pk" PRIMARY KEY("user_id","session_key")
);
--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_micros_per_mtok" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_max_per_trace_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_max_per_week_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD COLUMN "credit_max_balance_micros" bigint;--> statement-breakpoint
ALTER TABLE "inference_usage" ADD COLUMN "credit_micros" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_credit_debts" ADD CONSTRAINT "inference_credit_debts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_credit_events" ADD CONSTRAINT "inference_credit_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_credit_events" ADD CONSTRAINT "inference_credit_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_credit_flags" ADD CONSTRAINT "inference_credit_flags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_credit_flags" ADD CONSTRAINT "inference_credit_flags_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_credit_lots" ADD CONSTRAINT "inference_credit_lots_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_session_totals" ADD CONSTRAINT "inference_session_totals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inference_credit_events_user_idx" ON "inference_credit_events" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "inference_credit_events_session_idx" ON "inference_credit_events" USING btree ("user_id","source_key_hash","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "inference_credit_flags_open_uq" ON "inference_credit_flags" USING btree ("user_id","kind",coalesce("trace_id", '')) WHERE "inference_credit_flags"."status" = 'open';--> statement-breakpoint
CREATE INDEX "inference_credit_flags_status_idx" ON "inference_credit_flags" USING btree ("status","last_seen_at");--> statement-breakpoint
CREATE INDEX "inference_credit_flags_user_idx" ON "inference_credit_flags" USING btree ("user_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "inference_credit_lots_user_expires_idx" ON "inference_credit_lots" USING btree ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "inference_session_totals_last_idx" ON "inference_session_totals" USING btree ("last_at");--> statement-breakpoint
ALTER TABLE "inference_settings" ADD CONSTRAINT "inference_settings_credit_ck" CHECK (coalesce("inference_settings"."credit_micros_per_mtok", 0) >= 0 and coalesce("inference_settings"."credit_max_per_trace_micros", 0) >= 0 and coalesce("inference_settings"."credit_max_per_week_micros", 0) >= 0 and coalesce("inference_settings"."credit_max_balance_micros", 0) >= 0);--> statement-breakpoint
ALTER TABLE "inference_usage" ADD CONSTRAINT "inference_usage_credit_ck" CHECK ("inference_usage"."credit_micros" >= 0 and "inference_usage"."credit_micros" <= "inference_usage"."cost_micros");