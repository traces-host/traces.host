CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_items" (
	"collection_id" text NOT NULL,
	"trace_id" text NOT NULL,
	"position" integer NOT NULL,
	"note" text,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collection_items_collection_id_trace_id_pk" PRIMARY KEY("collection_id","trace_id")
);
--> statement-breakpoint
CREATE TABLE "collections" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"title" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"visibility" text DEFAULT 'public' NOT NULL,
	"item_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "collections_visibility_ck" CHECK ("collections"."visibility" in ('public', 'private'))
);
--> statement-breakpoint
CREATE TABLE "export_traces" (
	"export_id" text NOT NULL,
	"trace_id" text NOT NULL,
	"revision" integer NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "export_traces_export_id_trace_id_pk" PRIMARY KEY("export_id","trace_id")
);
--> statement-breakpoint
CREATE TABLE "exports" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"collection_id" text,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"format" text NOT NULL,
	"include_reasoning" boolean DEFAULT true NOT NULL,
	"status" text NOT NULL,
	"cache_key" text NOT NULL,
	"blob_key" text,
	"file_name" text,
	"restricted" boolean DEFAULT false NOT NULL,
	"trace_count" integer,
	"excluded_count" integer,
	"excluded_reasons" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"size_bytes" bigint,
	"manifest" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "exports_status_ck" CHECK ("exports"."status" in ('queued', 'building', 'ready', 'failed', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"tokens" double precision NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" text PRIMARY KEY NOT NULL,
	"trace_id" text,
	"reporter_id" text,
	"reason" text NOT NULL,
	"details" text,
	"status" text DEFAULT 'open' NOT NULL,
	"resolved_by" text,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reports_reason_ck" CHECK ("reports"."reason" in ('pii_leak', 'secret_leak', 'low_quality', 'spam', 'malicious', 'other'))
);
--> statement-breakpoint
CREATE TABLE "reputation_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"delta" double precision NOT NULL,
	"reason" text NOT NULL,
	"trace_id" text,
	"voter_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trace_revisions" (
	"trace_id" text NOT NULL,
	"revision" integer NOT NULL,
	"blob_key" text NOT NULL,
	"content_sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"blob_deleted_at" timestamp with time zone,
	CONSTRAINT "trace_revisions_trace_id_revision_pk" PRIMARY KEY("trace_id","revision")
);
--> statement-breakpoint
CREATE TABLE "trace_search_chunks" (
	"trace_id" text NOT NULL,
	"ord" integer NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"vector" "tsvector" NOT NULL,
	CONSTRAINT "trace_search_chunks_trace_id_ord_pk" PRIMARY KEY("trace_id","ord")
);
--> statement-breakpoint
CREATE TABLE "trace_votes" (
	"trace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"value" integer NOT NULL,
	"weight" double precision NOT NULL,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trace_votes_trace_id_user_id_pk" PRIMARY KEY("trace_id","user_id"),
	CONSTRAINT "trace_votes_value_ck" CHECK ("trace_votes"."value" in (-1, 1))
);
--> statement-breakpoint
CREATE TABLE "traces" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"status" text NOT NULL,
	"source_key_hash" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"description" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"agent" text NOT NULL,
	"agent_version" text,
	"parser_version" text,
	"primary_model" text,
	"models" text[] DEFAULT '{}'::text[] NOT NULL,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"reasoning_tokens" bigint,
	"total_tokens" bigint,
	"cost_usd" double precision,
	"message_count" integer DEFAULT 0 NOT NULL,
	"turn_count" integer DEFAULT 0 NOT NULL,
	"tool_call_count" integer DEFAULT 0 NOT NULL,
	"subagent_count" integer DEFAULT 0 NOT NULL,
	"duration_ms" bigint,
	"started_on" text,
	"languages" text[] DEFAULT '{}'::text[] NOT NULL,
	"tool_kinds" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"has_raw_reasoning" boolean DEFAULT false NOT NULL,
	"has_summary_reasoning" boolean DEFAULT false NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"compressed_bytes" bigint DEFAULT 0 NOT NULL,
	"blob_key" text,
	"content_sha256" text,
	"schema_version" text,
	"redactor_version_client" text,
	"redactor_version_server" text,
	"redactor_passes" text[] DEFAULT '{}'::text[] NOT NULL,
	"redaction_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"risk_flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"blocked" boolean DEFAULT false NOT NULL,
	"quarantine_source" text,
	"quarantine_reason" text,
	"status_before_quarantine" text,
	"quarantined_at" timestamp with time zone,
	"removed_reason" text,
	"last_error" text,
	"up_w" double precision DEFAULT 0 NOT NULL,
	"down_w" double precision DEFAULT 0 NOT NULL,
	"upvotes" integer DEFAULT 0 NOT NULL,
	"downvotes" integer DEFAULT 0 NOT NULL,
	"quality" double precision DEFAULT 0.5 NOT NULL,
	"top_score" double precision DEFAULT 0 NOT NULL,
	"hot_score" double precision DEFAULT 0 NOT NULL,
	"rep_contribution" double precision DEFAULT 0 NOT NULL,
	"download_count" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"header_prompt" text DEFAULT '' NOT NULL,
	"tool_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"header_vector" "tsvector",
	CONSTRAINT "traces_status_ck" CHECK ("traces"."status" in ('uploading', 'processing', 'draft', 'published', 'quarantined', 'removed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"trace_id" text NOT NULL,
	"source_key_hash" text NOT NULL,
	"agent" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"publish" boolean DEFAULT false NOT NULL,
	"is_update" boolean DEFAULT false NOT NULL,
	"blob_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"client_version" text,
	"redactor_version_client" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	CONSTRAINT "uploads_status_ck" CHECK ("uploads"."status" in ('pending', 'processing', 'processed', 'failed', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"clerk_user_id" text NOT NULL,
	"github_id" text,
	"github_username" text,
	"github_created_at" timestamp with time zone,
	"github_checked_at" timestamp with time zone,
	"username" text NOT NULL,
	"display_name" text,
	"avatar_url" text,
	"role" text DEFAULT 'user' NOT NULL,
	"reputation" integer DEFAULT 0 NOT NULL,
	"rep_score" double precision DEFAULT 0 NOT NULL,
	"banned_at" timestamp with time zone,
	"ban_reason" text,
	"tos_accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_role_ck" CHECK ("users"."role" in ('user', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_items" ADD CONSTRAINT "collection_items_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collection_items" ADD CONSTRAINT "collection_items_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_traces" ADD CONSTRAINT "export_traces_export_id_exports_id_fk" FOREIGN KEY ("export_id") REFERENCES "public"."exports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_traces" ADD CONSTRAINT "export_traces_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exports" ADD CONSTRAINT "exports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exports" ADD CONSTRAINT "exports_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reputation_events" ADD CONSTRAINT "reputation_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trace_revisions" ADD CONSTRAINT "trace_revisions_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trace_search_chunks" ADD CONSTRAINT "trace_search_chunks_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trace_votes" ADD CONSTRAINT "trace_votes_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trace_votes" ADD CONSTRAINT "trace_votes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "traces" ADD CONSTRAINT "traces_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_trace_id_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "audit_log_created_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "collection_items_position_idx" ON "collection_items" USING btree ("collection_id","position");--> statement-breakpoint
CREATE INDEX "collection_items_trace_idx" ON "collection_items" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "collections_owner_idx" ON "collections" USING btree ("owner_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "export_traces_trace_idx" ON "export_traces" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "exports_cache_key_idx" ON "exports" USING btree ("cache_key","status");--> statement-breakpoint
CREATE INDEX "exports_user_idx" ON "exports" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "exports_expires_idx" ON "exports" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "reports_status_idx" ON "reports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "reports_trace_idx" ON "reports" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "reputation_events_user_idx" ON "reputation_events" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "trace_revisions_superseded_idx" ON "trace_revisions" USING btree ("superseded_at") WHERE "trace_revisions"."blob_deleted_at" is null;--> statement-breakpoint
CREATE INDEX "trace_search_chunks_vector_gin" ON "trace_search_chunks" USING gin ("vector");--> statement-breakpoint
CREATE INDEX "trace_votes_user_idx" ON "trace_votes" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "traces_user_source_key_uq" ON "traces" USING btree ("user_id","source_key_hash");--> statement-breakpoint
CREATE INDEX "traces_user_created_idx" ON "traces" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "traces_status_published_idx" ON "traces" USING btree ("status","published_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "traces_status_hot_idx" ON "traces" USING btree ("status","hot_score" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "traces_status_top_idx" ON "traces" USING btree ("status","top_score" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "traces_agent_idx" ON "traces" USING btree ("agent");--> statement-breakpoint
CREATE INDEX "traces_quality_idx" ON "traces" USING btree ("quality");--> statement-breakpoint
CREATE INDEX "traces_total_tokens_idx" ON "traces" USING btree ("total_tokens");--> statement-breakpoint
CREATE INDEX "traces_tool_calls_idx" ON "traces" USING btree ("tool_call_count");--> statement-breakpoint
CREATE INDEX "traces_models_gin" ON "traces" USING gin ("models");--> statement-breakpoint
CREATE INDEX "traces_languages_gin" ON "traces" USING gin ("languages");--> statement-breakpoint
CREATE INDEX "traces_tags_gin" ON "traces" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "traces_tool_kinds_gin" ON "traces" USING gin ("tool_kinds");--> statement-breakpoint
CREATE INDEX "traces_header_vector_gin" ON "traces" USING gin ("header_vector");--> statement-breakpoint
CREATE INDEX "traces_title_trgm" ON "traces" USING gin ("title" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "uploads_status_created_idx" ON "uploads" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "uploads_trace_idx" ON "uploads" USING btree ("trace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_clerk_user_id_uq" ON "users" USING btree ("clerk_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_github_id_uq" ON "users" USING btree ("github_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_lower_uq" ON "users" USING btree (lower("username"));