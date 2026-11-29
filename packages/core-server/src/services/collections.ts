import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import { type CollectionRow, collectionItems, collections, traces, users } from "../db/schema.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { newId } from "../ids.js";
import type { AuthorFields, CollectionDetailView } from "../mappers.js";
import { cardViewFromRow, selectTraceCards } from "../search/service.js";
import { isAdmin, loadActiveUser, requireViewer, slugify, type Viewer } from "./shared.js";

export interface CreateCollectionInput {
  title: string;
  description?: string | null;
  visibility?: "public" | "private";
}
export type UpdateCollectionInput = Partial<CreateCollectionInput>;

export interface CollectionWithOwner {
  collection: CollectionRow;
  owner: AuthorFields;
}

export function canViewCollection(
  c: Pick<CollectionRow, "visibility" | "ownerId">,
  viewer: Viewer,
): boolean {
  return c.visibility === "public" || viewer?.userId === c.ownerId || isAdmin(viewer);
}

export type CollectionService = ReturnType<typeof createCollectionService>;

export function createCollectionService(ctx: ServiceContext) {
  const { db, clock, config } = ctx;

  async function loadWithOwner(id: string): Promise<CollectionWithOwner | null> {
    const [row] = await db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(eq(collections.id, id));
    return row ?? null;
  }

  async function loadVisible(id: string, viewer: Viewer): Promise<CollectionWithOwner> {
    const row = await loadWithOwner(id);
    if (!row || !canViewCollection(row.collection, viewer)) throw notFound("Collection");
    return row;
  }

  async function loadOwned(id: string, viewer: Viewer): Promise<CollectionWithOwner> {
    const v = requireViewer(viewer);
    const row = await loadVisible(id, viewer);
    if (row.collection.ownerId !== v.userId)
      throw forbidden("Only the owner can modify this collection");
    return row;
  }

  async function create(
    viewer: Viewer,
    input: CreateCollectionInput,
  ): Promise<CollectionWithOwner> {
    const v = requireViewer(viewer);
    const owner = await loadActiveUser(db, v.userId);
    const title = input.title.trim();
    if (!title) throw badRequest("Title is required");
    const now = clock.now();
    const [row] = await db
      .insert(collections)
      .values({
        id: newId("collection"),
        ownerId: v.userId,
        title,
        slug: slugify(title),
        description: input.description ?? null,
        visibility: input.visibility ?? "public",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { collection: row!, owner };
  }

  /** Collection with items visible to the viewer (others' unpublished traces are hidden). */
  async function get(
    id: string,
    viewer: Viewer,
    opts: { itemLimit?: number; itemOffset?: number } = {},
  ): Promise<CollectionDetailView> {
    const { collection, owner } = await loadVisible(id, viewer);
    const viewerId = viewer?.userId ?? null;
    const visibleItem = viewerId
      ? or(
          eq(traces.status, "published"),
          and(eq(traces.userId, viewerId), inArray(traces.status, ["draft", "processing"])),
        )
      : eq(traces.status, "published");
    const rows = await selectTraceCards(db, viewerId)
      .innerJoin(collectionItems, eq(collectionItems.traceId, traces.id))
      .where(and(eq(collectionItems.collectionId, id), visibleItem))
      .orderBy(asc(collectionItems.position), asc(collectionItems.addedAt))
      .limit(Math.min(opts.itemLimit ?? 1000, config.limits.collectionMaxItems))
      .offset(opts.itemOffset ?? 0);
    const meta = await db
      .select({
        traceId: collectionItems.traceId,
        note: collectionItems.note,
        position: collectionItems.position,
        addedAt: collectionItems.addedAt,
      })
      .from(collectionItems)
      .where(
        and(
          eq(collectionItems.collectionId, id),
          inArray(collectionItems.traceId, rows.length ? rows.map((r) => r.id) : [""]),
        ),
      );
    const byId = new Map(meta.map((m) => [m.traceId, m]));
    return {
      collection,
      owner,
      isOwner: viewerId === collection.ownerId,
      items: rows.map((r) => {
        const m = byId.get(r.id)!;
        return {
          trace: cardViewFromRow(r),
          note: m.note,
          position: m.position,
          addedAt: m.addedAt,
        };
      }),
    };
  }

  /** A user's collections; private ones only for the owner. */
  async function listByOwner(ownerId: string, viewer: Viewer): Promise<CollectionWithOwner[]> {
    const conds = [eq(collections.ownerId, ownerId)];
    if (viewer?.userId !== ownerId && !isAdmin(viewer))
      conds.push(eq(collections.visibility, "public"));
    return db
      .select({ collection: collections, owner: users })
      .from(collections)
      .innerJoin(users, eq(users.id, collections.ownerId))
      .where(and(...conds))
      .orderBy(desc(collections.updatedAt));
  }

  async function update(
    id: string,
    viewer: Viewer,
    input: UpdateCollectionInput,
  ): Promise<CollectionWithOwner> {
    const { owner } = await loadOwned(id, viewer);
    const patch: Partial<typeof collections.$inferInsert> = { updatedAt: clock.now() };
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw badRequest("Title is required");
      patch.title = title;
      patch.slug = slugify(title);
    }
    if (input.description !== undefined) patch.description = input.description;
    if (input.visibility !== undefined) patch.visibility = input.visibility;
    const [row] = await db.update(collections).set(patch).where(eq(collections.id, id)).returning();
    return { collection: row!, owner };
  }

  async function remove(id: string, viewer: Viewer): Promise<void> {
    await loadOwned(id, viewer);
    await db.delete(collections).where(eq(collections.id, id));
  }

  /** Adds any published trace, or one of the owner's own drafts. Re-adding updates the note. */
  async function addItem(
    id: string,
    viewer: Viewer,
    traceId: string,
    note: string | null = null,
  ): Promise<void> {
    const { collection } = await loadOwned(id, viewer);
    const [t] = await db
      .select({ id: traces.id, userId: traces.userId, status: traces.status })
      .from(traces)
      .where(eq(traces.id, traceId));
    const ownDraft =
      t && t.userId === collection.ownerId && (t.status === "draft" || t.status === "processing");
    if (!t || !(t.status === "published" || ownDraft)) throw notFound("Trace");
    const now = clock.now();
    await db.transaction(async (tx) => {
      const [c] = await tx.select().from(collections).where(eq(collections.id, id)).for("update");
      if (!c) throw notFound("Collection");
      const [existing] = await tx
        .select({ traceId: collectionItems.traceId })
        .from(collectionItems)
        .where(and(eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)));
      if (existing) {
        await tx
          .update(collectionItems)
          .set({ note })
          .where(and(eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)));
      } else {
        if (c.itemCount >= config.limits.collectionMaxItems) {
          throw conflict(
            `A collection can hold at most ${config.limits.collectionMaxItems} traces`,
          );
        }
        const [{ next } = { next: 0 }] = await tx
          .select({ next: sql<number>`coalesce(max(${collectionItems.position}) + 1, 0)::int` })
          .from(collectionItems)
          .where(eq(collectionItems.collectionId, id));
        await tx
          .insert(collectionItems)
          .values({ collectionId: id, traceId, position: next, note, addedAt: now });
        await tx
          .update(collections)
          .set({ itemCount: sql`${collections.itemCount} + 1` })
          .where(eq(collections.id, id));
      }
      await tx.update(collections).set({ updatedAt: now }).where(eq(collections.id, id));
    });
  }

  async function removeItem(id: string, viewer: Viewer, traceId: string): Promise<void> {
    await loadOwned(id, viewer);
    const now = clock.now();
    await db.transaction(async (tx) => {
      const del = await tx
        .delete(collectionItems)
        .where(and(eq(collectionItems.collectionId, id), eq(collectionItems.traceId, traceId)))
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

  return {
    create,
    get,
    listByOwner,
    update,
    delete: remove,
    addItem,
    removeItem,
    reorder,
    loadVisible,
  };
}
