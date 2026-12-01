CREATE TABLE "inference_model_routes" (
	"model_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"upstream_model" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "inference_model_routes_model_id_provider_id_pk" PRIMARY KEY("model_id","provider_id"),
	CONSTRAINT "inference_model_routes_weight_ck" CHECK ("inference_model_routes"."weight" between 1 and 1000)
);
--> statement-breakpoint
CREATE TABLE "inference_models" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"context_window" integer DEFAULT 200000 NOT NULL,
	"max_output_tokens" integer DEFAULT 32000 NOT NULL,
	"reasoning" boolean DEFAULT false NOT NULL,
	"vision" boolean DEFAULT false NOT NULL,
	"price_input" double precision DEFAULT 0 NOT NULL,
	"price_output" double precision DEFAULT 0 NOT NULL,
	"price_cache_read" double precision DEFAULT 0 NOT NULL,
	"price_cache_write" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_models_id_ck" CHECK ("inference_models"."id" ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
	CONSTRAINT "inference_models_prices_ck" CHECK ("inference_models"."price_input" >= 0 and "inference_models"."price_output" >= 0 and "inference_models"."price_cache_read" >= 0 and "inference_models"."price_cache_write" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inference_provider_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"provider_id" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"secret" text NOT NULL,
	"last4" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_provider_keys_status_ck" CHECK ("inference_provider_keys"."status" in ('active', 'invalid'))
);
--> statement-breakpoint
CREATE TABLE "inference_providers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"format" text NOT NULL,
	"base_url" text NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"rr_cursor" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_providers_format_ck" CHECK ("inference_providers"."format" in ('anthropic', 'openai'))
);
--> statement-breakpoint
CREATE TABLE "inference_session_affinity" (
	"session_key" text NOT NULL,
	"model_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"key_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_session_affinity_session_key_model_id_pk" PRIMARY KEY("session_key","model_id")
);
--> statement-breakpoint
CREATE TABLE "inference_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"default_limit_5h_micros" bigint,
	"default_limit_week_micros" bigint,
	"max_concurrent_requests" integer DEFAULT 4 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "inference_settings_singleton_ck" CHECK ("inference_settings"."id" = 1),
	CONSTRAINT "inference_settings_concurrency_ck" CHECK ("inference_settings"."max_concurrent_requests" between 1 and 64)
);
--> statement-breakpoint
CREATE TABLE "inference_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"model_id" text NOT NULL,
	"provider_id" text,
	"key_id" text,
	"session_key" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"http_status" integer,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inference_usage_status_ck" CHECK ("inference_usage"."status" in ('ok', 'error', 'aborted'))
);
--> statement-breakpoint
CREATE TABLE "inference_usage_windows" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"spent_micros" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "inference_usage_windows_user_id_kind_pk" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "inference_usage_windows_kind_ck" CHECK ("inference_usage_windows"."kind" in ('5h', 'week'))
);
--> statement-breakpoint
CREATE TABLE "inference_user_limits" (
	"user_id" text PRIMARY KEY NOT NULL,
	"limit_5h_micros" bigint,
	"limit_week_micros" bigint,
	"blocked" boolean DEFAULT false NOT NULL,
	"note" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text
);
--> statement-breakpoint
CREATE TABLE "trace_manual_redactions" (
	"trace_id" text PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "pending_revision" integer;--> statement-breakpoint
ALTER TABLE "traces" ADD COLUMN "title_source" text DEFAULT 'derived' NOT NULL;--> statement-breakpoint
ALTER TABLE "inference_model_routes" ADD CONSTRAINT "inference_model_routes_model_id_inference_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."inference_models"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "inference_model_routes" ADD CONSTRAINT "inference_model_routes_provider_id_inference_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."inference_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_provider_keys" ADD CONSTRAINT "inference_provider_keys_provider_id_inference_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."inference_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_session_affinity" ADD CONSTRAINT "inference_session_affinity_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_session_affinity" ADD CONSTRAINT "inference_session_affinity_provider_id_inference_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."inference_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_session_affinity" ADD CONSTRAINT "inference_session_affinity_key_id_inference_provider_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."inference_provider_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_settings" ADD CONSTRAINT "inference_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_usage" ADD CONSTRAINT "inference_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_usage_windows" ADD CONSTRAINT "inference_usage_windows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_user_limits" ADD CONSTRAINT "inference_user_limits_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inference_user_limits" ADD CONSTRAINT "inference_user_limits_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trace_manual_redactions" ADD CONSTRAINT "trace_manual_redactions_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inference_models_default_uq" ON "inference_models" USING btree ("is_default") WHERE "inference_models"."is_default";--> statement-breakpoint
CREATE INDEX "inference_provider_keys_provider_idx" ON "inference_provider_keys" USING btree ("provider_id");--> statement-breakpoint
CREATE INDEX "inference_session_affinity_updated_idx" ON "inference_session_affinity" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "inference_usage_created_idx" ON "inference_usage" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "inference_usage_user_created_idx" ON "inference_usage" USING btree ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_title_source_ck" CHECK ("traces"."title_source" in ('derived', 'user'));--> statement-breakpoint
-- Existing traces keep their old behavior (title frozen after the first upload).
UPDATE "traces" SET "title_source" = 'user';--> statement-breakpoint
INSERT INTO "inference_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING;
