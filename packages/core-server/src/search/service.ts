import type { SearchQuery, TraceFilter } from "@traces-host/api-contract";
import { and, desc, eq, gte, inArray, isNull, lte, not, type SQL, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { queryRows, textArray } from "../db/helpers.js";
import { traceSearchChunks, traces, traceVotes, users } from "../db/schema.js";
import { badRequest } from "../errors.js";
import type { TraceCardFields, TraceCardView } from "../mappers.js";
import { RANKING, SEARCH_RANKING } from "../ranking/constants.js";
import { resolveQualityFilter } from "../ranking/formulas.js";
import type { Viewer } from "../services/shared.js";
import { TS_CONFIG } from "./indexing.js";

/** Snippet highlight markers (Unicode private use; stripped from indexed text). Render as <mark>. */
export const SNIPPET_MARK_START = "";
export const SNIPPET_MARK_END = "";

export type SearchSort = "relevance" | "top" | "hot" | "new";

export interface SearchResult {
  items: TraceCardView[];
  nextCursor: string | null;
  /** Not computed (counting large result sets is expensive); kept for contract parity. */
  total: number | null;
}

export interface MatchedTrace {
  id: string;
  revision: number;
  sizeBytes: number;
  userId: string;
}

/** Swappable search backend (Postgres FTS today; ParadeDB/pg_search later). */
export interface SearchService {
  search(query: SearchQuery, viewer: Viewer): Promise<SearchResult>;
  /** Published traces matching a filter (for filter exports), newest first, at most `limit`. */
  matchTraces(filter: TraceFilter, limit: number): Promise<MatchedTrace[]>;
  /** Number of published traces matching a filter (capped at `cap`). */
  countTraces(filter: TraceFilter, cap: number): Promise<number>;
}

// ---------------------------------------------------------------- cursors

type CursorValue = number | string;
interface CursorData {
  s: SearchSort;
  v: CursorValue;
  id: string;
}

export function encodeCursor(c: CursorData): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeCursor(raw: string, sort: SearchSort): CursorData {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorData>;
    if (c.s !== sort || typeof c.id !== "string") throw new Error("mismatch");
    if (
      sort === "new"
        ? typeof c.v !== "string" || Number.isNaN(Date.parse(c.v))
        : typeof c.v !== "number" || !Number.isFinite(c.v)
    )
      throw new Error("bad value");
    return c as CursorData;
  } catch {
    throw badRequest("Invalid cursor");
  }
}

// ---------------------------------------------------------------- filters

const tsQuery = (q: string) => sql`websearch_to_tsquery(${TS_CONFIG}::regconfig, unaccent(${q}))`;

/**
 * WHERE conditions for TraceFilter over `traces` joined with `users` (author).
 * Only published traces by non-banned authors are ever matched.
 */
export function filterConditions(f: TraceFilter, opts: { applyHiddenRule?: boolean } = {}): SQL[] {
  const conds: SQL[] = [eq(traces.status, "published"), isNull(users.bannedAt)];
  if (f.agent?.length) conds.push(inArray(traces.agent, f.agent));
  if (f.model?.length) conds.push(sql`${traces.models} && ${textArray(f.model)}`);
  if (f.language?.length)
    conds.push(sql`${traces.languages} && ${textArray(f.language.map((l) => l.toLowerCase()))}`);
  if (f.toolKind?.length) conds.push(sql`${traces.toolKinds} ?| ${textArray(f.toolKind)}`);
  if (f.tag?.length)
    conds.push(sql`${traces.tags} && ${textArray(f.tag.map((t) => t.toLowerCase()))}`);
  if (f.author) conds.push(sql`lower(${users.username}) = lower(${f.author})`);
  if (f.minTokens !== undefined) conds.push(gte(traces.totalTokens, f.minTokens));
  if (f.maxTokens !== undefined) conds.push(lte(traces.totalTokens, f.maxTokens));
  if (f.minToolCalls !== undefined) conds.push(gte(traces.toolCallCount, f.minToolCalls));
  const qf = resolveQualityFilter(f);
  if (qf.minQuality !== undefined) conds.push(gte(traces.quality, qf.minQuality));
  if (qf.minRep !== undefined) conds.push(gte(users.reputation, qf.minRep));
  switch (f.reasoning) {
    case "raw":
      conds.push(eq(traces.hasRawReasoning, true));
      break;
    case "summary":
      conds.push(eq(traces.hasSummaryReasoning, true));
      break;
    case "none":
      conds.push(eq(traces.hasRawReasoning, false), eq(traces.hasSummaryReasoning, false));
      break;
    default:
      break; // "any" / undefined: no constraint
  }
  if (f.since) conds.push(gte(traces.publishedAt, sql`${f.since}::date`));
  if ((opts.applyHiddenRule ?? true) && !f.includeHidden) conds.push(not(hiddenCondition()));
  return conds;
}

