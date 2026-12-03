/**
 * Row → api-contract mappers. Services return rows/views; route handlers call these to build
 * response bodies (all outputs are plain JSON-safe objects matching the zod contract).
 */
import type {
  CollectionDetail,
  CollectionInvitation,
  CollectionRole,
  CollectionStats,
  CollectionSummary,
  ExportJob,
  Me,
  PublicUser,
  TraceCard,
  TraceDetail,
  VoteResponse,
} from "@traces-host/api-contract";
import type { AgentId, RedactionCategory } from "@traces-host/format";
import type { CollectionRow, ExportRow, TraceRow, UserRow } from "./db/schema.js";
import { hasAcceptedTerms, TERMS_VERSION } from "./legal.js";

export type AuthorFields = Pick<
  UserRow,
  "id" | "username" | "displayName" | "avatarUrl" | "reputation"
>;

export function toPublicUser(u: AuthorFields): PublicUser {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    avatarUrl: u.avatarUrl,
    reputation: u.reputation,
  };
}

export function toMe(u: UserRow, canVote: boolean): Me {
  return {
    ...toPublicUser(u),
    role: u.role,
    canVote,
    tosAcceptedAt: u.tosAcceptedAt?.toISOString() ?? null,
    tosVersion: u.tosVersion,
    termsVersion: TERMS_VERSION,
    termsAccepted: hasAcceptedTerms(u),
  };
}

/** Columns needed to render a TraceCard (search selects only these). */
export type TraceCardFields = Pick<
  TraceRow,
  | "id"
  | "title"
  | "status"
  | "agent"
  | "primaryModel"
  | "models"
  | "languages"
  | "tags"
  | "inputTokens"
  | "outputTokens"
  | "totalTokens"
  | "messageCount"
  | "toolCallCount"
  | "turnCount"
  | "upvotes"
  | "downvotes"
  | "quality"
  | "publishedAt"
  | "createdAt"
>;

export interface TraceCardView {
  trace: TraceCardFields;
  author: AuthorFields;
  myVote: number | null;
  snippet?: string | null;
}

const asVote = (v: number | null | undefined): 1 | -1 | null => (v === 1 || v === -1 ? v : null);

export function toTraceCard(v: TraceCardView): TraceCard {
  const t = v.trace;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    author: toPublicUser(v.author),
    agent: t.agent as AgentId,
    primaryModel: t.primaryModel,
    models: t.models,
    languages: t.languages,
    tags: t.tags,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    totalTokens: t.totalTokens,
    messageCount: t.messageCount,
    toolCallCount: t.toolCallCount,
    turnCount: t.turnCount,
    upvotes: t.upvotes,
    downvotes: t.downvotes,
    quality: t.quality,
    myVote: asVote(v.myVote),
    publishedAt: t.publishedAt?.toISOString() ?? null,
    createdAt: t.createdAt.toISOString(),
    snippet: v.snippet ?? null,
  };
}

export interface TraceView {
  trace: TraceRow;
  author: AuthorFields;
  myVote: number | null;
  isOwner: boolean;
}

export function toTraceDetail(v: TraceView): TraceDetail {
  const t = v.trace;
  return {
    ...toTraceCard({ trace: t, author: v.author, myVote: v.myVote, snippet: null }),
    description: t.description,
    agentVersion: t.agentVersion,
    cacheReadTokens: t.cacheReadTokens,
    cacheWriteTokens: t.cacheWriteTokens,
    reasoningTokens: t.reasoningTokens,
    costUsd: t.costUsd,
    estimatedCostUsd: t.estimatedCostUsd,
    costUnpricedModels: t.costUnpricedModels,
    durationMs: t.durationMs,
    toolKinds: t.toolKinds,
    sizeBytes: t.sizeBytes,
    redactionCounts: t.redactionCounts as Partial<Record<RedactionCategory, number>>,
    riskFlags: t.riskFlags,
    redactorVersions: t.redactorPasses,
    blocked: t.blocked,
    lastError: t.lastError ?? null,
    downloadCount: t.downloadCount,
    revision: t.revision,
    isOwner: v.isOwner,
    // Only the owner learns that an update is waiting for review.
    pendingRevision: v.isOwner ? (t.pendingRevision ?? null) : null,
  };
}

