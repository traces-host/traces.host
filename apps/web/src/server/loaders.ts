import "server-only";
import {
  CREDIT_AGENT,
  toCollectionDetail,
  toTraceDetail,
  type Viewer,
} from "@traces-host/core-server";
import { cache } from "react";
import { getViewerOrNull } from "./auth";
import { getServices } from "./context";
import { reportError } from "./error-sink";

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

export interface OwnerCreditEstimates {
  /** What publishing (or publishing the pending update) would earn, micro-USD. */
  publishMicros: number;
  /** The part of `publishMicros` that repays debt. */
  publishRepayMicros: number;
  /** What the owner's unpublish would take back. */
  unpublishMicros: number;
  /** What the owner's delete would take back. */
  deleteMicros: number;
}

const NO_CREDIT: OwnerCreditEstimates = {
  publishMicros: 0,
  publishRepayMicros: 0,
  unpublishMicros: 0,
  deleteMicros: 0,
};

/**
 * Credit amounts the owner's publish / unpublish / delete dialogs show for a Traces Code trace
 * (docs/plans/AGENT_PLAN.md §9.2), computed on the server with the same math the hooks use. Zero for
 * other agents and non-owners. Estimates are informational: a failure is logged and shows
 * nothing rather than breaking the page. `claimed` estimates a pending revision's tokens.
 */
export async function ownerCreditEstimates(
  trace: { id: string; agent: string; isOwner: boolean },
  viewer: Viewer | null,
  which: readonly ("publish" | "unpublish" | "delete")[],
  claimed?: { inputTokens: number | null; outputTokens: number | null },
): Promise<OwnerCreditEstimates> {
  if (!viewer || !trace.isOwner || trace.agent !== CREDIT_AGENT) return NO_CREDIT;
  const credit = (await getServices()).credit;
  try {
    const [publish, unpublish, del] = await Promise.all([
      which.includes("publish") ? credit.estimatePublish(trace.id, viewer, claimed) : null,
      which.includes("unpublish") ? credit.estimateClawback(trace.id, viewer, "unpublish") : 0,
      which.includes("delete") ? credit.estimateClawback(trace.id, viewer, "delete") : 0,
    ]);
    return {
      publishMicros: publish?.micros ?? 0,
      publishRepayMicros: publish?.repayMicros ?? 0,
      unpublishMicros: unpublish,
      deleteMicros: del,
    };
  } catch (err) {
    reportError(err, { label: "[credit] owner estimates failed" });
    return NO_CREDIT;
  }
}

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