/** quality < 0.3 with ≥ 5 weighted votes. */
export function hiddenCondition(): SQL {
  return sql`(${traces.quality} < ${RANKING.hidden.maxQuality} and ${traces.upW} + ${traces.downW} >= ${RANKING.hidden.minWeightedVotes})`;
}

const cardColumns = {
  id: traces.id,
  title: traces.title,
  status: traces.status,
  agent: traces.agent,
  primaryModel: traces.primaryModel,
  models: traces.models,
  languages: traces.languages,
  tags: traces.tags,
  inputTokens: traces.inputTokens,
  outputTokens: traces.outputTokens,
  totalTokens: traces.totalTokens,
  messageCount: traces.messageCount,
  toolCallCount: traces.toolCallCount,
  turnCount: traces.turnCount,
  upvotes: traces.upvotes,
  downvotes: traces.downvotes,
  quality: traces.quality,
  publishedAt: traces.publishedAt,
  createdAt: traces.createdAt,
  authorId: users.id,
  authorUsername: users.username,
  authorDisplayName: users.displayName,
  authorAvatarUrl: users.avatarUrl,
  authorReputation: users.reputation,
};

export type CardRow = TraceCardFields & {
  authorId: string;
  authorUsername: string;
  authorDisplayName: string | null;
  authorAvatarUrl: string | null;
  authorReputation: number;
  myVote: number | null;
};

export function cardViewFromRow(r: CardRow, snippet: string | null = null): TraceCardView {
  return {
    trace: {
      id: r.id,
      title: r.title,
      status: r.status,
      agent: r.agent,
      primaryModel: r.primaryModel,
      models: r.models,
      languages: r.languages,
      tags: r.tags,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      totalTokens: r.totalTokens,
      messageCount: r.messageCount,
      toolCallCount: r.toolCallCount,
      turnCount: r.turnCount,
      upvotes: r.upvotes,
      downvotes: r.downvotes,
      quality: r.quality,
      publishedAt: r.publishedAt,
      createdAt: r.createdAt,
    },
    author: {
      id: r.authorId,
      username: r.authorUsername,
      displayName: r.authorDisplayName,
      avatarUrl: r.authorAvatarUrl,
      reputation: r.authorReputation,
    },
    myVote: r.myVote,
    snippet,
  };
}

/** Columns + joins for TraceCard queries, reusable by other services (collections, owner listings). */
export function selectTraceCards(db: Executor, viewerId: string | null) {
  return db
    .select({
      ...cardColumns,
      myVote: viewerId ? sql<number | null>`${traceVotes.value}` : sql<number | null>`null::int`,
    })
    .from(traces)
    .innerJoin(users, eq(users.id, traces.userId))
    .leftJoin(
      traceVotes,
      viewerId
        ? and(
            eq(traceVotes.traceId, traces.id),
            eq(traceVotes.userId, viewerId),
            isNull(traceVotes.voidedAt),
          )
        : sql`false`,
    )
    .$dynamic();
}

// ---------------------------------------------------------------- Postgres implementation

