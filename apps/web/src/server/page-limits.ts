import "server-only";
import { isAppError } from "@traces-host/core-server";
import { headers } from "next/headers";
import { limitByIpLocal } from "./http";

/** A server-rendered search the per-IP limit refused: try again after this many seconds. */
export interface PageSearchLimited {
  retryAfterSec: number;
}

/**
 * The `search` / `collectionSearch` limit of the API (`limitByIpLocal`, same buckets), for pages
 * that search while rendering (/explore, /explore/collections). Returns null when the render may
 * search. Pages call it only when the URL has search parameters, so the bare pages (and the home
 * page's fixed query) never show the notice (docs/plans/BETA_READINESS_PLAN.md W2).
 */
export async function limitPageSearch(
  action: "search" | "collectionSearch",
): Promise<PageSearchLimited | null> {
  try {
    limitByIpLocal(await headers(), action);
    return null;
  } catch (err) {
    if (!isAppError(err) || err.code !== "rate_limited") throw err;
    const ms = (err.details as { retryAfterMs?: number } | undefined)?.retryAfterMs;
    const retryAfterSec =
      typeof ms === "number" && Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / 1000)) : 60;
    return { retryAfterSec };
  }
}
