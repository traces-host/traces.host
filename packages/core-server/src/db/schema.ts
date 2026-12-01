/**
 * Drizzle schema (PLAN §10). Self-contained on purpose: drizzle-kit loads this file directly.
 *
 * Conventions:
 * - Public ids are prefixed nanoids generated in services (`t_…`, `c_…`, `x_…`, `u_…`, `up_…`, `r_…`).
 * - Status-like columns are `text` + CHECK constraints (cheaper to evolve than pg enums).
 * - Every timestamp is `timestamptz`; services write them from the injected clock.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** Postgres full-text vector. Read back as its text form; written with `to_tsvector(...)` SQL. */
export const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();

export type UserRole = "user" | "admin";
export type TraceStatusValue =
  | "uploading"
  | "processing"
  | "draft"
  | "published"
  | "quarantined"
  | "removed"
  | "failed";
export type RiskFlagValue = { code: string; severity: "info" | "warn" | "high"; message: string };
export type QuarantineSource = "verification" | "report" | "self_report" | "admin";

// ---------------------------------------------------------------- users
export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    clerkUserId: text("clerk_user_id").notNull(),
    /** Numeric GitHub id as text (stable across renames). */
    githubId: text("github_id"),
    githubUsername: text("github_username"),
    githubCreatedAt: ts("github_created_at"),
    githubCheckedAt: ts("github_checked_at"),
    /** Public handle used in URLs (/u/<username>): GitHub username, or a fallback. */
    username: text("username").notNull(),
    displayName: text("display_name"),
    avatarUrl: text("avatar_url"),
    role: text("role").$type<UserRole>().notNull().default("user"),
    /** Cached integer reputation = round(repScore). Used by every formula. */
    reputation: integer("reputation").notNull().default(0),
    /** Exact (unrounded) reputation; always equals the sum of this user's reputation_events. */
    repScore: doublePrecision("rep_score").notNull().default(0),
    bannedAt: ts("banned_at"),
    banReason: text("ban_reason"),
    tosAcceptedAt: ts("tos_accepted_at"),
    /** TERMS_VERSION accepted at `tos_accepted_at` (null: never, or an unversioned acceptance). */
    tosVersion: text("tos_version"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_clerk_user_id_uq").on(t.clerkUserId),
    uniqueIndex("users_github_id_uq").on(t.githubId),
    uniqueIndex("users_username_lower_uq").on(sql`lower(${t.username})`),
    check("users_role_ck", sql`${t.role} in ('user', 'admin')`),
  ],
);

/**
 * GitHub accounts whose traces.host account was banned and then deleted. Signing up again with
 * the same GitHub account recreates the user already banned; unbanning removes the row.
 */
