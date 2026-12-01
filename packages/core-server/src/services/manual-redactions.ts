/**
 * Strings an owner redacted on the web, kept sealed (secret box) so later uploads of the same
 * session get them redacted again. The plaintext never reaches logs, errors or other tables.
 */
import { eq } from "drizzle-orm";
import type { Executor } from "../db/client.js";
import { traceManualRedactions } from "../db/schema.js";
import { badRequest } from "../errors.js";
import type { SecretBox } from "../util/secret-box.js";

/** Upper bound on remembered strings per trace (each upload re-applies all of them). */
export const MAX_MANUAL_REDACTIONS = 1000;

/** Stored strings exist but cannot be opened (no SECRETS_ENCRYPTION_KEY, or a different one). */
export class ManualRedactionsUnavailableError extends Error {
  constructor(reason: "no_secret_box" | "unreadable") {
    super(
      reason === "no_secret_box"
        ? "manual redactions are stored but SECRETS_ENCRYPTION_KEY is not configured"
        : "stored manual redactions could not be decrypted",
    );
    this.name = "ManualRedactionsUnavailableError";
  }
}

function parseStrings(json: string): string[] {
  const v: unknown = JSON.parse(json);
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string"))
    throw new Error("manual redactions are not a string array");
  return v;
}

/**
 * The trace's remembered strings ([] when none are stored).
 * @throws ManualRedactionsUnavailableError when strings are stored but cannot be opened.
 */
export async function loadManualRedactions(
  db: Executor,
  box: SecretBox | null | undefined,
  traceId: string,
): Promise<string[]> {
  const [row] = await db
    .select({ secret: traceManualRedactions.secret })
    .from(traceManualRedactions)
    .where(eq(traceManualRedactions.traceId, traceId));
  if (!row) return [];
  if (!box) throw new ManualRedactionsUnavailableError("no_secret_box");
  try {
    return parseStrings(box.open(row.secret));
  } catch {
    throw new ManualRedactionsUnavailableError("unreadable");
  }
}

export type MergeResult = "stored" | "no_secret_box" | "unreadable";

/**
 * Adds `strings` (deduplicated) to the trace's sealed set. Without a secret box nothing is
 * stored (never plaintext). When the existing set cannot be opened it is left untouched rather
 * than replaced, so processing keeps refusing uploads it cannot redact.
 */
export async function mergeManualRedactions(
  tx: Executor,
  box: SecretBox | null | undefined,
  traceId: string,
  strings: string[],
  now: Date,
): Promise<MergeResult> {
  if (strings.length === 0) return "stored";
  if (!box) return "no_secret_box";
  let existing: string[];
  try {
    existing = await loadManualRedactions(tx, box, traceId);
  } catch {
    return "unreadable";
  }
  const merged = [...new Set([...existing, ...strings])];
  if (merged.length === existing.length) return "stored";
  if (merged.length > MAX_MANUAL_REDACTIONS) {
    throw badRequest(
      `A trace can remember at most ${MAX_MANUAL_REDACTIONS} manual redactions; delete and re-upload it instead`,
    );
  }
  const secret = box.seal(JSON.stringify(merged));
  await tx
    .insert(traceManualRedactions)
    .values({ traceId, secret, updatedAt: now })
    .onConflictDoUpdate({ target: traceManualRedactions.traceId, set: { secret, updatedAt: now } });
  return "stored";
}
