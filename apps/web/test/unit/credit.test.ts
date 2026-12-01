import { CREDIT_FLAG_KINDS, CREDIT_FLAG_STATUSES } from "@traces-host/core-server";
import { describe, expect, it } from "vitest";
import { auditFacts, auditVerb } from "@/components/admin/admin-labels";
import {
  approxCredit,
  CREDIT_FLAG_LABELS,
  creditEventAmount,
  creditEventLabel,
  creditEventSign,
  creditEventTokens,
  creditFlagLabel,
  creditUsd,
  flagDetailFacts,
  goneTraceIds,
  lotSourceLabel,
  parseFlagFilter,
} from "@/lib/credit";

const EVENT_KINDS = [
  "earn",
  "debt_repaid",
  "clawback_unpublish",
  "clawback_delete",
  "clawback_moderation",
  "expire",
  "debt_forgiven",
  "admin_grant",
  "admin_revoke",
  "admin_debt_cleared",
];

describe("credit event labels", () => {
  it("labels every event kind for owners and admins", () => {
    for (const kind of EVENT_KINDS) {
      expect(creditEventLabel(kind)).not.toBe(kind);
      expect(creditEventLabel(kind, "admin")).not.toBe(kind);
    }
    expect(creditEventLabel("earn")).toBe("Earned by publishing");
    expect(creditEventLabel("clawback_delete")).toBe("Taken back: deleted");
    expect(creditEventLabel("admin_grant")).toBe("Granted by traces.host");
    expect(creditEventLabel("admin_grant", "admin")).toBe("Admin grant");
    expect(creditEventLabel("something_new")).toBe("something_new");
  });

  it("never tells owners when or why debt is cleared automatically", () => {
    const owner = creditEventLabel("debt_forgiven");
    expect(owner).toBe("Debt cleared");
    expect(owner).not.toMatch(/\d|day|forgiv/i);
    expect(creditEventLabel("debt_forgiven", "admin")).toMatch(/15 days/);
  });

  it("signs amounts by how they move the balance", () => {
    expect(creditEventSign("earn")).toBe("+");
    expect(creditEventSign("admin_grant")).toBe("+");
    for (const k of ["clawback_unpublish", "clawback_delete", "clawback_moderation", "expire"])
      expect(creditEventSign(k)).toBe("−");
    expect(creditEventSign("admin_revoke")).toBe("−");
    for (const k of ["debt_repaid", "debt_forgiven", "admin_debt_cleared"])
      expect(creditEventSign(k)).toBe("");
    expect(creditEventAmount("earn", 1_200_000)).toBe("+$1.20");
    expect(creditEventAmount("clawback_unpublish", 60_000)).toBe("−$0.06");
    expect(creditEventAmount("debt_repaid", 2_000_000)).toBe("$2.00");
  });

  it("labels lot sources", () => {
    expect(lotSourceLabel("earned")).toBe("Published trace");
    expect(lotSourceLabel("admin")).toBe("Granted by traces.host");
    expect(lotSourceLabel("admin", "admin")).toBe("Admin grant");
  });
});

