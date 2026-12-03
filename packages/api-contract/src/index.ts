import {
  AgentId,
  EXPORT_FORMATS,
  REPLACEMENT_MODES,
  RedactionCategory,
  ToolKind,
} from "@traces-host/format";
import { z } from "zod";

/** All REST endpoints live under this prefix. */
export const API_PREFIX = "/api/v1";
/**
 * Header sent by clients: "cli/<version> redact/<version>" (traces CLI) or
 * "traces-code/<version>" (Traces Code).
 */
export const CLIENT_HEADER = "x-traces-client";

export const ApiError = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});
export type ApiError = z.infer<typeof ApiError>;

export const ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "not_found",
  "bad_request",
  "conflict",
  "rate_limited",
  "payload_too_large",
  "upgrade_required",
  "internal",
  "service_unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

// ---------- Users ----------
export const PublicUser = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  reputation: z.number().int(),
});
export type PublicUser = z.infer<typeof PublicUser>;

export const Me = PublicUser.extend({
  role: z.enum(["user", "admin"]),
  canVote: z.boolean(),
  tosAcceptedAt: z.string().nullable(),
  /** Terms version the user last accepted (null: never, or only an unversioned acceptance). */
  tosVersion: z.string().nullable().optional(),
  /** Current Terms version; publishing requires `tosVersion === termsVersion`. */
  termsVersion: z.string().optional(),
  /** Whether the user accepted the current Terms (absent on servers that predate versioning). */
  termsAccepted: z.boolean().optional(),
});
export type Me = z.infer<typeof Me>;

/** POST /me/terms: accept the Terms of Service, Disclaimer and Privacy notice at `version`. */
export const AcceptTermsRequest = z.object({ version: z.string().min(1).max(40) });
export type AcceptTermsRequest = z.infer<typeof AcceptTermsRequest>;

// ---------- CLI bootstrap ----------
export const CliConfig = z.object({
  /** Clerk Frontend API origin, e.g. https://clerk.traces.host */
  clerkFrontendApi: z.string(),
  oauthClientId: z.string(),
  /** Whether Clerk's RFC 8628 device grant is enabled; if false the CLI uses the fallback flow. */
  deviceGrant: z.boolean(),
  minCliVersion: z.string(),
  minRedactorVersion: z.string(),
  maxUploadBytes: z.number().int(),
});
export type CliConfig = z.infer<typeof CliConfig>;

/** Fallback device flow (traces.host-hosted approval page that mints a Clerk user API key). */
export const DeviceStartResponse = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  verificationUriComplete: z.string(),
  interval: z.number().int(),
  expiresIn: z.number().int(),
});
export const DevicePollRequest = z.object({ deviceCode: z.string() });
export const DevicePollResponse = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("slow_down") }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("approved"), apiKey: z.string() }),
]);
export type DeviceStartResponse = z.infer<typeof DeviceStartResponse>;
export type DevicePollResponse = z.infer<typeof DevicePollResponse>;

// ---------- Uploads ----------
export const CreateUploadRequest = z.object({
  agent: AgentId,
  /** sha256 hex of `${agent}:${sessionId}`; lets re-uploads update the same trace. */
  sourceKeyHash: z.string().regex(/^[a-f0-9]{64}$/),
  /** Size of the gzipped body that will be PUT. */
  sizeBytes: z.number().int().positive(),
  /** sha256 hex of the gzipped body. */
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  publish: z.boolean().default(false),
  /** Add the trace to this collection (id) once processed; you must own or contribute to it. */
  collectionId: z.string().min(1).max(100).optional(),
});
export type CreateUploadRequest = z.infer<typeof CreateUploadRequest>;

export const CreateUploadResponse = z.object({
  uploadId: z.string(),
  traceId: z.string(),
  /** true when this upload updates an existing trace (same sourceKeyHash). */
  isUpdate: z.boolean(),
  /** Echoes the accepted collectionId (older servers omit it: they ignore collectionId). */
  collectionId: z.string().nullable().optional(),
  putUrl: z.string(),
  putHeaders: z.record(z.string(), z.string()),
  expiresAt: z.string(),
});
export type CreateUploadResponse = z.infer<typeof CreateUploadResponse>;

