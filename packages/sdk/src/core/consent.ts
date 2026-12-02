import type { Me } from "@traces-host/api-contract";
import type { StateStore } from "./state.js";
import { needsTermsAcceptance, type TermsLinks, termsLinks } from "./terms.js";

/** Whether the one-time disclaimer (use at your own risk, CC0 on publish) was accepted. */
export async function disclaimerAccepted(state: StateStore): Promise<boolean> {
  return Boolean((await state.read()).disclaimerAcceptedAt);
}

/** Records that the user accepted the disclaimer. Callers ask first: it is never implied. */
export async function acceptDisclaimer(state: StateStore, now: () => number = Date.now) {
  await state.update((s) => {
    s.disclaimerAcceptedAt = new Date(now()).toISOString();
  });
}

/** The Terms a user must accept before publishing. */
export interface TermsToAccept {
  /** The version to send to POST /me/terms (absent on servers that don't report it). */
  version: string | undefined;
  links: TermsLinks;
}

/**
 * The Terms to accept before publishing, from a fresh GET /me, or null when they already are
 * (or the server doesn't enforce them).
 */
export function termsToAccept(me: Me, origin: string): TermsToAccept | null {
  if (!needsTermsAcceptance(me)) return null;
  return { version: me.termsVersion, links: termsLinks(origin) };
}
