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
export type TitleSource = "derived" | "user";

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
    /**
     * A newer revision (uploaded while the trace was published) waiting for the owner to review and
     * publish. The live columns and search index keep describing `revision` until then.
     */
    pendingRevision: integer("pending_revision"),
    title: text("title").notNull().default(""),
    /** `derived`: uploads refresh the title. `user`: the owner set it, uploads never change it. */
    titleSource: text("title_source").$type<TitleSource>().notNull().default("derived"),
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
    check("traces_title_source_ck", sql`${t.titleSource} in ('derived', 'user')`),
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
export type CollectionMemberStatus = "invited" | "active";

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
    /**
     * `invited` until the user accepts (docs/plans/BETA_READINESS_PLAN.md W4); only `active`
     * members are contributors. The default keeps rows added before invitations active.
     */
    status: text("status").$type<CollectionMemberStatus>().notNull().default("active"),
    addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
    /** When the invitation was sent (or, for rows from before invitations, the member added). */
    createdAt: createdAt(),
    /** When the user accepted the invitation; null while invited and for pre-invitation rows. */
    acceptedAt: ts("accepted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.collectionId, t.userId] }),
    index("collection_members_user_idx").on(t.userId),
    check("collection_members_role_ck", sql`${t.role} in ('contributor')`),
    check("collection_members_status_ck", sql`${t.status} in ('invited', 'active')`),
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
    /**
     * Anonymous reports only: the email address the reporter left, if any. Cleanup deletes it once
     * the report is resolved, or after `limits.anonymousReportContactRetentionDays`.
     */
    reporterContact: text("reporter_contact"),
    /**
     * Anonymous reports only: HMAC-SHA256 of the reporter's IP address under a key derived from
     * SECRETS_ENCRYPTION_KEY (never the address itself). Groups repeat reports from one
     * connection; cleanup deletes it with the contact.
     */
    reporterIpHash: text("reporter_ip_hash"),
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

/**
 * Blob deletions still owed (docs/plans/BETA_READINESS_PLAN.md §C4). A row is written in the
 * transaction that makes the blob unreachable and removed once the bucket confirms the delete;
 * failed deletes are retried by cleanup with backoff (services/blob-outbox.ts).
 */
export const pendingBlobDeletes = pgTable(
  "pending_blob_deletes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** An object key, or a key prefix (every object under it) when `isPrefix`. */
    key: text("key").notNull(),
    isPrefix: boolean("is_prefix").notNull().default(false),
    /** Why the blob became unreachable (for logs and debugging). */
    reason: text("reason").notNull(),
    createdAt: createdAt(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lastError: text("last_error"),
  },
  (t) => [index("pending_blob_deletes_next_attempt_idx").on(t.nextAttemptAt)],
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

// ---------------------------------------------------------------- manual redactions (re-applied to later uploads)
/**
 * Strings an owner redacted on the web, kept so later uploads of the same session (Traces Code
 * syncs every turn) get them redacted again. `secret` is a secret-box ciphertext of a JSON string
 * array; plaintext never touches logs or other tables.
 */
export const traceManualRedactions = pgTable("trace_manual_redactions", {
  traceId: text("trace_id")
    .primaryKey()
    .references(() => traces.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- inference (docs/plans/AGENT_PLAN.md §2)
export type InferenceFormat = "anthropic" | "openai";
export type InferenceKeyStatus = "active" | "invalid";
export type UsageWindowKindValue = "5h" | "week";
export type InferenceUsageStatus = "ok" | "error" | "aborted";

/** Singleton (`id = 1`). Money is integer micro-USD; null limit = unlimited. */
/**
 * The `anthropic-beta` values Traces Code sends (docs/plans/BETA_READINESS_PLAN.md G1), the
 * default of `inference_settings.anthropic_beta_allowlist`. From `requiredBetaHeaders` in
 * OpenCode's `packages/ai/src/protocols/anthropic-messages.ts` at the pinned upstream commit
 * (`apps/agent/upstream.json`):
 * - `interleaved-thinking-2025-05-14`: sent on every request.
 * - `mid-conversation-output-config-2026-07-01`: per-turn effort (Claude Opus 5+ and 5.1+ ids).
 * - `inline-tools-2026-09-15`: tools added or removed mid-conversation (Opus 4.8+, Claude 5+ ids).
 * - `thinking-binding-controls-2026-08-01`: `thinking.block_binding` (Claude 5.1+ ids).
 * Left out: `compact-2026-01-12` (needs `context_management`, which the gateway strips) and the
 * priced `fast-mode-2026-02-01` (needs `speed`, also stripped). Neither is set for this provider.
 */
export const DEFAULT_ANTHROPIC_BETA_ALLOWLIST: readonly string[] = Object.freeze([
  "interleaved-thinking-2025-05-14",
  "mid-conversation-output-config-2026-07-01",
  "inline-tools-2026-09-15",
  "thinking-binding-controls-2026-08-01",
]);

export const inferenceSettings = pgTable(
  "inference_settings",
  {
    id: integer("id").primaryKey().default(1),
    enabled: boolean("enabled").notNull().default(false),
    defaultLimit5hMicros: bigint("default_limit_5h_micros", { mode: "number" }),
    defaultLimitWeekMicros: bigint("default_limit_week_micros", { mode: "number" }),
    maxConcurrentRequests: integer("max_concurrent_requests").notNull().default(4),
    /**
     * Credit earned per 1M counted input / output tokens of a published Traces Code trace. The two
     * amounts add up; null counts as 0, and earning is off when both are null or 0.
     */
    creditInputMicrosPerMtok: bigint("credit_input_micros_per_mtok", { mode: "number" }),
    creditOutputMicrosPerMtok: bigint("credit_output_micros_per_mtok", { mode: "number" }),
    /** Most a session can earn in total (null = no cap). */
    creditMaxPerTraceMicros: bigint("credit_max_per_trace_micros", { mode: "number" }),
    /** Most a user can earn in a rolling 7 days (null = no cap). */
    creditMaxPerWeekMicros: bigint("credit_max_per_week_micros", { mode: "number" }),
    /** Most spendable credit a grant can bring a user to (null = no cap). */
    creditMaxBalanceMicros: bigint("credit_max_balance_micros", { mode: "number" }),
    /**
     * Global spend caps over the last hour and day, credit-funded spend included (null = no cap;
     * BETA_READINESS_PLAN.md G3). Over either, the gateway pauses free inference.
     */
    globalLimitHourMicros: bigint("global_limit_hour_micros", { mode: "number" }),
    globalLimitDayMicros: bigint("global_limit_day_micros", { mode: "number" }),
    /**
     * Accounts whose GitHub account is younger than this many days (or of unknown age) are new
     * accounts (null = no new-account rules).
     */
    newAccountMinGithubAgeDays: integer("new_account_min_github_age_days"),
    /** Default limits for new accounts (null = the default limits above apply). */
    newAccountLimit5hMicros: bigint("new_account_limit_5h_micros", { mode: "number" }),
    newAccountLimitWeekMicros: bigint("new_account_limit_week_micros", { mode: "number" }),
    /** Share of the normal credit a new account earns, 0-100 (100 = the same as everyone). */
    newAccountCreditEarnPercent: integer("new_account_credit_earn_percent").notNull().default(100),
    /** `anthropic-beta` values the gateway forwards to Anthropic upstreams; the rest are dropped. */
    anthropicBetaAllowlist: jsonb("anthropic_beta_allowlist")
      .$type<string[]>()
      .notNull()
      .default([...DEFAULT_ANTHROPIC_BETA_ALLOWLIST]),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    check("inference_settings_singleton_ck", sql`${t.id} = 1`),
    check(
      "inference_settings_spend_ck",
      sql`coalesce(${t.globalLimitHourMicros}, 0) >= 0 and coalesce(${t.globalLimitDayMicros}, 0) >= 0 and coalesce(${t.newAccountMinGithubAgeDays}, 0) >= 0 and coalesce(${t.newAccountLimit5hMicros}, 0) >= 0 and coalesce(${t.newAccountLimitWeekMicros}, 0) >= 0 and ${t.newAccountCreditEarnPercent} between 0 and 100`,
    ),
    check("inference_settings_concurrency_ck", sql`${t.maxConcurrentRequests} between 1 and 64`),
    check(
      "inference_settings_credit_ck",
      sql`coalesce(${t.creditInputMicrosPerMtok}, 0) >= 0 and coalesce(${t.creditOutputMicrosPerMtok}, 0) >= 0 and coalesce(${t.creditMaxPerTraceMicros}, 0) >= 0 and coalesce(${t.creditMaxPerWeekMicros}, 0) >= 0 and coalesce(${t.creditMaxBalanceMicros}, 0) >= 0`,
    ),
  ],
);

/** Per-user overrides. Null limit columns fall back to the defaults in `inference_settings`. */
export const inferenceUserLimits = pgTable("inference_user_limits", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  limit5hMicros: bigint("limit_5h_micros", { mode: "number" }),
  limitWeekMicros: bigint("limit_week_micros", { mode: "number" }),
  /** No inference at all for this user. */
  blocked: boolean("blocked").notNull().default(false),
  note: text("note"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  updatedBy: text("updated_by").references(() => users.id, { onDelete: "set null" }),
});

export const inferenceProviders = pgTable(
  "inference_providers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    format: text("format").$type<InferenceFormat>().notNull(),
    /** e.g. https://api.anthropic.com/v1 or https://api.example.com/v1 (no trailing slash). */
    baseUrl: text("base_url").notNull(),
    /** Extra, non-secret headers sent upstream (e.g. an org id). */
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    enabled: boolean("enabled").notNull().default(true),
    /** Round-robin cursor for assigning keys to new sessions. */
    rrCursor: bigint("rr_cursor", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [check("inference_providers_format_ck", sql`${t.format} in ('anthropic', 'openai')`)],
);

export const inferenceProviderKeys = pgTable(
  "inference_provider_keys",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id")
      .notNull()
      .references(() => inferenceProviders.id, { onDelete: "cascade" }),
    label: text("label").notNull().default(""),
    /** Secret-box ciphertext of the API key. */
    secret: text("secret").notNull(),
    last4: text("last4").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status").$type<InferenceKeyStatus>().notNull().default("active"),
    lastError: text("last_error"),
    lastUsedAt: ts("last_used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("inference_provider_keys_provider_idx").on(t.providerId),
    check("inference_provider_keys_status_ck", sql`${t.status} in ('active', 'invalid')`),
  ],
);

export const inferenceModels = pgTable(
  "inference_models",
  {
    /** Public slug the agent sees, e.g. `claude-sonnet-5-5`. */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(false),
    isDefault: boolean("is_default").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    contextWindow: integer("context_window").notNull().default(200_000),
    maxOutputTokens: integer("max_output_tokens").notNull().default(32_000),
    reasoning: boolean("reasoning").notNull().default(false),
    vision: boolean("vision").notNull().default(false),
    /** USD per 1M tokens. */
    priceInput: doublePrecision("price_input").notNull().default(0),
    priceOutput: doublePrecision("price_output").notNull().default(0),
    priceCacheRead: doublePrecision("price_cache_read").notNull().default(0),
    priceCacheWrite: doublePrecision("price_cache_write").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("inference_models_id_ck", sql`${t.id} ~ '^[a-z0-9][a-z0-9._-]{0,63}$'`),
    check(
      "inference_models_prices_ck",
      sql`${t.priceInput} >= 0 and ${t.priceOutput} >= 0 and ${t.priceCacheRead} >= 0 and ${t.priceCacheWrite} >= 0`,
    ),
    uniqueIndex("inference_models_default_uq").on(t.isDefault).where(sql`${t.isDefault}`),
  ],
);

/** Which providers serve a model, and under what upstream name. */
export const inferenceModelRoutes = pgTable(
  "inference_model_routes",
  {
    modelId: text("model_id")
      .notNull()
      .references(() => inferenceModels.id, { onDelete: "cascade", onUpdate: "cascade" }),
    providerId: text("provider_id")
      .notNull()
      .references(() => inferenceProviders.id, { onDelete: "cascade" }),
    upstreamModel: text("upstream_model").notNull(),
    /** Lower is preferred; only the best available tier is used. */
    priority: integer("priority").notNull().default(0),
    weight: integer("weight").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.modelId, t.providerId] }),
    check("inference_model_routes_weight_ck", sql`${t.weight} between 1 and 1000`),
  ],
);

/** Sticky (session, model) → provider + key. `session_key` is a sha256 hash, never a raw id. */
export const inferenceSessionAffinity = pgTable(
  "inference_session_affinity",
  {
    sessionKey: text("session_key").notNull(),
    modelId: text("model_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id")
      .notNull()
      .references(() => inferenceProviders.id, { onDelete: "cascade" }),
    keyId: text("key_id")
      .notNull()
      .references(() => inferenceProviderKeys.id, { onDelete: "cascade" }),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionKey, t.modelId] }),
    index("inference_session_affinity_updated_idx").on(t.updatedAt),
  ],
);

