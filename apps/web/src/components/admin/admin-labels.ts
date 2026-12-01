import type { BadgeTone } from "@/components/ui/badge";
import { formatMicros } from "@/lib/format";
import { REPORT_REASON_LABELS } from "@/lib/report-reasons";

/** Badge for a report reason: leaks and malicious content are the urgent ones. */
export function reportReasonBadge(reason: string): { label: string; tone: BadgeTone } {
  const label = REPORT_REASON_LABELS[reason as keyof typeof REPORT_REASON_LABELS] ?? reason;
  if (reason === "pii_leak" || reason === "secret_leak" || reason === "malicious")
    return { label, tone: "danger" };
  if (reason === "spam") return { label, tone: "warn" };
  return { label, tone: "neutral" };
}

export const QUARANTINE_SOURCE_LABELS: Record<string, string> = {
  verification: "Failed verification",
  report: "Reported",
  self_report: "Self-reported",
  admin: "Admin",
};

/** Removal reasons offered in the admin UI (mirrors core-server's RemovalReason). */
export const REMOVAL_OPTIONS = [
  { value: "pii", label: "Personal data" },
  { value: "spam", label: "Spam (−50 reputation for the author)" },
  { value: "malicious", label: "Malicious" },
  { value: "copyright", label: "Copyright" },
  { value: "other", label: "Other" },
] as const;

/** Picks the removal reason that best matches what reporters said. */
export function suggestedRemovalReason(reportReasons: readonly string[]): string {
  if (reportReasons.some((r) => r === "pii_leak" || r === "secret_leak")) return "pii";
  if (reportReasons.includes("malicious")) return "malicious";
  if (reportReasons.includes("spam")) return "spam";
  return "other";
}

/**
 * Groups reports by trace, keeping the incoming (newest-first) order of each group's first
 * report. Reports whose trace was deleted each get their own group.
 */
export function groupReportsByTrace<T extends { report: { id: string; traceId: string | null } }>(
  items: readonly T[],
): { key: string; items: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = item.report.traceId ?? `deleted:${item.report.id}`;
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([key, list]) => ({ key, items: list }));
}

const AUDIT_VERBS: Record<string, string> = {
  "trace.quarantine": "quarantined",
  "trace.restore": "restored",
  "trace.remove": "removed",
  "trace.unpublish": "unpublished",
  "trace.delete": "deleted",
  "trace.legal_hold": "placed a legal hold on",
  "trace.legal_hold_release": "released the legal hold on",
  "report.actioned": "marked actioned",
  "report.dismissed": "dismissed",
  "user.ban": "banned",
  "user.unban": "unbanned",
  "votes.void": "voided votes on",
  "pricing.recompute": "queued a cost recompute",
  "collection.hide": "hid",
  "collection.unhide": "unhid",
  "inference.credit.grant": "granted credit to",
  "inference.credit.revoke": "revoked credit of",
  "inference.credit.clear_debt": "cleared the credit debt of",
  "inference.credit_flag.review": "reviewed a credit flag on",
  "inference.credit_flag.dismiss": "dismissed a credit flag on",
};

/** Past-tense verb for an audit action ("trace.remove" → "removed"), read before the target. */
export function auditVerb(action: string, targetType?: string): string {
  if (action === "votes.void" && targetType === "user") return "voided votes cast by";
  return AUDIT_VERBS[action] ?? action;
}

/**
 * Short facts worth showing from an audit entry's details (reason, note, counts), in a stable
 * order. Unknown keys are ignored so new fields never leak raw JSON into the UI.
 */
export function auditFacts(action: string, details: Record<string, unknown>): string[] {
  const out: string[] = [];
  const str = (k: string) => (typeof details[k] === "string" && details[k] ? details[k] : null);
  const reason = str("reason");
  if (reason) {
    const removal = REMOVAL_OPTIONS.find((o) => o.value === reason);
    out.push(action === "trace.remove" && removal ? removal.label.split(" (")[0]! : reason);
  }
  const to = str("to");
  if (to) out.push(`back to ${to}`);
  if (typeof details.traces === "number")
    out.push(`${details.traces} ${details.traces === 1 ? "trace" : "traces"} re-scored`);
  if (typeof details.amountMicros === "number" && action.startsWith("inference.credit"))
    out.push(formatMicros(details.amountMicros));
  const version = str("pricingVersion");
  if (version) out.push(version);
  const note = str("note");
  if (note) out.push(`“${note}”`);
  return out;
}
