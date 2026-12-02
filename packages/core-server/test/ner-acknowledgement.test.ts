import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { schema } from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

let t: TestContext;
beforeEach(async () => {
  t = await createTestContext();
});
afterEach(async () => {
  await t.close();
});

const as = (u: schema.UserRow) => ({ userId: u.id, role: "user" as const });

/** A trace whose client redaction reported `code` (e.g. ner_not_run). */
function traceWithFlag(code: string | null, reply = "answer") {
  const base = makeTrace({ reply });
  const flags = code ? [{ code, severity: "high" as const, message: "NER did not run" }] : [];
  return { ...base, redaction: { ...base.redaction!, risk_flags: flags } };
}

describe("publishing a trace redacted without name detection", () => {
  for (const code of ["ner_not_run", "ner_failed"]) {
    it(`needs acknowledgeNerNotRun for a draft flagged ${code}`, async () => {
      const owner = await createUser(t, "jmarlow");
      const { traceId } = await uploadTrace(t, owner.id, traceWithFlag(code));
      await expect(
        t.services.traces.publish(traceId, as(owner), { acceptCc0: true }),
      ).rejects.toMatchObject({ code: "bad_request", details: { reason: "ner_not_run" } });
      const v = await t.services.traces.publish(traceId, as(owner), {
        acceptCc0: true,
        acknowledgeNerNotRun: true,
      });
      expect(v.trace.status).toBe("published");
    });
  }

  it("doesn't ask when NER ran or was turned off on purpose", async () => {
    const owner = await createUser(t, "jmarlow");
    for (const code of [null, "ner_disabled", "ner_persons"]) {
      const { traceId } = await uploadTrace(t, owner.id, traceWithFlag(code));
      const v = await t.services.traces.publish(traceId, as(owner), { acceptCc0: true });
      expect(v.trace.status, String(code)).toBe("published");
    }
  });

  it("needs it to make a pending update of a published trace public", async () => {
    const owner = await createUser(t, "jmarlow");
    const first = await uploadTrace(t, owner.id, traceWithFlag(null, "first"), {
      key: "sess",
      publish: true,
    });
    await uploadTrace(t, owner.id, traceWithFlag("ner_not_run", "second"), { key: "sess" });
    await expect(
      t.services.traces.publishPendingRevision(first.traceId, as(owner)),
    ).rejects.toMatchObject({ details: { reason: "ner_not_run" } });
    const v = await t.services.traces.publishPendingRevision(first.traceId, as(owner), {
      acknowledgeNerNotRun: true,
    });
    expect(v.trace.status).toBe("published");
    expect(v.trace.pendingRevision).toBeNull();
  });

  it("applies a pending update to a draft without asking (the draft's own publish asks)", async () => {
    const owner = await createUser(t, "jmarlow");
    const first = await uploadTrace(t, owner.id, traceWithFlag(null, "first"), { key: "draft" });
    // A draft re-upload replaces the draft directly; only published traces hold pending updates.
    await uploadTrace(t, owner.id, traceWithFlag("ner_not_run", "second"), { key: "draft" });
    await expect(
      t.services.traces.publish(first.traceId, as(owner), { acceptCc0: true }),
    ).rejects.toMatchObject({ details: { reason: "ner_not_run" } });
  });
});
