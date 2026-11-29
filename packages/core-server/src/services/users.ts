import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ServiceContext } from "../context.js";
import {
  collections,
  exportsTable,
  traces,
  traceVotes,
  type UserRole,
  type UserRow,
  uploads,
  users,
} from "../db/schema.js";
import { newId } from "../ids.js";
import { toMe, toPublicUser } from "../mappers.js";
import { JOB_NAMES } from "../queue/jobs.js";
import { canUserVote } from "../ranking/eligibility.js";
import type { RankingService } from "../ranking/service.js";
import { blobKeys } from "../storage/blob-store.js";
import { deleteBlobsQuietly, invalidateExportsForTraces } from "./shared.js";

// ---- Clerk webhook payloads (only the fields we use; everything else passes through) ----

const ClerkExternalAccount = z.looseObject({
  provider: z.string().optional(),
  provider_user_id: z.union([z.string(), z.number()]).nullish(),
  username: z.string().nullish(),
  image_url: z.string().nullish(),
  avatar_url: z.string().nullish(),
});

const ClerkUserData = z.looseObject({
  id: z.string(),
  username: z.string().nullish(),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  image_url: z.string().nullish(),
  external_accounts: z.array(ClerkExternalAccount).nullish(),
  public_metadata: z.record(z.string(), z.unknown()).nullish(),
});

export const ClerkUserEvent = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("user.created"), data: ClerkUserData }),
  z.looseObject({ type: z.literal("user.updated"), data: ClerkUserData }),
  z.looseObject({
    type: z.literal("user.deleted"),
    data: z.looseObject({ id: z.string().nullish(), deleted: z.boolean().optional() }),
  }),
]);
export type ClerkUserEvent = z.infer<typeof ClerkUserEvent>;

export type ClerkSyncResult =
  | { action: "upserted"; user: UserRow; created: boolean }
  | { action: "deleted"; userId: string | null }
  | { action: "ignored"; reason: string };

const GITHUB_PROVIDERS = new Set(["oauth_github", "github"]);
const USERNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function githubAccount(data: z.infer<typeof ClerkUserData>) {
  const acct = (data.external_accounts ?? []).find(
    (a) => a.provider && GITHUB_PROVIDERS.has(a.provider),
  );
  if (!acct) return null;
  return {
    githubId: acct.provider_user_id == null ? null : String(acct.provider_user_id),
    username: acct.username ?? null,
    avatarUrl: acct.avatar_url ?? acct.image_url ?? null,
  };
}

export type UserService = ReturnType<typeof createUserService>;