export const TRACE_STATUSES = [
  "uploading",
  "processing",
  "draft",
  "published",
  "quarantined",
  "removed",
  "failed",
] as const;
export const TraceStatus = z.enum(TRACE_STATUSES);
export type TraceStatus = z.infer<typeof TraceStatus>;

export const CompleteUploadResponse = z.object({ traceId: z.string(), status: TraceStatus });

// ---------- Traces ----------
export const RiskFlag = z.object({
  code: z.string(),
  severity: z.enum(["info", "warn", "high"]),
  message: z.string(),
});
export type RiskFlag = z.infer<typeof RiskFlag>;

export const TraceCard = z.object({
  id: z.string(),
  title: z.string(),
  status: TraceStatus,
  author: PublicUser,
  agent: AgentId,
  primaryModel: z.string().nullable(),
  models: z.array(z.string()),
  languages: z.array(z.string()),
  tags: z.array(z.string()),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  messageCount: z.number().int(),
  toolCallCount: z.number().int(),
  turnCount: z.number().int(),
  upvotes: z.number().int(),
  downvotes: z.number().int(),
  quality: z.number(),
  myVote: z.union([z.literal(1), z.literal(-1), z.null()]),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  snippet: z.string().nullable(),
});
export type TraceCard = z.infer<typeof TraceCard>;

export const TraceDetail = TraceCard.extend({
  description: z.string().nullable(),
  agentVersion: z.string().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
  /** Cost the agent reported (only some agents report one). */
  costUsd: z.number().nullable(),
  /** List-price estimate from token counts (USD); partial when costUnpricedModels is non-empty. */
  estimatedCostUsd: z.number().nullable(),
  /** Models whose tokens are not included in estimatedCostUsd because no price was found. */
  costUnpricedModels: z.array(z.string()),
  durationMs: z.number().nullable(),
  toolKinds: z.record(z.string(), z.number()),
  sizeBytes: z.number().int(),
  redactionCounts: z.partialRecord(RedactionCategory, z.number()),
  riskFlags: z.array(RiskFlag),
  redactorVersions: z.array(z.string()),
  /** Verification failed on the server; the trace cannot be published. */
  blocked: z.boolean(),
  /** Processing error message when status is "failed". */
  lastError: z.string().nullable(),
  downloadCount: z.number().int(),
  revision: z.number().int(),
  isOwner: z.boolean(),
  /**
   * Owner only: a newer uploaded revision waiting for review. Re-uploads of a published trace
   * (without publish: true) are held here until the owner publishes or discards them.
   * Always null for other viewers (and omitted by older servers).
   */
  pendingRevision: z.number().int().nullable().default(null),
});
export type TraceDetail = z.infer<typeof TraceDetail>;

export const SORTS = ["relevance", "top", "hot", "new"] as const;
export const QUALITY_PRESETS = ["all", "no_negatives", "trusted"] as const;
export type QualityPreset = (typeof QUALITY_PRESETS)[number];

const csv = <T extends z.ZodTypeAny>(item: T) =>
  z.preprocess((v) => (typeof v === "string" ? v.split(",").filter(Boolean) : v), z.array(item));

/** Filters shared by search, listing and export. */
export const TraceFilter = z.object({
  q: z.string().max(500).optional(),
  agent: csv(AgentId).optional(),
  model: csv(z.string().max(200)).optional(),
  language: csv(z.string().max(50)).optional(),
  toolKind: csv(ToolKind).optional(),
  tag: csv(z.string().max(50)).optional(),
  author: z.string().max(100).optional(),
  minTokens: z.coerce.number().int().nonnegative().optional(),
  maxTokens: z.coerce.number().int().nonnegative().optional(),
  minToolCalls: z.coerce.number().int().nonnegative().optional(),
  minRep: z.coerce.number().int().optional(),
  minQuality: z.coerce.number().min(0).max(1).optional(),
  preset: z.enum(QUALITY_PRESETS).optional(),
  reasoning: z.enum(["any", "raw", "summary", "none"]).optional(),
  since: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  includeHidden: z.union([z.boolean(), z.stringbool()]).optional(),
});
export type TraceFilter = z.infer<typeof TraceFilter>;