describe("credit event token counts", () => {
  it("shows the input / output split, or the total for events from before the split", () => {
    expect(creditEventTokens({ tokens: 1200, inputTokens: 1000, outputTokens: 200 })).toBe(
      "1k input + 200 output tokens counted",
    );
    expect(creditEventTokens({ tokens: 1200, inputTokens: 0, outputTokens: 1200 })).toBe(
      "0 input + 1.2k output tokens counted",
    );
    expect(creditEventTokens({ tokens: 1200, inputTokens: null, outputTokens: null })).toBe(
      "1.2k tokens counted",
    );
    expect(creditEventTokens({ tokens: 0, inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(creditEventTokens({ tokens: null, inputTokens: null, outputTokens: null })).toBeNull();
  });
});

describe("credit amounts in sentences", () => {
  it("avoids '<$0.01' inside prose", () => {
    expect(creditUsd(1_200_000)).toBe("$1.20");
    expect(creditUsd(4_000)).toBe("less than $0.01");
    expect(approxCredit(1_200_000)).toBe("about $1.20");
    expect(approxCredit(4_000)).toBe("less than $0.01");
  });
});

describe("goneTraceIds", () => {
  it("collects traces deleted by the owner or removed by moderation", () => {
    const gone = goneTraceIds([
      { kind: "earn", traceId: "t1" },
      { kind: "clawback_delete", traceId: "t1" },
      { kind: "clawback_unpublish", traceId: "t2" },
      { kind: "clawback_moderation", traceId: "t3" },
      { kind: "admin_grant", traceId: null },
    ]);
    expect([...gone].sort()).toEqual(["t1", "t3"]);
  });
});

describe("credit flags", () => {
  it("labels every flag kind", () => {
    for (const kind of CREDIT_FLAG_KINDS) expect(CREDIT_FLAG_LABELS[kind]).toBeTruthy();
    expect(creditFlagLabel("debt_forgiven")).toBe("Debt forgiven");
    expect(creditFlagLabel("new_kind")).toBe("new_kind");
  });

  it("shows details as numbers and ids only, money formatted, in a stable order", () => {
    expect(
      flagDetailFacts({
        eventIds: [12, 15],
        toDebtMicros: 400_000,
        clawbackMicros: 600_000,
        debtMicros: 400_000,
      }),
    ).toEqual(["clawed back: $0.60", "to debt: $0.40", "debt after: $0.40", "events: 12, 15"]);
    expect(
      flagDetailFacts({ reason: "same_trace", unpublishes: 2, earnedMicros: 1_200_000 }),
    ).toEqual(["session earned: $1.20", "unpublishes: 2", "reason: same trace"]);
    expect(flagDetailFacts({ forgivenMicros: 5_000_000, unchangedDays: 15 })).toEqual([
      "forgiven: $5.00",
      "unchanged days: 15",
    ]);
  });

  it("skips values that aren't numbers, strings or id lists", () => {
    expect(
      flagDetailFacts({
        nested: { text: "secret prompt" },
        list: [{ text: "x" }],
        empty: "",
        bad: Number.NaN,
        extra: 3,
      }),
    ).toEqual(["extra: 3"]);
  });

  it("parses queue filters, defaulting to open flags", () => {
    const parse = (sp: Record<string, string | string[] | undefined>) =>
      parseFlagFilter(sp, CREDIT_FLAG_KINDS, CREDIT_FLAG_STATUSES);
    expect(parse({})).toEqual({ status: "open", kind: null, severity: null, offset: 0 });
    expect(
      parse({
        flagStatus: "all",
        flagKind: "repeat_unpublish",
        flagSeverity: "high",
        flagOffset: "50",
      }),
    ).toEqual({ status: "all", kind: "repeat_unpublish", severity: "high", offset: 50 });
    expect(parse({ flagStatus: "dismissed" }).status).toBe("dismissed");
    expect(
      parse({ flagStatus: "nope", flagKind: "nope", flagSeverity: "critical", flagOffset: "-5" }),
    ).toEqual({ status: "open", kind: null, severity: null, offset: 0 });
    expect(parse({ flagStatus: ["all", "open"], flagOffset: "abc" })).toMatchObject({
      status: "open",
      offset: 0,
    });
  });
});

describe("credit audit entries", () => {
  it("reads as sentences with the amount and note", () => {
    expect(auditVerb("inference.credit.grant", "user")).toBe("granted credit to");
    expect(auditVerb("inference.credit_flag.dismiss", "user")).toBe("dismissed a credit flag on");
    expect(
      auditFacts("inference.credit.clear_debt", { amountMicros: 400_000, note: "first time" }),
    ).toEqual(["$0.40", "“first time”"]);
    // Other actions never show an amount fact.
    expect(auditFacts("trace.remove", { amountMicros: 1 })).toEqual([]);
  });
});