export function createUserService(ctx: ServiceContext, deps: { ranking: RankingService }) {
  const { db, clock } = ctx;

  async function getById(id: string): Promise<UserRow | null> {
    return (await db.query.users.findFirst({ where: eq(users.id, id) })) ?? null;
  }
  async function getByClerkId(clerkUserId: string): Promise<UserRow | null> {
    return (await db.query.users.findFirst({ where: eq(users.clerkUserId, clerkUserId) })) ?? null;
  }
  async function getByUsername(username: string): Promise<UserRow | null> {
    return (
      (await db.query.users.findFirst({
        where: sql`lower(${users.username}) = lower(${username})`,
      })) ?? null
    );
  }

  /** Syncs a Clerk webhook event (already signature-verified by the route) into `users`. */
  async function upsertFromClerk(input: unknown): Promise<ClerkSyncResult> {
    const parsed = ClerkUserEvent.safeParse(input);
    if (!parsed.success) return { action: "ignored", reason: "unsupported or malformed event" };
    const event = parsed.data;

    if (event.type === "user.deleted") {
      const clerkId = event.data.id;
      if (!clerkId) return { action: "ignored", reason: "missing user id" };
      const u = await getByClerkId(clerkId);
      if (!u) return { action: "deleted", userId: null };
      await deleteUser(u.id);
      return { action: "deleted", userId: u.id };
    }

    const data = event.data;
    const gh = githubAccount(data);
    const now = clock.now();
    const existing = await getByClerkId(data.id);
    const candidate = gh?.username ?? data.username ?? null;
    const username =
      candidate && USERNAME_RE.test(candidate) ? candidate : (existing?.username ?? null);
    const displayName = [data.first_name, data.last_name].filter(Boolean).join(" ").trim() || null;
    const roleMeta = data.public_metadata?.role;
    const role: UserRole | undefined =
      roleMeta === "admin" || roleMeta === "user" ? roleMeta : undefined;

    const user = await db.transaction(async (tx) => {
      const id = existing?.id ?? newId("user");
      const finalUsername = username ?? `user-${id.slice(2).toLowerCase()}`;
      // GitHub usernames are unique at any moment, so another row holding this name is stale (renamed account).
      await tx
        .update(users)
        .set({
          username: sql`${users.username} || '-' || substr(${users.id}, 3, 6)`,
          updatedAt: now,
        })
        .where(and(sql`lower(${users.username}) = lower(${finalUsername})`, ne(users.id, id)));
      const values = {
        githubId: gh?.githubId ?? existing?.githubId ?? null,
        githubUsername: gh?.username ?? existing?.githubUsername ?? null,
        username: finalUsername,
        displayName,
        avatarUrl: data.image_url ?? gh?.avatarUrl ?? null,
        updatedAt: now,
        ...(role ? { role } : {}),
      };
      if (existing) {
        const githubChanged = values.githubId !== existing.githubId;
        const [row] = await tx
          .update(users)
          .set({
            ...values,
            ...(githubChanged ? { githubCreatedAt: null, githubCheckedAt: null } : {}),
          })
          .where(eq(users.id, id))
          .returning();
        return row!;
      }
      const [row] = await tx
        .insert(users)
        .values({ id, clerkUserId: data.id, createdAt: now, ...values })
        .returning();
      return row!;
    });

    if (user.githubId && !user.githubCreatedAt) {
      await ctx.queue.send(JOB_NAMES.githubRefresh, { userId: user.id }, { singletonKey: user.id });
    }
    return { action: "upserted", user, created: !existing };
  }

  /**
   * Deletes a user and everything they own: traces (+ all blobs), collections, uploads, exports.
   * Votes they cast are removed and the affected traces re-scored.
   */
  async function deleteUser(userId: string): Promise<void> {
    const now = clock.now();
    const ownTraces = await db
      .select({ id: traces.id })
      .from(traces)
      .where(eq(traces.userId, userId));
    const traceIds = ownTraces.map((t) => t.id);
    const pendingUploads = await db
      .select({ blobKey: uploads.blobKey })
      .from(uploads)
      .where(eq(uploads.userId, userId));
    const blobKeysToDelete: string[] = pendingUploads.map((u) => u.blobKey);

    await db.transaction(async (tx) => {
      const votes = await tx
        .delete(traceVotes)
        .where(eq(traceVotes.userId, userId))
        .returning({ traceId: traceVotes.traceId });
      const affected = votes.map((v) => v.traceId).filter((id) => !traceIds.includes(id));
      await deps.ranking.recountTraces(tx, affected, "vote");

      blobKeysToDelete.push(...(await invalidateExportsForTraces(tx, traceIds, now)));
      const ownCollections = tx
        .select({ id: collections.id })
        .from(collections)
        .where(eq(collections.ownerId, userId));
      const ownExports = await tx
        .delete(exportsTable)
        .where(
          or(eq(exportsTable.userId, userId), inArray(exportsTable.collectionId, ownCollections)),
        )
        .returning({ blobKey: exportsTable.blobKey });
      for (const e of ownExports) if (e.blobKey) blobKeysToDelete.push(e.blobKey);

      // Collection items pointing at this user's traces disappear via FK cascade; fix counts first.
      if (traceIds.length > 0) {
        await tx.execute(sql`
          update collections c set item_count = c.item_count - x.n, updated_at = ${now.toISOString()}::timestamptz
          from (select collection_id, count(*)::int as n from collection_items
                where trace_id in (select id from traces where user_id = ${userId}) group by collection_id) x
          where c.id = x.collection_id and c.owner_id <> ${userId}`);
      }
      await tx.delete(users).where(eq(users.id, userId));
    });

    // Blobs after commit: every revision and converted copy lives under traces/<id>/.
    for (const id of traceIds) {
      try {
        const listed = await ctx.blobs.list(blobKeys.tracePrefix(id));
        blobKeysToDelete.push(...listed.map((b) => b.key));
      } catch (err) {
        ctx.logger?.error({ err, traceId: id }, "listing trace blobs failed");
      }
    }
    await deleteBlobsQuietly(ctx, blobKeysToDelete);
  }

  async function acceptTos(userId: string): Promise<UserRow> {
    const now = clock.now();
    const [row] = await db
      .update(users)
      .set({ tosAcceptedAt: now, updatedAt: now })
      .where(eq(users.id, userId))
      .returning();
    if (!row) throw new Error(`user ${userId} not found`);
    return row;
  }

  /**
   * Fetches GitHub account creation time (public API, by numeric id so renames don't matter).
   * Throws on transient failures so the job retries.
   */
  async function refreshGithubAge(userId: string): Promise<UserRow | null> {
    const u = await getById(userId);
    if (!u?.githubId) return u;
    const fetchImpl = ctx.fetch ?? fetch;
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "traces.host",
      "x-github-api-version": "2022-11-28",
    };
    if (ctx.config.githubToken) headers.authorization = `Bearer ${ctx.config.githubToken}`;
    const res = await fetchImpl(`https://api.github.com/user/${encodeURIComponent(u.githubId)}`, {
      headers,
    });
    const now = clock.now();
    if (res.status === 404) {
      const [row] = await db
        .update(users)
        .set({ githubCheckedAt: now })
        .where(eq(users.id, userId))
        .returning();
      return row ?? null;
    }
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
    const body = (await res.json()) as { created_at?: unknown; login?: unknown };
    const created = typeof body.created_at === "string" ? new Date(body.created_at) : null;
    if (!created || Number.isNaN(created.getTime()))
      throw new Error("GitHub API response missing created_at");
    const [row] = await db
      .update(users)
      .set({
        githubCreatedAt: created,
        githubCheckedAt: now,
        ...(typeof body.login === "string" && !u.githubUsername
          ? { githubUsername: body.login }
          : {}),
      })
      .where(eq(users.id, userId))
      .returning();
    return row ?? null;
  }

  function canVote(u: UserRow): boolean {
    return canUserVote(u, clock.now()).ok;
  }

  return {
    getById,
    getByClerkId,
    getByUsername,
    upsertFromClerk,
    deleteUser,
    acceptTos,
    refreshGithubAge,
    canVote,
    voteEligibility: (u: UserRow) => canUserVote(u, clock.now()),
    toPublicUser,
    toMe: (u: UserRow) => toMe(u, canVote(u)),
  };
}
