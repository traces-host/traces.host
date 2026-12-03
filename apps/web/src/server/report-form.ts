import "server-only";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { AppError, badRequest, parseSecretsKey } from "@traces-host/core-server";

/**
 * Anonymous reports (docs/plans/BETA_READINESS_PLAN.md W8): a signed form token that rejects
 * scripted instant submissions, and a keyed hash of the reporter's IP address.
 *
 * Both keys are derived (HKDF-SHA256, one label each) from SECRETS_ENCRYPTION_KEY, the web
 * service's existing server secret, so no new variable has to be deployed. Rotating that key
 * invalidates tokens in flight (the form fetches a new one) and changes the hashes of new reports.
 * Without it, anonymous reports answer 503; signed-in reports keep working.
 */
export const REPORT_FORM = {
  /** A token younger than this is refused: people take longer than this to fill in the form. */
  minDelayMs: 3_000,
  /** A token older than this is refused; the form fetches a new one each time it opens. */
  maxAgeMs: 2 * 3_600_000,
} as const;

const TOKEN_VERSION = "v1";

function deriveKey(label: "report-form" | "report-ip"): Buffer {
  const raw = process.env.SECRETS_ENCRYPTION_KEY?.trim();
  if (!raw) {
    throw new AppError(
      "service_unavailable",
      "Reporting without an account is not available right now. Sign in to report this trace.",
    );
  }
  return Buffer.from(hkdfSync("sha256", parseSecretsKey(raw), "", `traces.host ${label} v1`, 32));
}

function sign(traceId: string, issuedAt: number): string {
  return createHmac("sha256", deriveKey("report-form"))
    .update(`${TOKEN_VERSION}:${traceId}:${issuedAt}`)
    .digest("base64url");
}

/** A token for reporting `traceId`, valid from `minDelayMs` to `maxAgeMs` after `now`. */
export function issueReportFormToken(traceId: string, now = Date.now()): string {
  return `${TOKEN_VERSION}.${now}.${sign(traceId, now)}`;
}

/** Throws 400 unless `token` was issued by this server for `traceId` within the allowed window. */
export function verifyReportFormToken(
  traceId: string,
  token: string | undefined,
  now = Date.now(),
): void {
  const [version, issued, mac] = token?.split(".") ?? [];
  const issuedAt = Number(issued);
  if (version !== TOKEN_VERSION || !mac || !/^\d{1,15}$/.test(issued ?? "")) {
    throw badRequest("Reload the page and try again", { reason: "form_token_invalid" });
  }
  const expected = Buffer.from(sign(traceId, issuedAt));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw badRequest("Reload the page and try again", { reason: "form_token_invalid" });
  }
  const age = now - issuedAt;
  if (age < REPORT_FORM.minDelayMs) {
    throw badRequest("That was quick. Check the form and send it again", {
      reason: "form_too_fast",
      retryAfterMs: REPORT_FORM.minDelayMs - Math.max(0, age),
    });
  }
  if (age > REPORT_FORM.maxAgeMs) {
    throw badRequest("The form expired. Reload the page and try again", {
      reason: "form_token_expired",
    });
  }
}

/** HMAC-SHA256 of the client IP: stored on anonymous reports instead of the address. */
export function reporterIpHash(ip: string): string {
  return createHmac("sha256", deriveKey("report-ip")).update(ip).digest("hex");
}
