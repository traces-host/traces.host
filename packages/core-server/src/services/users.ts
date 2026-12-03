import { and, eq, inArray, isNotNull, isNull, ne, not, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { ServiceContext } from "../context.js";
import {
  auditLog,
  bannedGithubAccounts,
  collections,
  exportsTable,
  reputationEvents,
  traces,
  traceVotes,
  type UserRole,
  type UserRow,
  uploads,
  users,
} from "../db/schema.js";
import { conflict, forbidden } from "../errors.js";
import { newId } from "../ids.js";
import { TERMS_VERSION } from "../legal.js";
import { toMe, toPublicUser } from "../mappers.js";
import { JOB_NAMES } from "../queue/jobs.js";
import { canUserVote } from "../ranking/eligibility.js";
import type { RankingService } from "../ranking/service.js";
import { blobKeys } from "../storage/blob-store.js";
import { enqueueBlobDeletes, flushBlobDeletes } from "./blob-outbox.js";
import { invalidateExportsForTraces, writeAudit } from "./shared.js";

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

/**
 * Fallback name for an account without a GitHub username. The underscore keeps it out of reach of
 * GitHub, whose usernames allow only letters, digits and single hyphens
 * (docs/plans/PRODUCTION_READINESS_PLAN.md W11).
 */
const generatedUsername = (id: string) => `user_${id.slice(2).toLowerCase()}`;

/**
 * A row still holding the hyphenated name generated before W11 (`user-<its id>`). A GitHub account
 * can carry that exact name, so it must never move such a row aside.
 */
const holdsLegacyGeneratedName = sql`${users.username} = 'user-' || lower(substr(${users.id}, 3))`;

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
      // The sign-in account is already gone, so a legal hold cannot keep the local account.
      await deleteUser(u.id, { ignoreLegalHold: true });
      return { action: "deleted", userId: u.id };
    }

    const data = event.data;
    const gh = githubAccount(data);
    const now = clock.now();
    const existing = await getByClerkId(data.id);
    // Only GitHub's username is trusted: the Clerk username is user-editable, and taking it would
    // let anyone without a linked GitHub username claim /u/<someone else>
    // (docs/plans/BETA_READINESS_PLAN.md W3).
    const fromGithub = gh?.username && USERNAME_RE.test(gh.username) ? gh.username : null;
    const username = fromGithub ?? existing?.username ?? null;
    const displayName = [data.first_name, data.last_name].filter(Boolean).join(" ").trim() || null;
    const roleMeta = data.public_metadata?.role;
    const role: UserRole | undefined =
      roleMeta === "admin" || roleMeta === "user" ? roleMeta : undefined;

    const user = await db.transaction(async (tx) => {
      const id = existing?.id ?? newId("user");
      let finalUsername = username ?? generatedUsername(id);
      // GitHub usernames are unique at any moment, so another row holding this GitHub name is
      // stale (a renamed account). Only a name GitHub vouches for moves another row aside, and
      // never one of the same GitHub account, nor one still holding its pre-W11 generated name:
      // the GitHub user takes the usual `-<suffix>` instead.
      if (fromGithub) {
        const legacyHolder = await tx.query.users.findFirst({
          columns: { id: true },
          where: and(
            sql`lower(${users.username}) = lower(${finalUsername})`,
            ne(users.id, id),
            holdsLegacyGeneratedName,
          ),
        });
        if (legacyHolder) finalUsername = `${fromGithub}-${id.slice(2, 8)}`;
        await tx
          .update(users)
          .set({
            username: sql`${users.username} || '-' || substr(${users.id}, 3, 6)`,
            updatedAt: now,
          })
          .where(
            and(
              sql`lower(${users.username}) = lower(${finalUsername})`,
              ne(users.id, id),
              not(holdsLegacyGeneratedName),
              gh?.githubId
                ? or(isNull(users.githubId), ne(users.githubId, gh.githubId))
                : undefined,
            ),
          );
      }
      const values = {
        githubId: gh?.githubId ?? existing?.githubId ?? null,
        githubUsername: gh?.username ?? existing?.githubUsername ?? null,
        username: finalUsername,
        displayName,
        avatarUrl: data.image_url ?? gh?.avatarUrl ?? null,
        updatedAt: now,
        ...(role ? { role } : {}),
      };
      const githubChanged = !existing || values.githubId !== existing.githubId;
      // A GitHub account whose banned traces.host account was deleted comes back banned.
      const priorBan =
        githubChanged && values.githubId && !existing?.bannedAt
          ? await tx.query.bannedGithubAccounts.findFirst({
              where: eq(bannedGithubAccounts.githubId, values.githubId),
            })
          : undefined;
      const banValues = priorBan
        ? {
            bannedAt: now,
            banReason: `Previously banned GitHub account${priorBan.banReason ? `: ${priorBan.banReason}` : ""}`,
          }
        : {};
      let row: UserRow;
      if (existing) {
        [row] = (await tx
          .update(users)
          .set({
            ...values,
            ...banValues,
            ...(githubChanged ? { githubCreatedAt: null, githubCheckedAt: null } : {}),
          })
          .where(eq(users.id, id))
          .returning()) as [UserRow];
      } else {
        [row] = (await tx
          .insert(users)
          .values({ id, clerkUserId: data.id, createdAt: now, ...values, ...banValues })
          .returning()) as [UserRow];
      }
      if (priorBan) {
        await writeAudit(
          tx,
          {
            actorId: null,
            action: "user.ban",
            targetType: "user",
            targetId: id,
            // No GitHub id here: the audit log outlives the ban record and the account.
            details: { reason: banValues.banReason, automatic: true },
          },
          now,
        );
      }
      return row;
    });

    if (user.githubId && !user.githubCreatedAt) {
      await ctx.queue.send(JOB_NAMES.githubRefresh, { userId: user.id }, { singletonKey: user.id });
    }
    return { action: "upserted", user, created: !existing };
  }

  /**
   * Deletes a user and everything they own: traces (+ all blobs), collections, uploads, exports.
   * Votes they cast are removed and the affected traces re-scored.
   *
   * Refused while one of their traces is on legal hold (the hold exists to preserve it), unless
   * `ignoreLegalHold` is set: the Clerk account was deleted elsewhere and nothing can sign in.
   */
  async function deleteUser(
    userId: string,
    opts: { ignoreLegalHold?: boolean } = {},
  ): Promise<void> {
    if (!opts.ignoreLegalHold) {
      const [held] = await db
        .select({ id: traces.id })
        .from(traces)
        .where(and(eq(traces.userId, userId), isNotNull(traces.legalHoldAt)))
        .limit(1);
      if (held) {
        throw forbidden(
          "One of your traces is on legal hold, so your account cannot be deleted yet. Contact us to ask about it.",
          { reason: "legal_hold" },
        );
      }
    }
    const now = clock.now();
    const target = await getById(userId);
    const ownTraces = await db
      .select({ id: traces.id })
      .from(traces)
      .where(eq(traces.userId, userId));
    const traceIds = ownTraces.map((t) => t.id);

    const queued = await db.transaction(async (tx) => {
      const blobKeysToDelete: string[] = [];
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
      // Deleting a banned account must not lift the ban: remember the GitHub account.
      if (target?.bannedAt && target.githubId) {
        await tx
          .insert(bannedGithubAccounts)
          .values({
            githubId: target.githubId,
            banReason: target.banReason,
            bannedAt: target.bannedAt,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: bannedGithubAccounts.githubId,
            set: { banReason: target.banReason, bannedAt: target.bannedAt },
          });
      }
      // Records that outlive the account keep no link to it: other users' reputation entries
      // lose the voter, and audit entries about the account lose identifying details.
      await tx
        .update(reputationEvents)
        .set({ voterId: null })
        .where(eq(reputationEvents.voterId, userId));
      await tx
        .update(auditLog)
        .set({ details: sql`${auditLog.details} - 'githubId' - 'voterId'` })
        .where(and(eq(auditLog.targetType, "user"), eq(auditLog.targetId, userId)));
      // Read just before the delete, which cascades to the account's uploads and traces.
      const pendingUploads = await tx
        .select({ blobKey: uploads.blobKey })
        .from(uploads)
        .where(eq(uploads.userId, userId));
      const doomed = await tx
        .select({ id: traces.id })
        .from(traces)
        .where(eq(traces.userId, userId));
      await tx.delete(users).where(eq(users.id, userId));
      // Every revision and converted copy lives under traces/<id>/. The deletions are owed from
      // the moment the account is gone and retried until the bucket confirms them (§C4).
      return enqueueBlobDeletes(
        tx,
        [
          ...blobKeysToDelete,
          ...pendingUploads.map((u) => u.blobKey),
          ...doomed.map((t) => ({ key: blobKeys.tracePrefix(t.id), isPrefix: true })),
        ],
        { reason: "user_deleted", now },
      );
    });
    await flushBlobDeletes(ctx, queued);
  }

  /**
   * Records acceptance of the Terms, Disclaimer and Privacy notice. `version` is what the client
   * showed the user; accepting anything but the current version is refused.
   */
  async function acceptTos(userId: string, version: string = TERMS_VERSION): Promise<UserRow> {
    if (version !== TERMS_VERSION) {
      throw conflict("The Terms have changed. Review the current version and accept again.", {
        reason: "terms_outdated",
        termsVersion: TERMS_VERSION,
      });
    }
    const now = clock.now();
    const [row] = await db
      .update(users)
      .set({ tosAcceptedAt: now, tosVersion: TERMS_VERSION, updatedAt: now })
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
