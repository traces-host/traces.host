import type {
  CreditEventKind,
  CreditFlagKind,
  CreditFlagSeverity,
  CreditFlagStatus,
  CreditLotSource,
  CreditLotStatus,
} from "@traces-host/core-server";
import type { BadgeTone } from "@/components/ui/badge";
import { formatInt, formatMicros, formatTokens } from "@/lib/format";

/**
 * Labels and small formatting helpers for Traces Code credit (docs/plans/AGENT_PLAN.md §9-§10), shared
 * by `/settings/usage`, the trace owner dialogs and Admin → Inference. Type-only imports from
 * core-server, so client components can use these too.
 */

type Audience = "owner" | "admin";

const EVENT_LABELS: Record<CreditEventKind, string> = {
  earn: "Earned by publishing",
  debt_repaid: "Paid toward debt",
  clawback_unpublish: "Taken back: unpublished",
  clawback_delete: "Taken back: deleted",
  clawback_moderation: "Taken back: removed by moderation",
  expire: "Expired",
  // Owners never see when or why debt is cleared automatically (the rule isn't advertised).
  debt_forgiven: "Debt cleared",
  admin_grant: "Granted by traces.host",
  admin_revoke: "Revoked by traces.host",
  admin_debt_cleared: "Debt cleared by traces.host",
};

const ADMIN_EVENT_LABELS: Partial<Record<CreditEventKind, string>> = {
  debt_forgiven: "Debt forgiven (unchanged 15 days)",
  admin_grant: "Admin grant",
  admin_revoke: "Admin revoke",
  admin_debt_cleared: "Admin cleared debt",
};

/** Human label for a credit event kind; unknown kinds fall back to the raw kind. */
export function creditEventLabel(kind: string, audience: Audience = "owner"): string {
  const k = kind as CreditEventKind;
  return (audience === "admin" ? ADMIN_EVENT_LABELS[k] : undefined) ?? EVENT_LABELS[k] ?? kind;
}

/**
 * The "tokens counted" note under an `earn` event: the input / output split when the event has
 * one, else the total (events from before the split). null when there is nothing to show.
 */
export function creditEventTokens(e: {
  tokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}): string | null {
  if (e.inputTokens !== null && e.outputTokens !== null) {
    if (e.inputTokens + e.outputTokens <= 0) return null;
    return `${formatTokens(e.inputTokens)} input + ${formatTokens(e.outputTokens)} output tokens counted`;
  }
  if (e.tokens === null || e.tokens <= 0) return null;
  return `${formatTokens(e.tokens)} tokens counted`;
}

/**
 * How an event moves the spendable balance: "+" adds credit, "−" removes it, "" doesn't touch
 * it (debt-only events; a clawback's debt part is shown separately).
 */
export function creditEventSign(kind: string): "+" | "−" | "" {
  switch (kind) {
    case "earn":
    case "admin_grant":
      return "+";
    case "clawback_unpublish":
    case "clawback_delete":
    case "clawback_moderation":
    case "expire":
    case "admin_revoke":
      return "−";
    default:
      return "";
  }
}

/** Signed amount for the history tables ("+$1.20", "−$0.06", "$2.00"). */
export function creditEventAmount(kind: string, micros: number): string {
  return `${creditEventSign(kind)}${formatMicros(micros)}`;
}

/** Trace ids whose trace is gone: deleted by the owner or removed by moderation. */
export function goneTraceIds(
  events: readonly { kind: string; traceId: string | null }[],
): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.traceId && (e.kind === "clawback_delete" || e.kind === "clawback_moderation"))
      out.add(e.traceId);
  }
  return out;
}

export const LOT_STATUS_BADGES: Record<CreditLotStatus, { label: string; tone: BadgeTone }> = {
  active: { label: "Active", tone: "success" },
  spent: { label: "Used", tone: "neutral" },
  expired: { label: "Expired", tone: "outline" },
  revoked: { label: "Revoked", tone: "danger" },
};

export function lotSourceLabel(source: CreditLotSource, audience: Audience = "owner"): string {
  if (source === "earned") return "Published trace";
  return audience === "admin" ? "Admin grant" : "Granted by traces.host";
}