export const bannedGithubAccounts = pgTable("banned_github_accounts", {
  /** Numeric GitHub id as text. */
  githubId: text("github_id").primaryKey(),
  banReason: text("ban_reason"),
  bannedAt: ts("banned_at").notNull(),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- traces
export const traces = pgTable(
  "traces",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").$type<TraceStatusValue>().notNull(),
    /** sha256(agent:sessionId) from the CLI; re-uploads update the same trace. */
    sourceKeyHash: text("source_key_hash").notNull(),
    /** 0 until the first upload is processed. */
    revision: integer("revision").notNull().default(0),
    title: text("title").notNull().default(""),
    description: text("description"),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    agent: text("agent").notNull(),
    agentVersion: text("agent_version"),
    parserVersion: text("parser_version"),
    primaryModel: text("primary_model"),
    models: text("models").array().notNull().default(sql`'{}'::text[]`),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    reasoningTokens: bigint("reasoning_tokens", { mode: "number" }),
    /** input + output + cache read + cache write (null when nothing was reported). */
    totalTokens: bigint("total_tokens", { mode: "number" }),
    /** Cost the agent reported (null when it did not). */
    costUsd: doublePrecision("cost_usd"),
    /** List-price estimate computed by @traces-host/pricing from token counts and models. */
    estimatedCostUsd: doublePrecision("estimated_cost_usd"),
    /** Models whose tokens could not be priced; when non-empty the estimate is partial. */
    costUnpricedModels: text("cost_unpriced_models").array().notNull().default(sql`'{}'::text[]`),
    /** PRICING_VERSION the estimate was computed with (null: never estimated). */
    pricingVersion: text("pricing_version"),
    messageCount: integer("message_count").notNull().default(0),
    turnCount: integer("turn_count").notNull().default(0),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    subagentCount: integer("subagent_count").notNull().default(0),
    durationMs: bigint("duration_ms", { mode: "number" }),
    startedOn: text("started_on"),
    languages: text("languages").array().notNull().default(sql`'{}'::text[]`),
    toolKinds: jsonb("tool_kinds").$type<Record<string, number>>().notNull().default({}),
    hasRawReasoning: boolean("has_raw_reasoning").notNull().default(false),
    hasSummaryReasoning: boolean("has_summary_reasoning").notNull().default(false),
    /** Bytes of the stored canonical JSON (uncompressed). */
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    compressedBytes: bigint("compressed_bytes", { mode: "number" }).notNull().default(0),
    blobKey: text("blob_key"),
    /** sha256 of the uncompressed canonical JSON. */
    contentSha256: text("content_sha256"),
    schemaVersion: text("schema_version"),
    redactorVersionClient: text("redactor_version_client"),
    redactorVersionServer: text("redactor_version_server"),
    redactorPasses: text("redactor_passes").array().notNull().default(sql`'{}'::text[]`),
    redactionCounts: jsonb("redaction_counts")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    riskFlags: jsonb("risk_flags").$type<RiskFlagValue[]>().notNull().default([]),
    /** Server verification failed: cannot be published until an admin restores it. */
    blocked: boolean("blocked").notNull().default(false),
    quarantineSource: text("quarantine_source").$type<QuarantineSource>(),
    quarantineReason: text("quarantine_reason"),
    statusBeforeQuarantine: text("status_before_quarantine").$type<TraceStatusValue>(),
    quarantinedAt: ts("quarantined_at"),
    removedReason: text("removed_reason"),
    /** When a moderator removed the trace (starts the content-retention clock). */
    removedAt: ts("removed_at"),
    /** Set by an admin to keep a removed trace's content past the retention period. */
    legalHoldAt: ts("legal_hold_at"),
    /** Content (blobs, search index, text columns) of a removed trace was purged; the row stays. */
    contentPurgedAt: ts("content_purged_at"),
    lastError: text("last_error"),
    // ranking (weighted sums U/D, raw counts, derived scores)
    upW: doublePrecision("up_w").notNull().default(0),
    downW: doublePrecision("down_w").notNull().default(0),
    upvotes: integer("upvotes").notNull().default(0),
    downvotes: integer("downvotes").notNull().default(0),
    quality: doublePrecision("quality").notNull().default(0.5),
    topScore: doublePrecision("top_score").notNull().default(0),
    hotScore: doublePrecision("hot_score").notNull().default(0),
    /** This trace's current term in the author's reputation sum. */
    repContribution: doublePrecision("rep_contribution").notNull().default(0),
    downloadCount: integer("download_count").notNull().default(0),
    publishedAt: ts("published_at"),
    processedAt: ts("processed_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** First user prompt (truncated), kept so header-only edits can rebuild header_vector. */
    headerPrompt: text("header_prompt").notNull().default(""),
    toolNames: text("tool_names").array().notNull().default(sql`'{}'::text[]`),
    /** A: title/tags/description, B: first user prompt, D: agent/models/tool names. */
    headerVector: tsvector("header_vector"),
  },
  (t) => [
    uniqueIndex("traces_user_source_key_uq").on(t.userId, t.sourceKeyHash),
    index("traces_user_created_idx").on(t.userId, t.createdAt.desc(), t.id.desc()),
    index("traces_status_published_idx").on(t.status, t.publishedAt.desc(), t.id.desc()),
    index("traces_status_hot_idx").on(t.status, t.hotScore.desc(), t.id.desc()),
    index("traces_status_top_idx").on(t.status, t.topScore.desc(), t.id.desc()),
    index("traces_agent_idx").on(t.agent),
    index("traces_quality_idx").on(t.quality),
    index("traces_total_tokens_idx").on(t.totalTokens),
    index("traces_tool_calls_idx").on(t.toolCallCount),
    index("traces_models_gin").using("gin", t.models),
    index("traces_languages_gin").using("gin", t.languages),
    index("traces_tags_gin").using("gin", t.tags),
    index("traces_tool_kinds_gin").using("gin", t.toolKinds),
    index("traces_header_vector_gin").using("gin", t.headerVector),
    index("traces_title_trgm").using("gin", t.title.op("gin_trgm_ops")),
    check(
      "traces_status_ck",
      sql`${t.status} in ('uploading', 'processing', 'draft', 'published', 'quarantined', 'removed', 'failed')`,
    ),
  ],
);

export const traceRevisions = pgTable(
  "trace_revisions",
  {
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    blobKey: text("blob_key").notNull(),
    contentSha256: text("content_sha256").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** "upload" | "manual_redaction" | "edit" */
    source: text("source").notNull(),
    createdAt: createdAt(),
    supersededAt: ts("superseded_at"),
    blobDeletedAt: ts("blob_deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.revision] }),
    index("trace_revisions_superseded_idx")
      .on(t.supersededAt)
      .where(sql`${t.blobDeletedAt} is null`),
  ],
);

/** Search chunks: ~8 KB slices of prompts and assistant text (tool output excluded). */
export const traceSearchChunks = pgTable(
  "trace_search_chunks",
  {
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    ord: integer("ord").notNull(),
    kind: text("kind").$type<"prompt" | "assistant">().notNull(),
    /** Chunk text, kept for ts_headline snippets. */
    content: text("content").notNull(),
    vector: tsvector("vector").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.ord] }),
    index("trace_search_chunks_vector_gin").using("gin", t.vector),
  ],
);

