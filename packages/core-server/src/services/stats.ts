import { and, eq, isNull, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import { traces, users } from "../db/schema.js";

export interface SiteStats {
  publishedTraces: number;
  contributors: number;
  totalTokens: number;
  toolCalls: number;
}

export type StatsService = ReturnType<typeof createStatsService>;

/** Public counters for the landing page (published traces by non-banned authors only). */
export function createStatsService(ctx: Pick<ServiceContext, "db">) {
  async function siteStats(): Promise<SiteStats> {
    const [r] = await ctx.db
      .select({
        publishedTraces: sql<number>`count(*)::int`,
        contributors: sql<number>`count(distinct ${traces.userId})::int`,
        totalTokens: sql<number>`coalesce(sum(${traces.totalTokens}), 0)::float8`,
        toolCalls: sql<number>`coalesce(sum(${traces.toolCallCount}), 0)::float8`,
      })
      .from(traces)
      .innerJoin(users, eq(users.id, traces.userId))
      .where(and(eq(traces.status, "published"), isNull(users.bannedAt)));
    return {
      publishedTraces: Number(r?.publishedTraces ?? 0),
      contributors: Number(r?.contributors ?? 0),
      totalTokens: Number(r?.totalTokens ?? 0),
      toolCalls: Number(r?.toolCalls ?? 0),
    };
  }
  return { siteStats };
}
