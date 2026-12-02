import {
  BulkAddItemsResponse,
  type CollectionRef,
  CollectionSummary,
  parseCollectionRef,
  ROUTES,
} from "@traces-host/api-contract";
import { z } from "zod";
import type { ApiClient } from "../api/client.js";
import { ApiRequestError, TracesError } from "../api/errors.js";

/** A collection the user can upload into (what the TUI picker and `--collection` work with). */
export interface CollectionChoice {
  id: string;
  /** `owner/name` (empty name on servers that predate repo-style collections). */
  ref: string;
  title: string;
  role: "owner" | "contributor" | null;
}

export function toChoice(c: CollectionSummary): CollectionChoice {
  return {
    id: c.id,
    ref: c.name ? `${c.owner.username}/${c.name}` : c.id,
    title: c.title,
    role: c.role,
  };
}

/**
 * Parses `owner/name`, a collection URL or an id. Throws a TracesError explaining the accepted forms.
 */
export function parseCollectionArg(input: string): CollectionRef {
  const ref = parseCollectionRef(input);
  if (!ref)
    throw new TracesError(
      `Not a collection: "${input}". Use owner/name, a collection URL (https://traces.host/c/owner/name) or an id.`,
    );
  return ref;
}

/** Looks a collection up on the server (follows renames). Needs a login for private ones. */
export async function resolveCollection(
  client: ApiClient,
  input: string,
  opts: { auth?: boolean } = {},
): Promise<CollectionSummary> {
  const ref = parseCollectionArg(input);
  const query = "id" in ref ? { ref: ref.id } : { owner: ref.owner, name: ref.name };
  try {
    return await client.get(ROUTES.collectionResolve, {
      query,
      schema: CollectionSummary,
      auth: opts.auth,
    });
  } catch (err) {
    if (err instanceof ApiRequestError && (err.status === 404 || err.status === 400)) {
      throw new TracesError(
        `Collection "${input}" was not found, or you can't see it. (Servers older than repo-style collections can't resolve owner/name either.)`,
      );
    }
    throw err;
  }
}

/** Resolves a collection you can upload into (owner or contributor), or explains why not. */
export async function resolveWritableCollection(
  client: ApiClient,
  input: string,
): Promise<CollectionChoice> {
  const c = await resolveCollection(client, input);
  if (!c.role) {
    throw new TracesError(
      `You can't upload into ${c.name ? `${c.owner.username}/${c.name}` : c.id}: only its owner and contributors can.`,
    );
  }
  return toChoice(c);
}

const CollectionList = z.object({ items: z.array(CollectionSummary) });

/** Collections you own or contribute to (for the TUI picker). */
export async function listWritableCollections(client: ApiClient): Promise<CollectionChoice[]> {
  const r = await client.get(ROUTES.collections, { schema: CollectionList, timeoutMs: 10_000 });
  // Servers predating contributors return only your own collections (role null): treat as owner.
  return r.items.map((c) => toChoice({ ...c, role: c.role ?? "owner" }));
}

/** Adds existing traces to a collection (POST /collections/:id/items/bulk). */
export async function addToCollection(
  ctx: { client: ApiClient },
  collectionId: string,
  traceIds: string[],
): Promise<BulkAddItemsResponse> {
  return ctx.client.post(
    ROUTES.collectionItemsBulk(collectionId),
    { traceIds },
    { schema: BulkAddItemsResponse },
  );
}
