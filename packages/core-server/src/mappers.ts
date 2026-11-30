/**
 * Row → api-contract mappers. Services return rows/views; route handlers call these to build
 * response bodies (all outputs are plain JSON-safe objects matching the zod contract).
 */
import type {
  CollectionDetail,
  CollectionSummary,
  ContentEstimate,
  ExportJob,
  Me,
  PublicUser,
  TraceCard,
  TraceDetail,
  VoteResponse,
} from "@traces-host/api-contract";
import type { AgentId, RedactionCategory } from "@traces-host/format";
import type { CollectionRow, ExportRow, TraceRow, UserRow } from "./db/schema.js";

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

/** The stored content estimate, or null when the trace was never scored or scoring failed. */
export function toContentEstimate(
  t: Pick<
    TraceRow,
    "contentScore" | "contentConfidence" | "contentSignals" | "contentScorerVersion"
  >,
): ContentEstimate | null {
  if (t.contentScore === null || t.contentConfidence === null || !t.contentScorerVersion)
    return null;
  return {
    score: t.contentScore,
    confidence: t.contentConfidence,
    version: t.contentScorerVersion,
    signals: (t.contentSignals ?? []).map((s) => ({
      code: s.code,
      impact: s.impact,
      detail: s.detail ?? null,
    })),
  };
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
    contentEstimate: toContentEstimate(t),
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

export function toCollectionSummary(c: CollectionRow, owner: AuthorFields): CollectionSummary {
  return {
    id: c.id,
    title: c.title,
    description: c.description,
    visibility: c.visibility,
    owner: toPublicUser(owner),
    itemCount: c.itemCount,
    updatedAt: c.updatedAt.toISOString(),
  };
}

export interface CollectionDetailView {
  collection: CollectionRow;
  owner: AuthorFields;
  isOwner: boolean;
  items: { trace: TraceCardView; note: string | null; position: number; addedAt: Date }[];
}

export function toCollectionDetail(v: CollectionDetailView): CollectionDetail {
  return {
    ...toCollectionSummary(v.collection, v.owner),
    isOwner: v.isOwner,
    items: v.items.map((i) => ({
      trace: toTraceCard(i.trace),
      note: i.note,
      position: i.position,
      addedAt: i.addedAt.toISOString(),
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