export const traceVotes = pgTable(
  "trace_votes",
  {
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    value: integer("value").notNull(),
    weight: doublePrecision("weight").notNull(),
    voidedAt: ts("voided_at"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.userId] }),
    index("trace_votes_user_idx").on(t.userId),
    check("trace_votes_value_ck", sql`${t.value} in (-1, 1)`),
  ],
);

// ---------------------------------------------------------------- collections
export type CollectionMemberRole = "contributor";

/**
 * Repo-style collections: addressed as `/c/<owner username>/<name>`. `name` is unique per owner
 * (lowercase, see COLLECTION_NAME_RE in api-contract) and only changes through an explicit rename,
 * which leaves a row in `collection_redirects` so old URLs keep working.
 */
export const collections = pgTable(
  "collections",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    /** Markdown "card" shown on the collection page and included in exported datasets. */
    readme: text("readme"),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    visibility: text("visibility").$type<"public" | "private">().notNull().default("public"),
    itemCount: integer("item_count").notNull().default(0),
    likeCount: integer("like_count").notNull().default(0),
    /** Export requests for this collection (cache hits included). */
    downloadCount: integer("download_count").notNull().default(0),
    /** Hidden by an admin: only the owner and admins can see it. */
    hiddenAt: ts("hidden_at"),
    hiddenReason: text("hidden_reason"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("collections_owner_idx").on(t.ownerId, t.updatedAt.desc()),
    uniqueIndex("collections_owner_name_uq").on(t.ownerId, t.name),
    index("collections_visibility_updated_idx").on(t.visibility, t.updatedAt.desc()),
    index("collections_title_trgm").using("gin", t.title.op("gin_trgm_ops")),
    index("collections_name_trgm").using("gin", t.name.op("gin_trgm_ops")),
    index("collections_tags_gin").using("gin", t.tags),
    check("collections_visibility_ck", sql`${t.visibility} in ('public', 'private')`),
    check("collections_name_ck", sql`${t.name} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'`),
  ],
);

export const collectionItems = pgTable(
  "collection_items",
  {
    collectionId: text("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    note: text("note"),
    /** Who added the item (owner or a contributor); contributors may only remove their own. */
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    addedAt: ts("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.collectionId, t.traceId] }),
    index("collection_items_position_idx").on(t.collectionId, t.position),
    index("collection_items_trace_idx").on(t.traceId),
  ],
);

/** Users other than the owner who may add (and upload) traces into a collection. */
export const collectionMembers = pgTable(
  "collection_members",
  {
    collectionId: text("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<CollectionMemberRole>().notNull().default("contributor"),
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.collectionId, t.userId] }),
    index("collection_members_user_idx").on(t.userId),
    check("collection_members_role_ck", sql`${t.role} in ('contributor')`),
  ],
);