export function createPostgresSearchService(ctx: Pick<ServiceContext, "db">): SearchService {
  const { db } = ctx;

  async function search(query: SearchQuery, viewer: Viewer): Promise<SearchResult> {
    const q = query.q?.trim() || null;
    const sort: SearchSort = query.sort === "relevance" && !q ? "hot" : query.sort;
    const limit = Math.min(Math.max(query.limit ?? 25, 1), 100);
    const conds = filterConditions(query);

    const tsq = q ? tsQuery(q) : null;
    const cm = db.$with("cm").as(
      db
        .select({
          traceId: traceSearchChunks.traceId,
          rank: sql<number>`max(ts_rank_cd(${traceSearchChunks.vector}, ${tsq ?? sql`''::tsquery`}))::float8`.as(
            "rank",
          ),
        })
        .from(traceSearchChunks)
        .where(tsq ? sql`${traceSearchChunks.vector} @@ ${tsq}` : sql`false`)
        .groupBy(traceSearchChunks.traceId),
    );

    let score: SQL<number> | null = null;
    if (q && tsq) {
      conds.push(
        sql`(${cm.traceId} is not null or ${traces.headerVector} @@ ${tsq} or (${traces.title} % ${q} and similarity(${traces.title}, ${q}) >= ${SEARCH_RANKING.trigramThreshold}))`,
      );
      score = sql<number>`((coalesce(${cm.rank}, 0)
        + ${SEARCH_RANKING.headerBoost}::float8 * coalesce(ts_rank_cd(${traces.headerVector}, ${tsq}), 0)::float8
        + ${SEARCH_RANKING.trigramWeight}::float8 * similarity(${traces.title}, ${q})::float8)
        * (${SEARCH_RANKING.qualityBase}::float8 + ${traces.quality}))`;
    }

    const sortExpr: SQL =
      sort === "relevance" && score
        ? score
        : sort === "top"
          ? sql`${traces.topScore}`
          : sort === "hot"
            ? sql`${traces.hotScore}`
            : sql`${traces.publishedAt}`;

    if (query.cursor) {
      const c = decodeCursor(query.cursor, sort);
      const v = sort === "new" ? sql`${c.v}::timestamptz` : sql`${c.v}::float8`;
      conds.push(sql`(${sortExpr}, ${traces.id}) < (${v}, ${c.id})`);
    }

    const base = db.with(cm); // empty CTE when there is no query text
    const viewerId = viewer?.userId ?? null;
    const rows = await base
      .select({
        ...cardColumns,
        myVote: viewerId ? sql<number | null>`${traceVotes.value}` : sql<number | null>`null::int`,
        sortValue: sql<number | string>`${sortExpr}`.as("sort_value"),
      })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .leftJoin(cm, q ? eq(cm.traceId, traces.id) : sql`false`)
      .leftJoin(
        traceVotes,
        viewerId
          ? and(
              eq(traceVotes.traceId, traces.id),
              eq(traceVotes.userId, viewerId),
              isNull(traceVotes.voidedAt),
            )
          : sql`false`,
      )
      .where(and(...conds))
      .orderBy(desc(sortExpr), desc(traces.id))
      .limit(limit + 1);

    const page = rows.slice(0, limit);
    let nextCursor: string | null = null;
    if (rows.length > limit) {
      const last = page[page.length - 1]!;
      const v =
        sort === "new" ? (last.publishedAt ?? new Date(0)).toISOString() : Number(last.sortValue);
      nextCursor = encodeCursor({ s: sort, v, id: last.id });
    }

    const snippets =
      q && page.length > 0
        ? await loadSnippets(
            db,
            page.map((r) => r.id),
            q,
          )
        : new Map<string, string>();
    return {
      items: page.map((r) => cardViewFromRow(r, snippets.get(r.id) ?? null)),
      nextCursor,
      total: null,
    };
  }

  function exportConditions(filter: TraceFilter): SQL[] {
    const conds = filterConditions(filter);
    const q = filter.q?.trim();
    if (q) {
      const tsq = tsQuery(q);
      conds.push(
        sql`(${traces.headerVector} @@ ${tsq} or exists (select 1 from trace_search_chunks c where c.trace_id = ${traces.id} and c.vector @@ ${tsq}) or (${traces.title} % ${q} and similarity(${traces.title}, ${q}) >= ${SEARCH_RANKING.trigramThreshold}))`,
      );
    }
    return conds;
  }

  async function countTraces(filter: TraceFilter, cap: number): Promise<number> {
    const sub = db
      .select({ one: sql`1` })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(and(...exportConditions(filter)))
      .limit(cap)
      .as("m");
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(sub);
    return r?.n ?? 0;
  }

  async function matchTraces(filter: TraceFilter, limit: number): Promise<MatchedTrace[]> {
    const conds = exportConditions(filter);
    return db
      .select({
        id: traces.id,
        revision: traces.revision,
        sizeBytes: traces.sizeBytes,
        userId: traces.userId,
      })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(and(...conds))
      .orderBy(desc(traces.publishedAt), desc(traces.id))
      .limit(limit);
  }

  return { search, matchTraces, countTraces };
}

/** ts_headline over each trace's best-matching chunk. */
async function loadSnippets(db: Executor, ids: string[], q: string): Promise<Map<string, string>> {
  const tsq = tsQuery(q);
  const opts = `MaxWords=35, MinWords=12, MaxFragments=2, FragmentDelimiter=" … ", StartSel=${SNIPPET_MARK_START}, StopSel=${SNIPPET_MARK_END}`;
  const rows = await queryRows<{ trace_id: string; snippet: string }>(
    db,
    sql`select distinct on (trace_id) trace_id,
          ts_headline(${TS_CONFIG}::regconfig, content, ${tsq}, ${opts}) as snippet
        from trace_search_chunks
        where trace_id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}) and vector @@ ${tsq}
        order by trace_id, ts_rank_cd(vector, ${tsq}) desc, ord asc`,
  );
  return new Map(rows.map((r) => [r.trace_id, r.snippet]));
}
