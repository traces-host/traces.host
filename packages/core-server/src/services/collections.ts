import {
  BULK_ADD_MAX,
  COLLECTION_NAME_RE,
  type CollectionRef,
  type CollectionRole,
  type CollectionSearchQuery,
  collectionNameFromTitle,
} from "@traces-host/api-contract";
import { and, asc, desc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { ServiceContext } from "../context.js";
import type { Executor } from "../db/client.js";
import { escapeLike, queryRows } from "../db/helpers.js";
import {
  type CollectionMemberStatus,
  type CollectionRow,
  collectionItems,
  collectionLikes,
  collectionMembers,
  collectionRedirects,
  collections,
  exportsTable,
  traces,
  type UserRow,
  users,
} from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { newId } from "../ids.js";
import type { AuthorFields, CollectionDetailView, CollectionStatsView } from "../mappers.js";
import { cardViewFromRow, selectTraceCards } from "../search/service.js";
import { enqueueBlobDeletes, flushBlobDeletes } from "./blob-outbox.js";
import {
  isAdmin,
  loadActiveUser,
  requireAdmin,
  requireViewer,
  type Viewer,
  writeAudit,
} from "./shared.js";

export interface CreateCollectionInput {
  title: string;
  name?: string;
  description?: string | null;
  readme?: string | null;
  tags?: string[];
  visibility?: "public" | "private";
}
export type UpdateCollectionInput = Partial<CreateCollectionInput>;

export interface CollectionWithOwner {
  collection: CollectionRow;
  owner: AuthorFields;
}

export interface CollectionAccess extends CollectionWithOwner {
  role: CollectionRole | null;
}

export interface CollectionListItem extends CollectionAccess {
  publishedCount: number | null;
}

/** A collection member (or, for the owner, a pending invitee). */
export interface MemberView {
  user: UserRow;
  role: CollectionRole;
  status: CollectionMemberStatus;
  addedAt: Date;
}

/** A pending invitation to contribute, as the invitee sees it. */
export interface InvitationView extends CollectionWithOwner {
  /** Who sent it (the owner), or null if that account is gone. */
  invitedBy: UserRow | null;
  invitedAt: Date;
}

export type BulkSkipReason = "already_added" | "not_found" | "full";

export interface BulkAddResult {
  added: string[];
  skipped: { traceId: string; reason: BulkSkipReason }[];
}

/** Trending: recent likes (7 days), decayed by time since the last update. */
export const COLLECTION_TRENDING = { windowDays: 7, ageOffsetHours: 2, gravity: 0.8 } as const;

/** Whether a viewer may see a collection (`isMember`: the viewer contributes to it). */
export function canViewCollection(
  c: Pick<CollectionRow, "visibility" | "ownerId"> & { hiddenAt?: Date | null },
  viewer: Viewer,
  isMember = false,
): boolean {
  if (isAdmin(viewer) || (viewer && viewer.userId === c.ownerId)) return true;
  if (c.hiddenAt) return false;
  return c.visibility === "public" || isMember;
}

/** Traces that may be put in a collection by `userId`: any published trace, or their own drafts. */
function addableBy(userId: string): SQL {
  return or(
    eq(traces.status, "published"),
    and(eq(traces.userId, userId), inArray(traces.status, ["draft", "processing"])),
  )!;
}

/** Items a viewer can see inside a collection: published ones plus their own drafts. */
/** Items a viewer sees in a collection (needs `users` joined as the trace author). */
function visibleItemCondition(viewerId: string | null): SQL {
  // Banned authors' traces are hidden (the viewer's own drafts are never a banned author's).
  const published = and(eq(traces.status, "published"), isNull(users.bannedAt))!;
  return viewerId
    ? or(
        published,
        and(eq(traces.userId, viewerId), inArray(traces.status, ["draft", "processing"])),
      )!
    : published;
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === "23505" || e?.cause?.code === "23505";
}

const normalizeTags = (tags: string[] | undefined) =>
  tags === undefined ? undefined : [...new Set(tags.map((t) => t.trim().toLowerCase()))];

/**
 * Adds traces to a collection inside an open transaction (locks the collection row). Already
 * present traces are skipped; stops adding once the collection is full. Callers check permissions
 * and trace eligibility.
 */
export async function insertCollectionItems(
  tx: Executor,
  collectionId: string,
  traceIds: string[],
  opts: { addedBy: string; note?: string | null; now: Date; maxItems: number },
): Promise<BulkAddResult> {
  const [c] = await tx
    .select({ itemCount: collections.itemCount })
    .from(collections)
    .where(eq(collections.id, collectionId))
    .for("update");
  if (!c) throw notFound("Collection");
  const unique = [...new Set(traceIds)];
  const existing = new Set(
    unique.length
      ? (
          await tx
            .select({ traceId: collectionItems.traceId })
            .from(collectionItems)
            .where(
              and(
                eq(collectionItems.collectionId, collectionId),
                inArray(collectionItems.traceId, unique),
              ),
            )
        ).map((r) => r.traceId)
      : [],
  );
  const result: BulkAddResult = { added: [], skipped: [] };
  const fresh: string[] = [];
  let room = opts.maxItems - c.itemCount;
  for (const id of unique) {
    if (existing.has(id)) result.skipped.push({ traceId: id, reason: "already_added" });
    else if (room <= 0) result.skipped.push({ traceId: id, reason: "full" });
    else {
      fresh.push(id);
      room--;
    }
  }
  if (fresh.length) {
    const [{ next } = { next: 0 }] = await tx
      .select({ next: sql<number>`coalesce(max(${collectionItems.position}) + 1, 0)::int` })
      .from(collectionItems)
      .where(eq(collectionItems.collectionId, collectionId));
    await tx.insert(collectionItems).values(
      fresh.map((traceId, i) => ({
        collectionId,
        traceId,
        position: next + i,
        note: opts.note ?? null,
        addedBy: opts.addedBy,
        addedAt: opts.now,
      })),
    );
    await tx
      .update(collections)
      .set({ itemCount: sql`${collections.itemCount} + ${fresh.length}`, updatedAt: opts.now })
      .where(eq(collections.id, collectionId));
    result.added = fresh;
  }
  return result;
}

/**
 * Members who accepted their invitation (docs/plans/BETA_READINESS_PLAN.md W4). An invited user
 * isn't a contributor anywhere: not in roles, contributor lists, profiles or private access.
 */
const activeMember = eq(collectionMembers.status, "active");

/** The role `userId` has in a collection (owner, contributor) or null. Invitations don't count. */
export async function collectionRoleOf(
  exec: Executor,
  c: Pick<CollectionRow, "id" | "ownerId">,
  userId: string | null | undefined,
): Promise<CollectionRole | null> {
  if (!userId) return null;
  if (c.ownerId === userId) return "owner";
  const [m] = await exec
    .select({ role: collectionMembers.role })
    .from(collectionMembers)
    .where(
      and(
        eq(collectionMembers.collectionId, c.id),
        eq(collectionMembers.userId, userId),
        activeMember,
      ),
    );
  return m ? m.role : null;
}

export type CollectionService = ReturnType<typeof createCollectionService>;

export function createCollectionService(ctx: ServiceContext) {
  const { db, clock, config } = ctx;
  const maxItems = () => config.limits.collectionMaxItems;

  async function loadWithOwner(id: string): Promise<CollectionWithOwner | null> {
    const [row] = await db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(eq(collections.id, id));
    return row ?? null;
  }

  async function accessFor(row: CollectionWithOwner, viewer: Viewer): Promise<CollectionAccess> {
    const role = await collectionRoleOf(db, row.collection, viewer?.userId);
    if (!canViewCollection(row.collection, viewer, role === "contributor"))
      throw notFound("Collection");
    // A banned owner's collections disappear for everyone but admins.
    if ((row.owner as Partial<UserRow>).bannedAt && !isAdmin(viewer)) throw notFound("Collection");
    return { ...row, role };
  }

  /** Loads a collection the viewer may see, with the viewer's role. */
  async function loadAccess(id: string, viewer: Viewer): Promise<CollectionAccess> {
    const row = await loadWithOwner(id);
    if (!row) throw notFound("Collection");
    return accessFor(row, viewer);
  }

  /** Back-compat alias used by exports and routes. */
  async function loadVisible(id: string, viewer: Viewer): Promise<CollectionAccess> {
    return loadAccess(id, viewer);
  }

  async function loadOwned(id: string, viewer: Viewer): Promise<CollectionAccess> {
    requireViewer(viewer);
    const access = await loadAccess(id, viewer);
    if (access.role !== "owner") throw forbidden("Only the owner can modify this collection");
    return access;
  }

  /** Owner or contributor (may add items). */
  async function loadWritable(id: string, viewer: Viewer): Promise<CollectionAccess> {
    requireViewer(viewer);
    const access = await loadAccess(id, viewer);
    if (!access.role) throw forbidden("Only the owner and contributors can add to this collection");
    return access;
  }

  /**
   * Resolves `/c/<owner>/<name>` (case-insensitive owner, following rename redirects).
   * `redirected` is true when the name is an old one.
   */
  async function getByName(
    ownerUsername: string,
    name: string,
    viewer: Viewer,
  ): Promise<CollectionAccess & { redirected: boolean }> {
    const n = name.toLowerCase();
    const [owner] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.username}) = lower(${ownerUsername})`);
    if (!owner) throw notFound("Collection");
    const [direct] = await db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(and(eq(collections.ownerId, owner.id), eq(collections.name, n)));
    if (direct) return { ...(await accessFor(direct, viewer)), redirected: false };
    const [redirect] = await db
      .select({ collectionId: collectionRedirects.collectionId })
      .from(collectionRedirects)
      .where(and(eq(collectionRedirects.ownerId, owner.id), eq(collectionRedirects.oldName, n)));
    if (!redirect) throw notFound("Collection");
    return { ...(await loadAccess(redirect.collectionId, viewer)), redirected: true };
  }

  async function resolveRef(ref: CollectionRef, viewer: Viewer): Promise<CollectionAccess> {
    return "id" in ref ? loadAccess(ref.id, viewer) : getByName(ref.owner, ref.name, viewer);
  }

  /** Name for a new collection: the requested one (must be free) or a free one from the title. */
  async function pickName(
    tx: Executor,
    ownerId: string,
    title: string,
    requested?: string,
  ): Promise<string> {
    const taken = async (n: string) =>
      (
        await tx
          .select({ id: collections.id })
          .from(collections)
          .where(and(eq(collections.ownerId, ownerId), eq(collections.name, n)))
      ).length > 0;
    if (requested !== undefined) {
      const n = requested.toLowerCase();
      if (!COLLECTION_NAME_RE.test(n)) throw badRequest("Invalid collection name");
      if (await taken(n)) throw conflict(`You already have a collection named "${n}"`);
      return n;
    }
    const base = (collectionNameFromTitle(title) || "collection").slice(0, 58);
    if (!(await taken(base))) return base;
    for (let i = 2; i < 100; i++) {
      const n = `${base.replace(/[-.]+$/, "")}-${i}`;
      if (!(await taken(n))) return n;
    }
    return `${base.slice(0, 50)}-${newId("collection").slice(2, 10).toLowerCase()}`;
  }

  async function create(viewer: Viewer, input: CreateCollectionInput): Promise<CollectionAccess> {
    const v = requireViewer(viewer);
    const owner = await loadActiveUser(db, v.userId);
    const title = input.title.trim();
    if (!title) throw badRequest("Title is required");
    const now = clock.now();
    try {
      const row = await db.transaction(async (tx) => {
        const name = await pickName(tx, v.userId, title, input.name);
        // A new collection takes over an old (redirecting) name.
        await tx
          .delete(collectionRedirects)
          .where(
            and(eq(collectionRedirects.ownerId, v.userId), eq(collectionRedirects.oldName, name)),
          );
        const [r] = await tx
          .insert(collections)
          .values({
            id: newId("collection"),
            ownerId: v.userId,
            name,
            title,
            description: input.description?.trim() || null,
            readme: input.readme?.trim() ? input.readme : null,
            tags: normalizeTags(input.tags) ?? [],
            visibility: input.visibility ?? "public",
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        return r!;
      });
      return { collection: row, owner, role: "owner" };
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("That collection name is already taken");
      throw err;
    }
  }

  async function itemRows(
    id: string,
    viewerId: string | null,
    opts: { itemLimit?: number; itemOffset?: number },
  ) {
    const rows = await selectTraceCards(db, viewerId)
      .innerJoin(collectionItems, eq(collectionItems.traceId, traces.id))
      .where(and(eq(collectionItems.collectionId, id), visibleItemCondition(viewerId)))
      .orderBy(asc(collectionItems.position), asc(collectionItems.addedAt))
      .limit(Math.min(opts.itemLimit ?? 1000, maxItems()))
      .offset(opts.itemOffset ?? 0);
    const meta = rows.length
      ? await db
          .select({
            traceId: collectionItems.traceId,
            note: collectionItems.note,
            position: collectionItems.position,
            addedAt: collectionItems.addedAt,
            addedBy: collectionItems.addedBy,
          })
          .from(collectionItems)
          .where(
            and(
              eq(collectionItems.collectionId, id),
              inArray(
                collectionItems.traceId,
                rows.map((r) => r.id),
              ),
            ),
          )
      : [];
    const byId = new Map(meta.map((m) => [m.traceId, m]));
    return rows.map((r) => {
      const m = byId.get(r.id)!;
      return {
        trace: cardViewFromRow(r),
        note: m.note,
        position: m.position,
        addedAt: m.addedAt,
        addedBy: m.addedBy,
      };
    });
  }

  /** Aggregates over the collection's published traces. */
  async function stats(id: string): Promise<CollectionStatsView> {
    const published = and(
      eq(collectionItems.collectionId, id),
      eq(traces.status, "published"),
      isNull(users.bannedAt),
    );
    const base = () =>
      db
        .select({
          n: sql<number>`count(*)::int`,
          tokens: sql<number>`coalesce(sum(${traces.totalTokens}), 0)::float8`,
          last: sql<Date | null>`max(${traces.publishedAt})`,
        })
        .from(collectionItems)
        .innerJoin(traces, eq(traces.id, collectionItems.traceId))
        .innerJoin(users, eq(users.id, traces.userId))
        .where(published);
    const [totals] = await base();
    const agents = await db
      .select({ name: traces.agent, count: sql<number>`count(*)::int` })
      .from(collectionItems)
      .innerJoin(traces, eq(traces.id, collectionItems.traceId))
      .innerJoin(users, eq(users.id, traces.userId))
      .where(published)
      .groupBy(traces.agent)
      .orderBy(desc(sql`count(*)`), asc(traces.agent));
    const unnestCounts = async (column: SQL) => {
      const r = await queryRows<{ name: string; count: number }>(
        db,
        sql`
        select v as name, count(*)::int as count
        from collection_items ci
        join traces t on t.id = ci.trace_id
        join users u on u.id = t.user_id
        cross join lateral unnest(${column}) as v
        where ci.collection_id = ${id} and t.status = 'published' and u.banned_at is null
        group by v order by count(*) desc, v asc limit 12`,
      );
      return r.map((x) => ({
        name: String(x.name),
        count: Number(x.count),
      }));
    };
    const last = totals?.last ?? null;
    return {
      publishedCount: totals?.n ?? 0,
      totalTokens: Number(totals?.tokens ?? 0),
      agents: agents.map((a) => ({ name: a.name, count: a.count })),
      models: await unnestCounts(sql.raw("t.models")),
      languages: await unnestCounts(sql.raw("t.languages")),
      lastPublishedAt: last ? new Date(last) : null,
    };
  }

  async function contributorsOf(id: string): Promise<UserRow[]> {
    const rows = await db
      .select({ user: users })
      .from(collectionMembers)
      .innerJoin(users, eq(users.id, collectionMembers.userId))
      .where(and(eq(collectionMembers.collectionId, id), activeMember))
      .orderBy(asc(collectionMembers.createdAt));
    return rows.map((r) => r.user).filter((u) => !u.bannedAt);
  }

  async function likedBy(id: string, userId: string | null | undefined): Promise<boolean> {
    if (!userId) return false;
    const [l] = await db
      .select({ id: collectionLikes.collectionId })
      .from(collectionLikes)
      .where(and(eq(collectionLikes.collectionId, id), eq(collectionLikes.userId, userId)));
    return Boolean(l);
  }

  async function detailFor(
    access: CollectionAccess,
    viewer: Viewer,
    opts: { itemLimit?: number; itemOffset?: number; withStats?: boolean },
  ): Promise<CollectionDetailView> {
    const { collection, owner, role } = access;
    const viewerId = viewer?.userId ?? null;
    const [items, contributors, liked, st] = await Promise.all([
      itemRows(collection.id, viewerId, opts),
      contributorsOf(collection.id),
      likedBy(collection.id, viewerId),
      opts.withStats === false ? Promise.resolve(null) : stats(collection.id),
    ]);
    return {
      collection,
      owner,
      role,
      isOwner: role === "owner",
      likedByMe: liked,
      contributors,
      stats: st,
      items,
    };
  }

  /** Collection with items visible to the viewer (others' unpublished traces are hidden). */
  async function get(
    id: string,
    viewer: Viewer,
    opts: { itemLimit?: number; itemOffset?: number; withStats?: boolean } = {},
  ): Promise<CollectionDetailView> {
    return detailFor(await loadAccess(id, viewer), viewer, opts);
  }

  async function getDetailByName(
    ownerUsername: string,
    name: string,
    viewer: Viewer,
    opts: { itemLimit?: number; itemOffset?: number; withStats?: boolean } = {},
  ): Promise<{ detail: CollectionDetailView; redirected: boolean }> {
    const access = await getByName(ownerUsername, name, viewer);
    return { detail: await detailFor(access, viewer, opts), redirected: access.redirected };
  }

  /** A user's collections; private ones only for the owner (and admins / contributors). */
  async function listByOwner(ownerId: string, viewer: Viewer): Promise<CollectionListItem[]> {
    const self = viewer?.userId === ownerId || isAdmin(viewer);
    const conds: SQL[] = [eq(collections.ownerId, ownerId)];
    if (!self) {
      conds.push(isNull(collections.hiddenAt));
      const memberOf = viewer
        ? sql`exists (select 1 from ${collectionMembers} m where m.collection_id = ${collections.id} and m.user_id = ${viewer.userId} and m.status = 'active')`
        : sql`false`;
      conds.push(or(eq(collections.visibility, "public"), memberOf)!);
    }
    const rows = await db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(and(...conds))
      .orderBy(desc(collections.updatedAt));
    return rows.map((r) => ({
      ...r,
      role: viewer?.userId === ownerId ? ("owner" as const) : null,
      publishedCount: null,
    }));
  }

  /** Public collections a user contributes to (all of them for the user themself). */
  async function listContributing(userId: string, viewer: Viewer): Promise<CollectionListItem[]> {
    const self = viewer?.userId === userId || isAdmin(viewer);
    const conds: SQL[] = [eq(collectionMembers.userId, userId), activeMember];
    if (!self) conds.push(eq(collections.visibility, "public"), isNull(collections.hiddenAt));
    const rows = await db
      .select({ collection: collections, owner: users })
      .from(collectionMembers)
      .innerJoin(collections, eq(collections.id, collectionMembers.collectionId))
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(and(...conds, isNull(users.bannedAt)))
      .orderBy(desc(collections.updatedAt));
    return rows.map((r) => ({
      ...r,
      role: viewer?.userId === userId ? ("contributor" as const) : null,
      publishedCount: null,
    }));
  }

  /** Collections the viewer can add traces to: owned first, then contributing. */
  async function listWritable(viewer: Viewer): Promise<CollectionListItem[]> {
    const v = requireViewer(viewer);
    const own = await listByOwner(v.userId, v);
    const contributing = await listContributing(v.userId, v);
    return [...own, ...contributing.filter((c) => !c.collection.hiddenAt)];
  }

  async function update(
    id: string,
    viewer: Viewer,
    input: UpdateCollectionInput,
  ): Promise<CollectionAccess> {
    const access = await loadOwned(id, viewer);
    const now = clock.now();
    const patch: Partial<typeof collections.$inferInsert> = { updatedAt: now };
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw badRequest("Title is required");
      patch.title = title;
    }
    if (input.description !== undefined) patch.description = input.description?.trim() || null;
    if (input.readme !== undefined) patch.readme = input.readme?.trim() ? input.readme : null;
    if (input.tags !== undefined) patch.tags = normalizeTags(input.tags);
    if (input.visibility !== undefined) patch.visibility = input.visibility;
    const oldName = access.collection.name;
    const newName = input.name?.toLowerCase();
    if (newName !== undefined && !COLLECTION_NAME_RE.test(newName))
      throw badRequest("Invalid collection name");
    try {
      const row = await db.transaction(async (tx) => {
        if (newName !== undefined && newName !== oldName) {
          const [clash] = await tx
            .select({ id: collections.id })
            .from(collections)
            .where(
              and(
                eq(collections.ownerId, access.collection.ownerId),
                eq(collections.name, newName),
              ),
            );
          if (clash) throw conflict(`You already have a collection named "${newName}"`);
          patch.name = newName;
          // The new name stops redirecting elsewhere; the old one now redirects here.
          await tx
            .delete(collectionRedirects)
            .where(
              and(
                eq(collectionRedirects.ownerId, access.collection.ownerId),
                eq(collectionRedirects.oldName, newName),
              ),
            );
          await tx
            .insert(collectionRedirects)
            .values({
              ownerId: access.collection.ownerId,
              oldName,
              collectionId: id,
              createdAt: now,
            })
            .onConflictDoUpdate({
              target: [collectionRedirects.ownerId, collectionRedirects.oldName],
              set: { collectionId: id, createdAt: now },
            });
        }
        const [r] = await tx
          .update(collections)
          .set(patch)
          .where(eq(collections.id, id))
          .returning();
        return r!;
      });
      return { ...access, collection: row };
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("That collection name is already taken");
      throw err;
    }
  }

  /** Deletes the collection and its exports (their manifests and zips copy its text). */
  async function remove(id: string, viewer: Viewer): Promise<void> {
    await loadOwned(id, viewer);
    const queued = await db.transaction(async (tx) => {
      const gone = await tx
        .delete(exportsTable)
        .where(eq(exportsTable.collectionId, id))
        .returning({ blobKey: exportsTable.blobKey });
      await tx.delete(collections).where(eq(collections.id, id));
      return enqueueBlobDeletes(
        tx,
        gone.map((e) => e.blobKey),
        { reason: "export_deleted", now: clock.now() },
      );
    });
    await flushBlobDeletes(ctx, queued);
  }

  /** Ids among `traceIds` that `userId` may add (published, or their own drafts). */
  async function addableIds(traceIds: string[], userId: string): Promise<Set<string>> {
    if (!traceIds.length) return new Set();
    const rows = await db
      .select({ id: traces.id })
      .from(traces)
      .where(and(inArray(traces.id, traceIds), addableBy(userId)));
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Adds any published trace, or one of the adder's own drafts (owner or contributor). Re-adding
   * updates the note (owner, or the contributor who added the item).
   */
  async function addItem(
    id: string,
    viewer: Viewer,
    traceId: string,
    note: string | null = null,
  ): Promise<void> {
    const access = await loadWritable(id, viewer);
    const v = viewer!;
    if (!(await addableIds([traceId], v.userId)).has(traceId)) throw notFound("Trace");
    const now = clock.now();
    await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ addedBy: collectionItems.addedBy })
        .from(collectionItems)
        .where(and(eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)));
      if (existing) {
        if (access.role !== "owner" && existing.addedBy !== v.userId)
          throw forbidden("Only the owner or whoever added this trace can change its note");
        await tx
          .update(collectionItems)
          .set({ note })
          .where(and(eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)));
        await tx.update(collections).set({ updatedAt: now }).where(eq(collections.id, id));
        return;
      }
      const r = await insertCollectionItems(tx, id, [traceId], {
        addedBy: v.userId,
        note,
        now,
        maxItems: maxItems(),
      });
      if (r.skipped.some((s) => s.reason === "full"))
        throw conflict(`A collection can hold at most ${maxItems()} traces`);
    });
  }

  /** Adds many traces at once; ineligible, duplicate or overflowing ones are reported, not fatal. */
  async function addItems(id: string, viewer: Viewer, traceIds: string[]): Promise<BulkAddResult> {
    await loadWritable(id, viewer);
    const v = viewer!;
    const unique = [...new Set(traceIds)];
    if (unique.length > BULK_ADD_MAX)
      throw badRequest(`Add at most ${BULK_ADD_MAX} traces at once`);
    const ok = await addableIds(unique, v.userId);
    const notFoundIds = unique.filter((t) => !ok.has(t));
    const now = clock.now();
    const r = await db.transaction((tx) =>
      insertCollectionItems(
        tx,
        id,
        unique.filter((t) => ok.has(t)),
        { addedBy: v.userId, now, maxItems: maxItems() },
      ),
    );
    return {
      added: r.added,
      skipped: [
        ...notFoundIds.map((traceId) => ({ traceId, reason: "not_found" as const })),
        ...r.skipped,
      ],
    };
  }

  /** Owner removes any item; contributors only the ones they added. */
  async function removeItem(id: string, viewer: Viewer, traceId: string): Promise<void> {
    const access = await loadWritable(id, viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const conds = [eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)];
      if (access.role !== "owner") {
        const [it] = await tx
          .select({ addedBy: collectionItems.addedBy })
          .from(collectionItems)
          .where(and(...conds));
        if (!it) return;
        if (it.addedBy !== viewer!.userId)
          throw forbidden("Contributors can only remove traces they added");
      }
      const del = await tx
        .delete(collectionItems)
        .where(and(...conds))
        .returning({ traceId: collectionItems.traceId });
      if (del.length > 0) {
        await tx
          .update(collections)
          .set({ itemCount: sql`greatest(${collections.itemCount} - 1, 0)`, updatedAt: now })
          .where(eq(collections.id, id));
      }
    });
  }

  /**
   * Reorders items: listed ids come first in the given order, the rest keep their relative order
   * after them. Unknown ids are ignored.
   */
  async function reorder(id: string, viewer: Viewer, traceIds: string[]): Promise<void> {
    await loadOwned(id, viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const items = await tx
        .select({ traceId: collectionItems.traceId })
        .from(collectionItems)
        .where(eq(collectionItems.collectionId, id))
        .orderBy(asc(collectionItems.position), asc(collectionItems.addedAt));
      const present = new Set(items.map((i) => i.traceId));
      const listed = [...new Set(traceIds)].filter((t) => present.has(t));
      const listedSet = new Set(listed);
      const order = [...listed, ...items.map((i) => i.traceId).filter((t) => !listedSet.has(t))];
      if (order.length === 0) return;
      for (let i = 0; i < order.length; i += 500) {
        const values = sql.join(
          order.slice(i, i + 500).map((traceId, j) => sql`(${traceId}, ${i + j}::int)`),
          sql`, `,
        );
        await tx.execute(sql`
          update collection_items as ci set position = v.pos
          from (values ${values}) as v(trace_id, pos)
          where ci.collection_id = ${id} and ci.trace_id = v.trace_id`);
      }
      await tx.update(collections).set({ updatedAt: now }).where(eq(collections.id, id));
    });
  }

  // ------------------------------------------------------------ likes

  async function setLike(
    id: string,
    viewer: Viewer,
    liked: boolean,
  ): Promise<{ likeCount: number; likedByMe: boolean }> {
    const v = requireViewer(viewer);
    await loadActiveUser(db, v.userId);
    const access = await loadAccess(id, viewer);
    if (access.collection.ownerId === v.userId)
      throw forbidden("You can't like your own collection");
    const now = clock.now();
    return db.transaction(async (tx) => {
      let delta = 0;
      if (liked) {
        const ins = await tx
          .insert(collectionLikes)
          .values({ collectionId: id, userId: v.userId, createdAt: now })
          .onConflictDoNothing()
          .returning({ id: collectionLikes.collectionId });
        delta = ins.length;
      } else {
        const del = await tx
          .delete(collectionLikes)
          .where(and(eq(collectionLikes.collectionId, id), eq(collectionLikes.userId, v.userId)))
          .returning({ id: collectionLikes.collectionId });
        delta = -del.length;
      }
      const [row] = await tx
        .update(collections)
        .set({ likeCount: sql`greatest(${collections.likeCount} + ${delta}, 0)` })
        .where(eq(collections.id, id))
        .returning({ likeCount: collections.likeCount });
      return { likeCount: row?.likeCount ?? 0, likedByMe: liked };
    });
  }

  // ------------------------------------------------------------ members

  /**
   * Contributors who accepted. The owner (and admins) also see pending invitations, with
   * `status: "invited"`, so they can cancel them.
   */
  async function listMembers(id: string, viewer: Viewer): Promise<MemberView[]> {
    const access = await loadAccess(id, viewer);
    const manager = access.role === "owner" || isAdmin(viewer);
    return db
      .select({
        user: users,
        role: collectionMembers.role,
        status: collectionMembers.status,
        addedAt: collectionMembers.createdAt,
      })
      .from(collectionMembers)
      .innerJoin(users, eq(users.id, collectionMembers.userId))
      .where(and(eq(collectionMembers.collectionId, id), manager ? undefined : activeMember))
      .orderBy(asc(collectionMembers.createdAt));
  }

  /**
   * Owner invites a contributor by username. The user becomes a contributor only once they
   * accept (docs/plans/BETA_READINESS_PLAN.md W4). Inviting a current member or a pending invitee
   * again changes nothing.
   */
  async function addMember(id: string, viewer: Viewer, username: string): Promise<MemberView> {
    const access = await loadOwned(id, viewer);
    const [u] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.username}) = lower(${username.trim().replace(/^@/, "")})`);
    if (!u || u.bannedAt) throw notFound("User");
    if (u.id === access.collection.ownerId) throw badRequest("The owner is already a member");
    const now = clock.now();
    await db
      .insert(collectionMembers)
      .values({
        collectionId: id,
        userId: u.id,
        role: "contributor",
        status: "invited",
        addedBy: viewer!.userId,
        createdAt: now,
      })
      .onConflictDoNothing();
    const [m] = await db
      .select({
        role: collectionMembers.role,
        status: collectionMembers.status,
        addedAt: collectionMembers.createdAt,
      })
      .from(collectionMembers)
      .where(and(eq(collectionMembers.collectionId, id), eq(collectionMembers.userId, u.id)));
    return { user: u, ...m! };
  }

  /**
   * Owner removes a contributor or cancels an invitation; a user leaves a collection or declines
   * an invitation (they may not be able to see a private collection yet). Their items stay.
   */
  async function removeMember(id: string, viewer: Viewer, userId: string): Promise<void> {
    const v = requireViewer(viewer);
    if (v.userId !== userId) {
      const access = await loadAccess(id, viewer);
      if (access.role !== "owner") throw forbidden("Only the owner can remove contributors");
    }
    await db
      .delete(collectionMembers)
      .where(and(eq(collectionMembers.collectionId, id), eq(collectionMembers.userId, userId)));
  }

  /** The viewer's pending invitations, newest first (collections of banned owners left out). */
  async function listInvitations(viewer: Viewer): Promise<InvitationView[]> {
    const v = requireViewer(viewer);
    const inviter = alias(users, "inviter");
    const rows = await db
      .select({
        collection: collections,
        owner: users,
        invitedBy: inviter,
        invitedAt: collectionMembers.createdAt,
      })
      .from(collectionMembers)
      .innerJoin(collections, eq(collections.id, collectionMembers.collectionId))
      .innerJoin(users, eq(users.id, collections.ownerId))
      .leftJoin(inviter, eq(inviter.id, collectionMembers.addedBy))
      .where(
        and(
          eq(collectionMembers.userId, v.userId),
          eq(collectionMembers.status, "invited"),
          isNull(users.bannedAt),
        ),
      )
      .orderBy(desc(collectionMembers.createdAt));
    return rows;
  }

  /**
   * Accepts an invitation: the viewer becomes a contributor. Accepting again is a no-op; without
   * an invitation (never sent, cancelled or declined) it is 404.
   */
  async function acceptInvitation(id: string, viewer: Viewer): Promise<CollectionAccess> {
    const v = requireViewer(viewer);
    await loadActiveUser(db, v.userId);
    const row = await loadWithOwner(id);
    if (!row || (row.owner as Partial<UserRow>).bannedAt) throw notFound("Invitation");
    const [m] = await db
      .select({ status: collectionMembers.status })
      .from(collectionMembers)
      .where(and(eq(collectionMembers.collectionId, id), eq(collectionMembers.userId, v.userId)));
    if (!m) throw notFound("Invitation");
    if (m.status === "invited") {
      await db
        .update(collectionMembers)
        .set({ status: "active", acceptedAt: clock.now() })
        .where(
          and(
            eq(collectionMembers.collectionId, id),
            eq(collectionMembers.userId, v.userId),
            eq(collectionMembers.status, "invited"),
          ),
        );
    }
    return accessFor(row, viewer);
  }

  /** Declines a pending invitation. A no-op when there is none; it never removes a membership. */
  async function declineInvitation(id: string, viewer: Viewer): Promise<void> {
    const v = requireViewer(viewer);
    await db
      .delete(collectionMembers)
      .where(
        and(
          eq(collectionMembers.collectionId, id),
          eq(collectionMembers.userId, v.userId),
          eq(collectionMembers.status, "invited"),
        ),
      );
  }

  // ------------------------------------------------------------ explore

  /** Public, visible, non-empty collections, searchable by title/name/description/tags. */
  async function search(
    query: Pick<CollectionSearchQuery, "q" | "tag" | "owner" | "sort" | "cursor" | "limit">,
  ): Promise<{ items: CollectionListItem[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(query.limit ?? 24, 1), 60);
    let offset = 0;
    if (query.cursor) {
      const n = Number.parseInt(Buffer.from(query.cursor, "base64url").toString("utf8"), 10);
      if (!Number.isFinite(n) || n < 0 || n > 100_000) throw badRequest("Invalid cursor");
      offset = n;
    }
    const published = sql<number>`(
      select count(*)::int from ${collectionItems} ci
      join ${traces} t on t.id = ci.trace_id
      join ${users} tu on tu.id = t.user_id
      where ci.collection_id = ${collections.id} and t.status = 'published' and tu.banned_at is null
    )`;
    const conds: SQL[] = [
      eq(collections.visibility, "public"),
      isNull(collections.hiddenAt),
      isNull(users.bannedAt),
      sql`${published} > 0`,
    ];
    const q = query.q?.trim();
    if (q) {
      const like = `%${escapeLike(q)}%`;
      conds.push(
        or(
          sql`${collections.title} ilike ${like}`,
          sql`${collections.name} ilike ${like}`,
          sql`${collections.description} ilike ${like}`,
          sql`${q.toLowerCase()} = any(${collections.tags})`,
          sql`${users.username} ilike ${like}`,
        )!,
      );
    }
    if (query.tag) conds.push(sql`${query.tag.toLowerCase()} = any(${collections.tags})`);
    if (query.owner) conds.push(sql`lower(${users.username}) = lower(${query.owner})`);
    const T = COLLECTION_TRENDING;
    const now = clock.now();
    const since = new Date(now.getTime() - T.windowDays * 86_400_000);
    const trending = sql`(1 + (
        select count(*) from ${collectionLikes} l
        where l.collection_id = ${collections.id}
          and l.created_at > ${since.toISOString()}::timestamptz
      ) * 2 + ${collections.likeCount} * 0.1)
      / power(greatest(0, extract(epoch from (${now.toISOString()}::timestamptz - ${collections.updatedAt})) / 3600) + ${T.ageOffsetHours}::float8, ${T.gravity}::float8)`;
    const order: SQL[] =
      query.sort === "likes"
        ? [desc(collections.likeCount), desc(collections.updatedAt)]
        : query.sort === "traces"
          ? [sql`${published} desc`, desc(collections.updatedAt)]
          : query.sort === "updated"
            ? [desc(collections.updatedAt)]
            : [sql`${trending} desc`, desc(collections.updatedAt)];
    const rows = await db
      .select({ collection: collections, owner: users, publishedCount: published })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(and(...conds))
      .orderBy(...order, asc(collections.id))
      .limit(limit + 1)
      .offset(offset);
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        collection: r.collection,
        owner: r.owner,
        role: null,
        publishedCount: Number(r.publishedCount),
      })),
      nextCursor:
        rows.length > limit ? Buffer.from(String(offset + limit)).toString("base64url") : null,
    };
  }

  /** Records an export request against the collection's download counter. */
  async function recordDownload(id: string): Promise<void> {
    await db
      .update(collections)
      .set({ downloadCount: sql`${collections.downloadCount} + 1` })
      .where(eq(collections.id, id));
  }

  // ------------------------------------------------------------ moderation

  async function setHidden(
    id: string,
    viewer: Viewer,
    hidden: boolean,
    reason?: string | null,
  ): Promise<CollectionRow> {
    const admin = requireAdmin(viewer);
    const now = clock.now();
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(collections)
        .set(
          hidden
            ? { hiddenAt: now, hiddenReason: reason?.trim() || null }
            : { hiddenAt: null, hiddenReason: null },
        )
        .where(eq(collections.id, id))
        .returning();
      if (!row) throw notFound("Collection");
      await writeAudit(
        tx,
        {
          actorId: admin.userId,
          action: hidden ? "collection.hide" : "collection.unhide",
          targetType: "collection",
          targetId: id,
          details: hidden ? { reason: reason ?? null } : {},
        },
        now,
      );
      return row;
    });
  }

  /** Admin listing (newest first), optionally only hidden ones. */
  async function adminList(
    viewer: Viewer,
    opts: { hiddenOnly?: boolean; q?: string; limit?: number } = {},
  ): Promise<CollectionWithOwner[]> {
    requireAdmin(viewer);
    const conds: SQL[] = [];
    if (opts.hiddenOnly) conds.push(sql`${collections.hiddenAt} is not null`);
    if (opts.q?.trim()) {
      const like = `%${escapeLike(opts.q.trim())}%`;
      conds.push(
        or(
          sql`${collections.title} ilike ${like}`,
          sql`${collections.name} ilike ${like}`,
          sql`${users.username} ilike ${like}`,
          eq(collections.id, opts.q.trim()),
        )!,
      );
    }
    return db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(collections.createdAt))
      .limit(Math.min(opts.limit ?? 100, 500));
  }

  return {
    create,
    get,
    getByName,
    getDetailByName,
    resolveRef,
    listByOwner,
    listContributing,
    listWritable,
    update,
    delete: remove,
    addItem,
    addItems,
    removeItem,
    reorder,
    setLike,
    listMembers,
    addMember,
    removeMember,
    listInvitations,
    acceptInvitation,
    declineInvitation,
    search,
    stats,
    recordDownload,
    setHidden,
    adminList,
    loadVisible,
    loadAccess,
    loadWritable,
  };
}
