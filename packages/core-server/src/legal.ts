import type { UserRow } from "./db/schema.js";

/**
 * Version of the Terms of Service (with the Disclaimer and Privacy notice) that users must accept
 * before publishing. Bump it only for material changes: every user then has to accept again.
 * Editorial fixes update the "Last updated" date on the pages without touching this.
 */
export const TERMS_VERSION = "2026-11-30.2";

/** Whether the user accepted the current Terms version. */
export function hasAcceptedTerms(u: Pick<UserRow, "tosVersion">): boolean {
  return u.tosVersion === TERMS_VERSION;
}
