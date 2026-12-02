/**
 * Validators for the few free-form strings that describe a session rather than its content.
 * They come straight from session files, so anything that isn't the expected shape is dropped
 * (null) instead of being carried into the trace.
 */

const AGENT_VERSION_RE = /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]{1,32})?$/;
const MIME_RE = /^[a-z]{1,20}\/[a-z0-9][a-z0-9.+-]{0,62}$/;

/** `2.3.1`, `0.46.0-alpha.3`, `1.0.128+build.5`; anything else (or > 64 chars) becomes null. */
export function cleanAgentVersion(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length <= 64 && AGENT_VERSION_RE.test(s) ? s : null;
}

/** A plain `type/subtype` media type such as `image/png` (lowercased); anything else is null. */
export function cleanImageMime(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return MIME_RE.test(s) ? s : null;
}
