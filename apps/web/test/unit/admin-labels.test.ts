import { describe, expect, it } from "vitest";
import {
  auditFacts,
  auditVerb,
  groupReportsByTrace,
  reportReasonBadge,
  suggestedRemovalReason,
} from "@/components/admin/admin-labels";

const r = (id: string, traceId: string | null) => ({ report: { id, traceId } });

describe("groupReportsByTrace", () => {
  it("groups by trace in first-seen order and keeps each group's order", () => {
    const groups = groupReportsByTrace([r("a", "t1"), r("b", "t2"), r("c", "t1")]);
    expect(groups.map((g) => [g.key, g.items.map((i) => i.report.id)])).toEqual([
      ["t1", ["a", "c"]],
      ["t2", ["b"]],
    ]);
  });

  it("never merges reports whose trace was deleted", () => {
    const groups = groupReportsByTrace([r("a", null), r("b", null)]);
    expect(groups.map((g) => g.items.length)).toEqual([1, 1]);
  });
});

describe("report labels", () => {
  it("labels reasons and flags leaks as danger", () => {
    expect(reportReasonBadge("secret_leak")).toEqual({
      label: "Secret / credential leak",
      tone: "danger",
    });
    expect(reportReasonBadge("spam").tone).toBe("warn");
    expect(reportReasonBadge("low_quality").tone).toBe("neutral");
    expect(reportReasonBadge("unknown_reason").label).toBe("unknown_reason");
  });

  it("suggests the removal reason that matches the reports", () => {
    expect(suggestedRemovalReason(["spam", "pii_leak"])).toBe("pii");
    expect(suggestedRemovalReason(["malicious", "spam"])).toBe("malicious");
    expect(suggestedRemovalReason(["spam"])).toBe("spam");
    expect(suggestedRemovalReason(["low_quality"])).toBe("other");
  });
});

describe("audit labels", () => {
  it("reads vote voiding by target type", () => {
    expect(auditVerb("votes.void", "user")).toBe("voided votes cast by");
    expect(auditVerb("votes.void", "trace")).toBe("voided votes on");
    expect(auditVerb("trace.remove")).toBe("removed");
    expect(auditVerb("something.new")).toBe("something.new");
  });

  it("summarizes known details and ignores the rest", () => {
    expect(auditFacts("trace.remove", { reason: "spam", note: "junk" })).toEqual([
      "Spam",
      "“junk”",
    ]);
    expect(auditFacts("trace.restore", { to: "published", note: undefined })).toEqual([
      "back to published",
    ]);
    expect(auditFacts("votes.void", { voterId: "usr_1", traces: 1 })).toEqual([
      "1 trace re-scored",
    ]);
    expect(auditFacts("user.ban", { reason: "spam", secret: { nested: true } })).toEqual(["spam"]);
  });
});