/** Spend windows that start on first use (5 hours / 7 days). */
export const inferenceUsageWindows = pgTable(
  "inference_usage_windows",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<UsageWindowKindValue>().notNull(),
    startedAt: ts("started_at").notNull(),
    spentMicros: bigint("spent_micros", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.kind] }),
    check("inference_usage_windows_kind_ck", sql`${t.kind} in ('5h', 'week')`),
  ],
);

/** Per-request usage ledger. Metadata only: no prompt or response content is ever stored. */
export const inferenceUsage = pgTable(
  "inference_usage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** No FKs below: the ledger outlives deleted models, providers and keys. */
    modelId: text("model_id").notNull(),
    providerId: text("provider_id"),
    keyId: text("key_id"),
    sessionKey: text("session_key"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    /** The part of `cost_micros` paid from credit (the rest went to the windows). */
    creditMicros: bigint("credit_micros", { mode: "number" }).notNull().default(0),
    /**
     * The token counts include an estimate because the upstream never reported usage in full
     * (an interrupted or failed stream; BETA_READINESS_PLAN.md G2).
     */
    estimated: boolean("estimated").notNull().default(false),
    /**
     * The gateway's id for the request, so a retried write records it once
     * (docs/plans/BETA_READINESS_PLAN.md G5). Null on rows written before it existed.
     */
    requestId: text("request_id"),
    status: text("status").$type<InferenceUsageStatus>().notNull(),
    httpStatus: integer("http_status"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    index("inference_usage_created_idx").on(t.createdAt),
    index("inference_usage_user_created_idx").on(t.userId, t.createdAt),
    uniqueIndex("inference_usage_request_id_uq")
      .on(t.requestId)
      .where(sql`${t.requestId} is not null`),
    check("inference_usage_status_ck", sql`${t.status} in ('ok', 'error', 'aborted')`),
    check(
      "inference_usage_credit_ck",
      sql`${t.creditMicros} >= 0 and ${t.creditMicros} <= ${t.costMicros}`,
    ),
  ],
);

// ---------------------------------------------------------------- credit (docs/plans/AGENT_PLAN.md §9, §10)
export type CreditLotSource = "earned" | "admin";
export type CreditEventKind =
  | "earn"
  | "debt_repaid"
  | "clawback_unpublish"
  | "clawback_delete"
  | "clawback_moderation"
  | "expire"
  | "debt_forgiven"
  | "admin_grant"
  | "admin_revoke"
  | "admin_debt_cleared";
export type CreditFlagKind =
  | "delete_after_credit"
  | "spent_then_clawed"
  | "debt_forgiven"
  | "repeat_unpublish"
  | "repeat_debt_forgiven";
export type CreditFlagSeverity = "info" | "warn" | "high";
export type CreditFlagStatus = "open" | "reviewed" | "dismissed";

/**
 * Tokens the gateway served per (user, session), the "verified" side of earning. Upserted with
 * every `ok` or `aborted` request; pruned 180 days after the session's last request.
 */
export const inferenceSessionTotals = pgTable(
  "inference_session_totals",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The `x-tc-session` hash, which equals the trace's `source_key_hash`. */
    sessionKey: text("session_key").notNull(),
    /** Uncached input tokens. */
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    /** Output tokens (reasoning included). */
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    requestCount: integer("request_count").notNull().default(0),
    firstAt: ts("first_at").notNull(),
    lastAt: ts("last_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.sessionKey] }),
    index("inference_session_totals_last_idx").on(t.lastAt),
  ],
);

/** Spendable credit, one lot per grant. Spent and taken back soonest-expiring first. */
export const inferenceCreditLots = pgTable(
  "inference_credit_lots",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").$type<CreditLotSource>().notNull(),
    /** No FK: kept after the trace is deleted. Null for admin grants. */
    traceId: text("trace_id"),
    sourceKeyHash: text("source_key_hash"),
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
    remainingMicros: bigint("remaining_micros", { mode: "number" }).notNull(),
    createdAt: createdAt(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    index("inference_credit_lots_user_expires_idx").on(t.userId, t.expiresAt),
    check("inference_credit_lots_source_ck", sql`${t.source} in ('earned', 'admin')`),
    check(
      "inference_credit_lots_amount_ck",
      sql`${t.amountMicros} > 0 and ${t.remainingMicros} >= 0 and ${t.remainingMicros} <= ${t.amountMicros}`,
    ),
  ],
);

/**
 * Append-only credit history. Per-session earned and clawed-back totals are sums over it (keyed
 * by user + `source_key_hash`, so they survive deleting and re-uploading the trace).
 */
export const inferenceCreditEvents = pgTable(
  "inference_credit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<CreditEventKind>().notNull(),
    /** No FK: the history outlives deleted traces. */
    traceId: text("trace_id"),
    sourceKeyHash: text("source_key_hash"),
    /** The lot an `expire` or `admin_revoke` (or the lot an `earn` / `admin_grant` created). */
    lotId: text("lot_id"),
    /** Counted tokens, input + output (`earn` only). */
    tokens: bigint("tokens", { mode: "number" }),
    /** The counted input / output split of `tokens` (`earn` only; null on events before the split). */
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    /** The event's total. */
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
    /** The part taken from spendable credit. */
    fromCreditMicros: bigint("from_credit_micros", { mode: "number" }).notNull().default(0),
    /** The part added to debt. */
    toDebtMicros: bigint("to_debt_micros", { mode: "number" }).notNull().default(0),
    /** The admin for `admin_*` events and admin-reviewed actions; null for the system. */
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    /** Admin-written note (`admin_*` events only). */
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    index("inference_credit_events_user_idx").on(t.userId, t.createdAt),
    index("inference_credit_events_session_idx").on(t.userId, t.sourceKeyHash, t.kind),
    check(
      "inference_credit_events_kind_ck",
      sql`${t.kind} in ('earn', 'debt_repaid', 'clawback_unpublish', 'clawback_delete', 'clawback_moderation', 'expire', 'debt_forgiven', 'admin_grant', 'admin_revoke', 'admin_debt_cleared')`,
    ),
    check(
      "inference_credit_events_amount_ck",
      sql`${t.amountMicros} >= 0 and ${t.fromCreditMicros} >= 0 and ${t.toDebtMicros} >= 0`,
    ),
  ],
);

