import "server-only";
import { toCollectionDetail, toTraceDetail } from "@traces-host/core-server";
import { cache } from "react";
import { getViewerOrNull } from "./auth";
import { getServices } from "./context";

/**
 * Per-request memoized loaders shared by `generateMetadata` and the page body (React `cache`
 * dedupes within one render). They throw core-server AppErrors; pages wrap them in `orNotFound`.
 */
export const loadTrace = cache(async (id: string) => {
  const services = await getServices();
  const viewer = await getViewerOrNull();
  const view = await services.traces.get(id, viewer);
  return { view, detail: toTraceDetail(view), viewer };
});

/** The owner's notice data for their own removed trace (null for anyone else, and for admins). */
export const loadRemovedForOwner = cache(async (id: string) => {
  const viewer = await getViewerOrNull();
  if (!viewer || viewer.role === "admin") return null;
  const services = await getServices();
  return services.traces.getRemovedForOwner(id, viewer);
});

export const loadUserByUsername = cache(async (username: string) => {
  const services = await getServices();
  return services.users.getByUsername(username);
});

export const loadCollection = cache(async (id: string) => {
  const services = await getServices();
  const viewer = await getViewerOrNull();
  return { detail: toCollectionDetail(await services.collections.get(id, viewer)), viewer };
});

/** `/c/<owner>/<name>`; `redirected` when the name is an old one (renamed collection). */
export const loadCollectionByName = cache(async (owner: string, name: string) => {
  const services = await getServices();
  const viewer = await getViewerOrNull();
  const r = await services.collections.getDetailByName(owner, name, viewer);
  return { detail: toCollectionDetail(r.detail), redirected: r.redirected, viewer };
});

/** Trims text for meta descriptions. */
export function metaDescription(
  text: string | null | undefined,
  fallback: string,
  max = 200,
): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return fallback;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