/** An amount inside a sentence: "$1.20", or "less than $0.01" instead of "<$0.01". */
export function creditUsd(micros: number): string {
  const s = formatMicros(micros);
  return s.startsWith("<") ? "less than $0.01" : s;
}

/** "about $1.20" for the publish dialogs ("less than $0.01" for tiny amounts). */
export function approxCredit(micros: number): string {
  const s = creditUsd(micros);
  return s.startsWith("less") ? s : `about ${s}`;
}

// ------------------------------------------------------------------ flags (admin)

export const CREDIT_FLAG_LABELS: Record<CreditFlagKind, string> = {
  delete_after_credit: "Deleted after earning",
  spent_then_clawed: "Spent, then clawed back into debt",
  debt_forgiven: "Debt forgiven",
  repeat_unpublish: "Repeated unpublishing",
  repeat_debt_forgiven: "Debt forgiven again",
};

export function creditFlagLabel(kind: string): string {
  return CREDIT_FLAG_LABELS[kind as CreditFlagKind] ?? kind;
}

export const CREDIT_SEVERITY_TONES: Record<CreditFlagSeverity, BadgeTone> = {
  info: "info",
  warn: "warn",
  high: "danger",
};

export const CREDIT_FLAG_STATUS_BADGES: Record<
  CreditFlagStatus,
  { label: string; tone: BadgeTone }
> = {
  open: { label: "Open", tone: "warn" },
  reviewed: { label: "Reviewed", tone: "success" },
  dismissed: { label: "Dismissed", tone: "outline" },
};

const DETAIL_LABELS: Record<string, string> = {
  forgivenMicros: "forgiven",
  unchangedDays: "unchanged days",
  forgivenCount: "times forgiven",
  windowDays: "window (days)",
  clawbackMicros: "clawed back",
  toDebtMicros: "to debt",
  debtMicros: "debt after",
  earnedMicros: "session earned",
  unpublishes: "unpublishes",
  reason: "reason",
  eventIds: "events",
};

const DETAIL_REASONS: Record<string, string> = {
  same_trace: "same trace",
  many_unpublishes: "many traces",
};

/**
 * A flag's `details` as short "label: value" facts, in a stable order. Flags hold numbers and
 * ids only; values of any other shape (objects, nested arrays) are skipped rather than dumped.
 * `*Micros` keys are money.
 */
export function flagDetailFacts(details: Record<string, unknown>): string[] {
  const out: string[] = [];
  const keys = Object.keys(details).sort((a, b) => {
    // Event ids last; known keys in DETAIL_LABELS order, then the rest alphabetically.
    const order = Object.keys(DETAIL_LABELS);
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib) || a.localeCompare(b);
  });
  for (const key of keys) {
    const v = details[key];
    const label = DETAIL_LABELS[key] ?? key;
    if (typeof v === "number" && Number.isFinite(v)) {
      out.push(`${label}: ${key.endsWith("Micros") ? formatMicros(v) : formatInt(v)}`);
    } else if (typeof v === "string" && v) {
      out.push(`${label}: ${key === "reason" ? (DETAIL_REASONS[v] ?? v) : v}`);
    } else if (Array.isArray(v)) {
      const ids = v.filter(
        (x): x is number | string => typeof x === "number" || typeof x === "string",
      );
      if (ids.length) out.push(`${label}: ${ids.join(", ")}`);
    }
  }
  return out;
}

/** Search params of the flags queue: invalid values fall back to the defaults (status "open"). */
export function parseFlagFilter(
  sp: Record<string, string | string[] | undefined>,
  kinds: readonly string[],
  statuses: readonly string[],
): {
  status: CreditFlagStatus | "all";
  kind: CreditFlagKind | null;
  severity: CreditFlagSeverity | null;
  offset: number;
} {
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const status = one("flagStatus");
  const kind = one("flagKind");
  const severity = one("flagSeverity");
  const offset = Number.parseInt(one("flagOffset"), 10);
  return {
    status:
      status === "all" || statuses.includes(status) ? (status as CreditFlagStatus | "all") : "open",
    kind: kinds.includes(kind) ? (kind as CreditFlagKind) : null,
    severity: (["info", "warn", "high"] as const).find((s) => s === severity) ?? null,
    offset: Number.isFinite(offset) ? Math.max(0, Math.min(offset, 100_000)) : 0,
  };
}
