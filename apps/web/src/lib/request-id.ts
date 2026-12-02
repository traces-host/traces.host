/** Request IDs (docs/plans/BETA_READINESS_PLAN.md I3), set by proxy.ts on every request. */
export const REQUEST_ID_HEADER = "x-request-id";

const VALID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Reuses a well-formed incoming id (from an upstream proxy or a client), else makes one. */
export function requestIdFor(incoming: string | null): string {
  const v = incoming?.trim();
  return v && VALID.test(v) ? v : crypto.randomUUID();
}