export function toVoteResponse(r: {
  upvotes: number;
  downvotes: number;
  quality: number;
  myVote: number | null;
}): VoteResponse {
  return {
    upvotes: r.upvotes,
    downvotes: r.downvotes,
    quality: r.quality,
    myVote: asVote(r.myVote),
  };
}

export interface CollectionSummaryExtras {
  /** The viewer's role (owner/contributor), when known. */
  role?: CollectionRole | null;
  /** Published items, when computed. */
  publishedCount?: number | null;
}

export function toCollectionSummary(
  c: CollectionRow,
  owner: AuthorFields,
  extras: CollectionSummaryExtras = {},
): CollectionSummary {
  return {
    id: c.id,
    name: c.name,
    title: c.title,
    description: c.description,
    visibility: c.visibility,
    owner: toPublicUser(owner),
    itemCount: c.itemCount,
    publishedCount: extras.publishedCount ?? null,
    tags: c.tags,
    likeCount: c.likeCount,
    downloadCount: c.downloadCount,
    role: extras.role ?? null,
    updatedAt: c.updatedAt.toISOString(),
  };
}

/** A pending invitation to contribute (docs/plans/BETA_READINESS_PLAN.md W4). */
export function toCollectionInvitation(r: {
  collection: CollectionRow;
  owner: AuthorFields;
  invitedBy: AuthorFields | null;
  invitedAt: Date;
}): CollectionInvitation {
  return {
    collection: toCollectionSummary(r.collection, r.owner),
    invitedBy: r.invitedBy ? toPublicUser(r.invitedBy) : null,
    invitedAt: r.invitedAt.toISOString(),
  };
}

export interface CollectionStatsView {
  publishedCount: number;
  totalTokens: number;
  agents: { name: string; count: number }[];
  models: { name: string; count: number }[];
  languages: { name: string; count: number }[];
  lastPublishedAt: Date | null;
}

export interface CollectionDetailView {
  collection: CollectionRow;
  owner: AuthorFields;
  role: CollectionRole | null;
  isOwner: boolean;
  likedByMe: boolean;
  contributors: AuthorFields[];
  stats: CollectionStatsView | null;
  items: {
    trace: TraceCardView;
    note: string | null;
    position: number;
    addedAt: Date;
    addedBy: string | null;
  }[];
}

export function toCollectionStats(s: CollectionStatsView): CollectionStats {
  return { ...s, lastPublishedAt: s.lastPublishedAt?.toISOString() ?? null };
}

export function toCollectionDetail(v: CollectionDetailView): CollectionDetail {
  return {
    ...toCollectionSummary(v.collection, v.owner, {
      role: v.role,
      publishedCount: v.stats?.publishedCount ?? null,
    }),
    isOwner: v.isOwner,
    readme: v.collection.readme,
    likedByMe: v.likedByMe,
    hidden: v.collection.hiddenAt !== null,
    contributors: v.contributors.map(toPublicUser),
    createdAt: v.collection.createdAt.toISOString(),
    stats: v.stats ? toCollectionStats(v.stats) : null,
    items: v.items.map((i) => ({
      trace: toTraceCard(i.trace),
      note: i.note,
      position: i.position,
      addedAt: i.addedAt.toISOString(),
      addedBy: i.addedBy,
    })),
  };
}

export function toExportJob(e: ExportRow, downloadUrl: string | null): ExportJob {
  return {
    id: e.id,
    status: e.status,
    format: e.format,
    replacements: e.replacements,
    collectionId: e.collectionId,
    traceCount: e.traceCount,
    excludedCount: e.excludedCount,
    excludedReasons: (e.excludedReasons as Record<string, number> | null) ?? null,
    sizeBytes: e.sizeBytes,
    downloadUrl,
    error: e.error,
    createdAt: e.createdAt.toISOString(),
    expiresAt: e.expiresAt?.toISOString() ?? null,
  };
}