export const collectionLikes = pgTable(
  "collection_likes",
  {
    collectionId: text("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.collectionId, t.userId] }),
    index("collection_likes_recent_idx").on(t.collectionId, t.createdAt),
    index("collection_likes_user_idx").on(t.userId),
  ],
);

/** Old names of renamed collections (`/c/<owner>/<old>` → the collection). */
export const collectionRedirects = pgTable(
  "collection_redirects",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    oldName: text("old_name").notNull(),
    collectionId: text("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerId, t.oldName] }),
    index("collection_redirects_collection_idx").on(t.collectionId),
  ],
);

// ---------------------------------------------------------------- exports
export type ExportStatusValue = "queued" | "building" | "ready" | "failed" | "expired";

export const exportsTable = pgTable(
  "exports",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    collectionId: text("collection_id").references(() => collections.id, { onDelete: "set null" }),
    /** Normalized TraceFilter (for filter exports) or quality filter (for collection exports). */
    filter: jsonb("filter").$type<Record<string, unknown>>().notNull().default({}),
    format: text("format").$type<"canonical" | "openai-chat">().notNull(),
    includeReasoning: boolean("include_reasoning").notNull().default(true),
    /** "surrogates" (synthetic values) or "placeholders" ([REDACTED_…] kept). */
    replacements: text("replacements")
      .$type<"surrogates" | "placeholders">()
      .notNull()
      .default("placeholders"),
    status: text("status").$type<ExportStatusValue>().notNull(),
    /** sha256 of (sorted trace ids + revisions, format, filters, source). */
    cacheKey: text("cache_key").notNull(),
    blobKey: text("blob_key"),
    fileName: text("file_name"),
    /** Private-collection export: only the requester (and admins) may read it. */
    restricted: boolean("restricted").notNull().default(false),
    traceCount: integer("trace_count"),
    excludedCount: integer("excluded_count"),
    excludedReasons: jsonb("excluded_reasons")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    manifest: jsonb("manifest").$type<Record<string, unknown>>(),
    error: text("error"),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    expiresAt: ts("expires_at"),
  },
  (t) => [
    index("exports_cache_key_idx").on(t.cacheKey, t.status),
    index("exports_user_idx").on(t.userId, t.createdAt.desc()),
    index("exports_expires_idx").on(t.status, t.expiresAt),
    check(
      "exports_status_ck",
      sql`${t.status} in ('queued', 'building', 'ready', 'failed', 'expired')`,
    ),
  ],
);

/** Snapshot of the traces selected for an export (also used to invalidate cached zips). */
export const exportTraces = pgTable(
  "export_traces",
  {
    exportId: text("export_id")
      .notNull()
      .references(() => exportsTable.id, { onDelete: "cascade" }),
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.exportId, t.traceId] }),
    index("export_traces_trace_idx").on(t.traceId),
  ],
);

// ---------------------------------------------------------------- moderation
export type ReportReasonValue =
  | "pii_leak"
  | "secret_leak"
  | "low_quality"
  | "spam"
  | "malicious"
  | "other";
export type ReportStatusValue = "open" | "auto_quarantined" | "actioned" | "dismissed";

export const reports = pgTable(
  "reports",
  {
    id: text("id").primaryKey(),
    traceId: text("trace_id").references(() => traces.id, { onDelete: "set null" }),
    reporterId: text("reporter_id").references(() => users.id, { onDelete: "set null" }),
    reason: text("reason").$type<ReportReasonValue>().notNull(),
    details: text("details"),
    status: text("status").$type<ReportStatusValue>().notNull().default("open"),
    resolvedBy: text("resolved_by").references(() => users.id, { onDelete: "set null" }),
    resolvedAt: ts("resolved_at"),
    resolutionNote: text("resolution_note"),
    createdAt: createdAt(),
  },
  (t) => [
    index("reports_status_idx").on(t.status, t.createdAt),
    index("reports_trace_idx").on(t.traceId),
    check(
      "reports_reason_ck",
      sql`${t.reason} in ('pii_leak', 'secret_leak', 'low_quality', 'spam', 'malicious', 'other')`,
    ),
  ],
);

export type ReputationReason =
  | "vote"
  | "trace_status"
  | "trace_deleted"
  | "vote_void"
  | "spam_removal"
  | "penalty_reversal"
  | "recompute";

/** Append-only reputation ledger: Σ delta per user == users.rep_score. */
export const reputationEvents = pgTable(
  "reputation_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    delta: doublePrecision("delta").notNull(),
    reason: text("reason").$type<ReputationReason>().notNull(),
    /** No FK: the ledger outlives deleted traces. */
    traceId: text("trace_id"),
    /** Voter whose vote caused this event (votes have a composite key). */
    voterId: text("voter_id"),
    createdAt: createdAt(),
  },
  (t) => [index("reputation_events_user_idx").on(t.userId, t.createdAt)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_log_target_idx").on(t.targetType, t.targetId),
    index("audit_log_created_idx").on(t.createdAt),
  ],
);