/**
 * Clawbacks the balance could not cover. Repaid from future credit; reads treat debt unchanged
 * for 15 days as 0 and the hourly cleanup records the forgiveness. The row also serves as the
 * per-user lock every credit mutation takes first.
 */
export const inferenceCreditDebts = pgTable(
  "inference_credit_debts",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    debtMicros: bigint("debt_micros", { mode: "number" }).notNull().default(0),
    /** Last time `debt_micros` changed (starts the forgiveness clock). */
    changedAt: ts("changed_at").notNull(),
  },
  (t) => [check("inference_credit_debts_amount_ck", sql`${t.debtMicros} >= 0`)],
);

/** Credit behavior for admins to review (§10). Flags never act on their own. */
export const inferenceCreditFlags = pgTable(
  "inference_credit_flags",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<CreditFlagKind>().notNull(),
    severity: text("severity").$type<CreditFlagSeverity>().notNull(),
    /** No FK: kept after the trace is deleted. Null for user-level flags. */
    traceId: text("trace_id"),
    /** Sum over every occurrence of the flag's amount (see CREDIT_RULES.flags). */
    amountMicros: bigint("amount_micros", { mode: "number" }),
    /** Numbers and ids only (amounts, counts, event ids); never content. */
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    count: integer("count").notNull().default(1),
    firstSeenAt: ts("first_seen_at").notNull(),
    lastSeenAt: ts("last_seen_at").notNull(),
    status: text("status").$type<CreditFlagStatus>().notNull().default("open"),
    reviewedAt: ts("reviewed_at"),
    reviewedBy: text("reviewed_by").references(() => users.id, { onDelete: "set null" }),
    reviewNote: text("review_note"),
  },
  (t) => [
    // At most one open flag per (user, kind, trace); repeats bump `count` instead.
    uniqueIndex("inference_credit_flags_open_uq")
      .on(t.userId, t.kind, sql`coalesce(${t.traceId}, '')`)
      .where(sql`${t.status} = 'open'`),
    index("inference_credit_flags_status_idx").on(t.status, t.lastSeenAt),
    index("inference_credit_flags_user_idx").on(t.userId, t.lastSeenAt),
    check(
      "inference_credit_flags_kind_ck",
      sql`${t.kind} in ('delete_after_credit', 'spent_then_clawed', 'debt_forgiven', 'repeat_unpublish', 'repeat_debt_forgiven')`,
    ),
    check("inference_credit_flags_severity_ck", sql`${t.severity} in ('info', 'warn', 'high')`),
    check(
      "inference_credit_flags_status_ck",
      sql`${t.status} in ('open', 'reviewed', 'dismissed')`,
    ),
    check("inference_credit_flags_count_ck", sql`${t.count} >= 1`),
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
export type PendingBlobDeleteRow = typeof pendingBlobDeletes.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type DeviceRequestRow = typeof cliDeviceRequests.$inferSelect;
export type InferenceSettingsRow = typeof inferenceSettings.$inferSelect;
export type InferenceUserLimitsRow = typeof inferenceUserLimits.$inferSelect;
export type InferenceProviderRow = typeof inferenceProviders.$inferSelect;
export type InferenceProviderKeyRow = typeof inferenceProviderKeys.$inferSelect;
export type InferenceModelRow = typeof inferenceModels.$inferSelect;
export type InferenceModelRouteRow = typeof inferenceModelRoutes.$inferSelect;
export type InferenceUsageRow = typeof inferenceUsage.$inferSelect;
export type InferenceSessionTotalsRow = typeof inferenceSessionTotals.$inferSelect;
export type CreditLotRow = typeof inferenceCreditLots.$inferSelect;
export type CreditEventRow = typeof inferenceCreditEvents.$inferSelect;
export type CreditDebtRow = typeof inferenceCreditDebts.$inferSelect;
export type CreditFlagRow = typeof inferenceCreditFlags.$inferSelect;