export const SearchQuery = TraceFilter.extend({
  sort: z.enum(SORTS).default("hot"),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type SearchQuery = z.infer<typeof SearchQuery>;

export const SearchResponse = z.object({
  items: z.array(TraceCard),
  nextCursor: z.string().nullable(),
  total: z.number().int().nullable(),
});
export type SearchResponse = z.infer<typeof SearchResponse>;

export const UpdateTraceRequest = z.object({
  title: z.string().min(1).max(300).optional(),
  description: z.string().max(5000).nullable().optional(),
  tags: z
    .array(
      z
        .string()
        .min(1)
        .max(50)
        .regex(/^[a-z0-9][a-z0-9-]*$/),
    )
    .max(10)
    .optional(),
  /** Exact strings to redact everywhere in the trace (manual redaction on the review page). */
  redactStrings: z.array(z.string().min(1).max(2000)).max(100).optional(),
});
export type UpdateTraceRequest = z.infer<typeof UpdateTraceRequest>;

/** Risk flags meaning name detection (NER) didn't run, or failed, and the user didn't opt out. */
export const NER_NOT_RUN_FLAGS = ["ner_not_run", "ner_failed"] as const;

/**
 * Risk flags meaning NER ran but didn't cover the whole trace: it had more text than NER scans
 * (docs/plans/PRODUCTION_READINESS_PLAN.md §R20).
 */
export const NER_PARTIAL_FLAGS = ["ner_budget_exceeded"] as const;

/**
 * Why publishing needs `acknowledgeNerNotRun`, also the `details.reason` of the 400 refusing it:
 * `ner_not_run` when NER didn't run (or failed), `ner_budget_exceeded` when it ran on part of the
 * trace only.
 */
export type NerAcknowledgementReason = "ner_not_run" | "ner_budget_exceeded";

/** Why publishing a trace with these risk flags needs `acknowledgeNerNotRun`, or null if it doesn't. */
export function nerAcknowledgementReason(
  flags: readonly { code: string }[],
): NerAcknowledgementReason | null {
  const has = (codes: readonly string[]) => flags.some((f) => codes.includes(f.code));
  if (has(NER_NOT_RUN_FLAGS)) return "ner_not_run";
  if (has(NER_PARTIAL_FLAGS)) return "ner_budget_exceeded";
  return null;
}

/** True when publishing these flags needs `acknowledgeNerNotRun` (see PublishRequest). */
export function needsNerAcknowledgement(flags: readonly { code: string }[]): boolean {
  return nerAcknowledgementReason(flags) !== null;
}

export const PublishRequest = z.object({
  acceptCc0: z.literal(true),
  /**
   * Required when the trace carries `ner_not_run`, `ner_failed` or `ner_budget_exceeded`: the
   * owner checked it for names themselves, since the name detector didn't run on their machine or
   * covered only part of the trace.
   */
  acknowledgeNerNotRun: z.literal(true).optional(),
});

/** Body of POST /traces/:id/pending/publish (may be empty). */
export const PublishPendingRequest = z.object({
  /**
   * As in PublishRequest, when the pending update of a published trace was redacted without NER or
   * with partial NER.
   */
  acknowledgeNerNotRun: z.literal(true).optional(),
});

export const VoteRequest = z.object({ value: z.union([z.literal(1), z.literal(-1)]) });
export const VoteResponse = z.object({
  upvotes: z.number().int(),
  downvotes: z.number().int(),
  quality: z.number(),
  myVote: z.union([z.literal(1), z.literal(-1), z.null()]),
});
export type VoteResponse = z.infer<typeof VoteResponse>;

export const REPORT_REASONS = [
  "pii_leak",
  "secret_leak",
  "low_quality",
  "spam",
  "malicious",
  "other",
] as const;
/** Longest contact address an anonymous reporter may leave (RFC 5321 path limit). */
export const REPORT_CONTACT_MAX = 254;
export const ReportRequest = z.object({
  reason: z.enum(REPORT_REASONS),
  details: z.string().max(2000).optional(),
  /**
   * Anonymous reports only: an email address where a moderator may reach the reporter. Ignored
   * for signed-in reporters. Deleted once the report is resolved (docs/plans/BETA_READINESS_PLAN.md
   * W8).
   */
  contact: z.string().trim().max(REPORT_CONTACT_MAX).pipe(z.email()).optional(),
  /** Anonymous reports only: `formToken` from `GET /traces/:id/report`. */
  formToken: z.string().max(200).optional(),
  /** Left empty by people; a form field hidden from them (anonymous reports with it are refused). */
  website: z.string().max(2000).optional(),
});
export type ReportRequest = z.infer<typeof ReportRequest>;

/** `GET /traces/:id/report`: what an anonymous report must send back. */
export const ReportFormResponse = z.object({
  formToken: z.string(),
  /** The token is refused before this many milliseconds have passed since it was issued. */
  minDelayMs: z.number().int(),
  /** The token expires this many milliseconds after it was issued. */
  maxAgeMs: z.number().int(),
});
export type ReportFormResponse = z.infer<typeof ReportFormResponse>;

// ---------- Collections ----------
export const Visibility = z.enum(["public", "private"]);

/**
 * Repo-style collection name, unique per owner: `/c/<owner>/<name>`. Lowercase letters, digits,
 * `.`, `_` and `-`; starts with a letter or digit; at most 64 characters.
 */
export const COLLECTION_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CollectionName = z
  .string()
  .regex(
    COLLECTION_NAME_RE,
    "Use 1-64 lowercase letters, digits, '.', '_' or '-' (starting with a letter or digit)",
  );

/** Suggests a valid collection name from a title (may be empty when nothing usable remains). */
export function collectionNameFromTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64)
    .replace(/[-.]+$/g, "");
}