// ---------------------------------------------------------------- uploads & rate limits
export type UploadStatusValue = "pending" | "processing" | "processed" | "failed" | "expired";

/** A pending upload session (presigned PUT → complete → trace.process). */
export const uploads = pgTable(
  "uploads",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    traceId: text("trace_id")
      .notNull()
      .references(() => traces.id, { onDelete: "cascade" }),
    sourceKeyHash: text("source_key_hash").notNull(),
    agent: text("agent").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    publish: boolean("publish").notNull().default(false),
    /** Add the trace to this collection once processed (uploader must be owner or contributor). */
    collectionId: text("collection_id").references(() => collections.id, { onDelete: "set null" }),
    isUpdate: boolean("is_update").notNull().default(false),
    blobKey: text("blob_key").notNull(),
    status: text("status").$type<UploadStatusValue>().notNull().default("pending"),
    clientVersion: text("client_version"),
    redactorVersionClient: text("redactor_version_client"),
    error: text("error"),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    completedAt: ts("completed_at"),
    processedAt: ts("processed_at"),
  },
  (t) => [
    index("uploads_status_created_idx").on(t.status, t.createdAt),
    index("uploads_trace_idx").on(t.traceId),
    check(
      "uploads_status_ck",
      sql`${t.status} in ('pending', 'processing', 'processed', 'failed', 'expired')`,
    ),
  ],
);

/** Token buckets (PLAN §15). */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  tokens: doublePrecision("tokens").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

// ---------------------------------------------------------------- CLI device flow (fallback)
export type DeviceRequestStatus = "pending" | "approved" | "denied" | "expired" | "consumed";
export type DeviceClientInfo = {
  /** e.g. "cli/0.3.1" (from the x-traces-client header). */
  client?: string | null;
  /** e.g. "redact@1.0.0". */
  redactor?: string | null;
  userAgent?: string | null;
};

/**
 * Fallback device-code login (PLAN §9) for when Clerk's RFC 8628 grant is unavailable.
 * The device code is only stored as a sha256 hash. No API key secret is ever stored: the key is
 * minted when the CLI polls an approved request, returned once, and the row becomes `consumed`.
 */
export const cliDeviceRequests = pgTable(
  "cli_device_requests",
  {
    id: text("id").primaryKey(),
    deviceCodeHash: text("device_code_hash").notNull(),
    /** Normalized "XXXX-XXXX" code the user confirms in the browser. */
    userCode: text("user_code").notNull(),
    status: text("status").$type<DeviceRequestStatus>().notNull().default("pending"),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    clientInfo: jsonb("client_info").$type<DeviceClientInfo>().notNull().default({}),
    /** Current minimum poll interval (grows by 5 s on every slow_down, RFC 8628 §3.5). */
    intervalSec: integer("interval_sec").notNull().default(5),
    lastPolledAt: ts("last_polled_at"),
    /** Clerk API key id minted for this request (not a secret; lets users match it in settings). */
    apiKeyId: text("api_key_id"),
    expiresAt: ts("expires_at").notNull(),
    decidedAt: ts("decided_at"),
    consumedAt: ts("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("cli_device_requests_device_code_hash_uq").on(t.deviceCodeHash),
    uniqueIndex("cli_device_requests_user_code_uq").on(t.userCode),
    index("cli_device_requests_expires_idx").on(t.expiresAt),
    check(
      "cli_device_requests_status_ck",
      sql`${t.status} in ('pending', 'approved', 'denied', 'expired', 'consumed')`,
    ),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type TraceRow = typeof traces.$inferSelect;
export type TraceRevisionRow = typeof traceRevisions.$inferSelect;
export type VoteRow = typeof traceVotes.$inferSelect;
export type CollectionRow = typeof collections.$inferSelect;
export type CollectionItemRow = typeof collectionItems.$inferSelect;
export type CollectionMemberRow = typeof collectionMembers.$inferSelect;
export type ExportRow = typeof exportsTable.$inferSelect;
export type ReportRow = typeof reports.$inferSelect;
export type UploadRow = typeof uploads.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type DeviceRequestRow = typeof cliDeviceRequests.$inferSelect;