/** Web path of a collection page. */
export function collectionPath(owner: string, name: string): string {
  return `/c/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export type CollectionRef = { id: string } | { owner: string; name: string };

/**
 * Parses what users type to name a collection: `owner/name`, a `/c/owner/name` path or full URL
 * (extra path segments such as `/traces` are ignored), `/c/<id>`, or a bare `c_…` id.
 */
export function parseCollectionRef(input: string): CollectionRef | null {
  let s = input.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      return null;
    }
  }
  s = s.replace(/[?#].*$/, "");
  const parts = s
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts[0] === "c") parts.shift();
  else if (s.startsWith("/")) return null;
  const isId = (v: string) => /^c_[0-9A-Za-z]{12,16}$/.test(v);
  if (parts.length === 1) return isId(parts[0]!) ? { id: parts[0]! } : null;
  if (parts.length >= 2 && parts[0] && parts[1]) {
    if (parts.length > 2 && !s.includes("/c/") && !s.startsWith("c/")) return null;
    return { owner: parts[0], name: parts[1].toLowerCase() };
  }
  return null;
}

export const CollectionTag = z
  .string()
  .min(1)
  .max(50)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

/** Viewer's relation to a collection: owner, contributor (may add traces) or none. */
export const CollectionRole = z.enum(["owner", "contributor"]);
export type CollectionRole = z.infer<typeof CollectionRole>;

export const CollectionSummary = z.object({
  id: z.string(),
  /** Repo name, unique per owner. Older servers omit it. */
  name: z.string().default(""),
  title: z.string(),
  description: z.string().nullable(),
  visibility: Visibility,
  owner: PublicUser,
  /** All items, including drafts only their uploaders can see. */
  itemCount: z.number().int(),
  /** Published items (set by search and detail; null when not computed). */
  publishedCount: z.number().int().nullable().default(null),
  tags: z.array(z.string()).default([]),
  likeCount: z.number().int().default(0),
  downloadCount: z.number().int().default(0),
  /** The viewer's role, when they own or contribute to the collection. */
  role: CollectionRole.nullable().default(null),
  updatedAt: z.string(),
});
export type CollectionSummary = z.infer<typeof CollectionSummary>;

export const CollectionStats = z.object({
  publishedCount: z.number().int(),
  totalTokens: z.number(),
  agents: z.array(z.object({ name: z.string(), count: z.number().int() })),
  models: z.array(z.object({ name: z.string(), count: z.number().int() })),
  languages: z.array(z.object({ name: z.string(), count: z.number().int() })),
  lastPublishedAt: z.string().nullable(),
});
export type CollectionStats = z.infer<typeof CollectionStats>;

export const CollectionDetail = CollectionSummary.extend({
  isOwner: z.boolean(),
  readme: z.string().nullable().default(null),
  likedByMe: z.boolean().default(false),
  /** Hidden by a moderator (only the owner and admins can still see it). */
  hidden: z.boolean().default(false),
  contributors: z.array(PublicUser).default([]),
  createdAt: z.string().optional(),
  stats: CollectionStats.nullable().default(null),
  items: z.array(
    z.object({
      trace: TraceCard,
      note: z.string().nullable(),
      position: z.number().int(),
      addedAt: z.string(),
      /** Who added it (null: unknown or deleted account). */
      addedBy: z.string().nullable().default(null),
    }),
  ),
});
export type CollectionDetail = z.infer<typeof CollectionDetail>;

export const COLLECTION_README_MAX = 50_000;

export const CreateCollectionRequest = z.object({
  title: z.string().min(1).max(120),
  /** Defaults to a name derived from the title. */
  name: CollectionName.optional(),
  description: z.string().max(2000).nullable().optional(),
  readme: z.string().max(COLLECTION_README_MAX).nullable().optional(),
  tags: z.array(CollectionTag).max(10).optional(),
  visibility: Visibility.default("public"),
});
export type CreateCollectionRequest = z.infer<typeof CreateCollectionRequest>;
/** Partial update (owner only). Changing `name` renames: the old name keeps redirecting. */
export const UpdateCollectionRequest = z.object({
  title: z.string().min(1).max(120).optional(),
  name: CollectionName.optional(),
  description: z.string().max(2000).nullable().optional(),
  readme: z.string().max(COLLECTION_README_MAX).nullable().optional(),
  tags: z.array(CollectionTag).max(10).optional(),
  visibility: Visibility.optional(),
});
export type UpdateCollectionRequest = z.infer<typeof UpdateCollectionRequest>;
export const AddCollectionItemRequest = z.object({
  traceId: z.string(),
  note: z.string().max(500).nullable().optional(),
});
export const ReorderCollectionRequest = z.object({ traceIds: z.array(z.string()).max(10_000) });

export const BULK_ADD_MAX = 500;
export const BulkAddItemsRequest = z.object({
  traceIds: z.array(z.string().min(1).max(100)).min(1).max(BULK_ADD_MAX),
});
export const BULK_SKIP_REASONS = ["already_added", "not_found", "full"] as const;
export const BulkAddItemsResponse = z.object({
  added: z.array(z.string()),
  skipped: z.array(z.object({ traceId: z.string(), reason: z.enum(BULK_SKIP_REASONS) })),
  collection: CollectionSummary,
});
export type BulkAddItemsResponse = z.infer<typeof BulkAddItemsResponse>;

/** `invited` until the user accepts; only `active` members are contributors. */
export const CollectionMemberStatus = z.enum(["invited", "active"]);
export type CollectionMemberStatus = z.infer<typeof CollectionMemberStatus>;
export const CollectionMember = z.object({
  user: PublicUser,
  role: CollectionRole,
  /** Older servers omit it (every member was active). Only the owner sees `invited` members. */
  status: CollectionMemberStatus.default("active"),
  /** When the member was added or invited. */
  addedAt: z.string(),
});
export type CollectionMember = z.infer<typeof CollectionMember>;
export const CollectionMembersResponse = z.object({ items: z.array(CollectionMember) });
/** Invites a contributor; they become one when they accept (`POST /me/invitations/:id`). */
export const AddMemberRequest = z.object({ username: z.string().min(1).max(100) });

/** A pending invitation to contribute to a collection (`GET /me/invitations`). */
export const CollectionInvitation = z.object({
  collection: CollectionSummary,
  /** Who sent it, or null if that account was deleted. */
  invitedBy: PublicUser.nullable(),
  invitedAt: z.string(),
});
export type CollectionInvitation = z.infer<typeof CollectionInvitation>;
export const CollectionInvitationsResponse = z.object({ items: z.array(CollectionInvitation) });
export type CollectionInvitationsResponse = z.infer<typeof CollectionInvitationsResponse>;

export const LikeResponse = z.object({ likeCount: z.number().int(), likedByMe: z.boolean() });
export type LikeResponse = z.infer<typeof LikeResponse>;

export const COLLECTION_SORTS = ["trending", "likes", "traces", "updated"] as const;
export type CollectionSort = (typeof COLLECTION_SORTS)[number];
export const CollectionSearchQuery = z.object({
  q: z.string().max(200).optional(),
  tag: z.string().max(50).optional(),
  owner: z.string().max(100).optional(),
  sort: z.enum(COLLECTION_SORTS).default("trending"),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(60).default(24),
});
export type CollectionSearchQuery = z.infer<typeof CollectionSearchQuery>;
export const CollectionSearchResponse = z.object({
  items: z.array(CollectionSummary),
  nextCursor: z.string().nullable(),
});
export type CollectionSearchResponse = z.infer<typeof CollectionSearchResponse>;

/** `GET /collections/resolve`: `owner` + `name`, or `ref` (`owner/name`, a /c/ URL or an id). */
export const ResolveCollectionQuery = z.object({
  owner: z.string().max(100).optional(),
  name: z.string().max(100).optional(),
  ref: z.string().max(500).optional(),
});

/** Your own traces (drafts included) for pickers: `GET /me/traces`. */
export const MyTracesQuery = z.object({
  status: z
    .preprocess(
      (v) => (typeof v === "string" ? v.split(",").filter(Boolean) : v),
      z.array(TraceStatus),
    )
    .optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const MyTracesResponse = z.object({
  items: z.array(TraceCard),
  nextCursor: z.string().nullable(),
});
export type MyTracesResponse = z.infer<typeof MyTracesResponse>;

// ---------- Exports ----------
export const ExportFormat = z.enum(EXPORT_FORMATS);
/**
 * How redacted values appear in downloads/exports: "surrogates" (default) replaces each
 * placeholder with a realistic synthetic value (training-ready); "placeholders" keeps
 * `[REDACTED_EMAIL_1]`-style placeholders.
 */
export const ReplacementMode = z.enum(REPLACEMENT_MODES);
export type ReplacementMode = z.infer<typeof ReplacementMode>;
export const CreateExportRequest = z
  .object({
    collectionId: z.string().optional(),
    filter: TraceFilter.optional(),
    format: ExportFormat.default("canonical"),
    includeReasoning: z.boolean().default(true),
    replacements: ReplacementMode.default("surrogates"),
  })
  .refine((v) => Boolean(v.collectionId) || Boolean(v.filter), {
    message:
      "Provide collectionId and/or filter (with a collection, the filter's quality fields apply)",
  });
export type CreateExportRequest = z.infer<typeof CreateExportRequest>;

export const EXPORT_STATUSES = ["queued", "building", "ready", "failed", "expired"] as const;
export const ExportJob = z.object({
  id: z.string(),
  status: z.enum(EXPORT_STATUSES),
  format: ExportFormat,
  /** Servers predating synthetic replacements omit it (their exports keep placeholders). */
  replacements: ReplacementMode.default("placeholders"),
  collectionId: z.string().nullable(),
  traceCount: z.number().int().nullable(),
  excludedCount: z.number().int().nullable(),
  /** Why traces were left out, e.g. { below_quality: 3, unpublished: 1 }. */
  excludedReasons: z.record(z.string(), z.number().int()).nullable(),
  sizeBytes: z.number().int().nullable(),
  downloadUrl: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type ExportJob = z.infer<typeof ExportJob>;

/** `GET /traces/:id/content`: `revision=pending` (owner only) returns the pending revision. */
export const TraceContentQuery = z.object({
  revision: z.enum(["live", "pending"]).default("live"),
});
export type TraceContentQuery = z.infer<typeof TraceContentQuery>;

export const DownloadQuery = z.object({
  format: ExportFormat.default("canonical"),
  includeReasoning: z.union([z.boolean(), z.stringbool()]).default(true),
  replacements: ReplacementMode.default("surrogates"),
});
export const DownloadResponse = z.object({
  url: z.string(),
  filename: z.string(),
  expiresAt: z.string(),
});
export type DownloadResponse = z.infer<typeof DownloadResponse>;

/** Route table (used for docs and typed clients). */
export const ROUTES = {
  me: "/me",
  acceptTerms: "/me/terms",
  cliConfig: "/cli/config",
  deviceStart: "/cli/device/start",
  devicePoll: "/cli/device/poll",
  uploads: "/uploads",
  completeUpload: (id: string) => `/uploads/${id}/complete`,
  traces: "/traces",
  trace: (id: string) => `/traces/${id}`,
  traceContent: (id: string) => `/traces/${id}/content`,
  /** Owner only: `GET` with `?revision=pending` returns the pending revision's content. */
  pendingTraceContent: (id: string) => `/traces/${id}/content?revision=pending`,
  /** Owner only: `DELETE` discards the pending revision. */
  tracePending: (id: string) => `/traces/${id}/pending`,
  /** Owner only: `POST` makes the pending revision live. */
  publishPending: (id: string) => `/traces/${id}/pending/publish`,
  traceDownload: (id: string) => `/traces/${id}/download`,
  publish: (id: string) => `/traces/${id}/publish`,
  unpublish: (id: string) => `/traces/${id}/unpublish`,
  vote: (id: string) => `/traces/${id}/vote`,
  report: (id: string) => `/traces/${id}/report`,
  collections: "/collections",
  collection: (id: string) => `/collections/${id}`,
  collectionItems: (id: string) => `/collections/${id}/items`,
  collectionItem: (id: string, traceId: string) => `/collections/${id}/items/${traceId}`,
  collectionItemsBulk: (id: string) => `/collections/${id}/items/bulk`,
  collectionLike: (id: string) => `/collections/${id}/like`,
  collectionMembers: (id: string) => `/collections/${id}/members`,
  collectionMember: (id: string, userId: string) => `/collections/${id}/members/${userId}`,
  collectionSearch: "/collections/search",
  collectionResolve: "/collections/resolve",
  myTraces: "/me/traces",
  /** Your pending collection invitations. */
  myInvitations: "/me/invitations",
  /** `POST` accepts the invitation to collection `id`, `DELETE` declines it. */
  myInvitation: (collectionId: string) => `/me/invitations/${collectionId}`,
  exports: "/exports",
  export: (id: string) => `/exports/${id}`,
} as const;

/** Compares dotted semver-ish versions. Returns -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  // Accept "name@1.2.3" forms (e.g. REDACTOR_VERSION = "redact@0.1.0") and a leading "v".
  const norm = (v: string) => v.slice(v.lastIndexOf("@") + 1).replace(/^v/, "");
  const pa = norm(a)
    .split(/[.+-]/)
    .map((x) => Number.parseInt(x, 10) || 0);
  const pb = norm(b)
    .split(/[.+-]/)
    .map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}
