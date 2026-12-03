import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { code } from "../src/alerts.js";
import { errorsConfig } from "../src/config.js";
import { alertsSent, events, issues } from "../src/db/schema.js";
import { fingerprint, normalizeFile, normalizeMessage } from "../src/fingerprint.js";
import { errorEvent, type Harness, harness, KEYS, WEBHOOK } from "./helpers.js";

const SECRET = "draft-secret-ghp_0123456789abcdefghijklmnopqrstuvwx";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function allIssues(hh: Harness) {
  return hh.db.select().from(issues).orderBy(issues.id);
}

describe("POST /api/ingest", () => {
  it("requires a configured key, and the key decides the service", async () => {
    h = await harness();
    expect((await h.ingest([errorEvent()], "wrong-key")).status).toBe(401);
    const noAuth = await h.request("/api/ingest", { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    expect((await h.request("/api/ingest")).status).toBe(404);

    const res = await h.ingest([{ ...errorEvent(), service: "gateway" }], KEYS.worker);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 1, dropped: 0 });
    const [issue] = await allIssues(h);
    expect(issue?.service).toBe("worker");
  });

  it("validates the batch, caps its size and drops unknown fields", async () => {
    h = await harness({ ERRORS_INGEST_MAX_BYTES: "2048" });
    const post = (body: string, headers: Record<string, string> = {}) =>
      h!.request("/api/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${KEYS.web}`, ...headers },
        body,
      });
    expect((await post("not json")).status).toBe(400);
    expect((await post(JSON.stringify({ events: [] }))).status).toBe(400);
    const bad = await post(JSON.stringify({ events: [{ level: "error" }] }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { issues: { path: string }[] }).issues[0]?.path).toBe(
      "events.0.message",
    );
    // Over the cap: refused whether or not Content-Length says so.
    const big = JSON.stringify({ events: [{ message: "x".repeat(3000) }] });
    expect((await post(big)).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const streamed = await h.app.handle(
      new Request("https://errors.test/api/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${KEYS.web}` },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(streamed.status).toBe(413);

    const ok = await post(JSON.stringify({ events: [{ message: "m", extra: SECRET }] }));
    expect(ok.status).toBe(202);
    const rows = await h.db.select().from(events);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  it("scrubs messages, stacks, causes and tags again on arrival", async () => {
    h = await harness();
    const ev = errorEvent({ message: `Failed query: select $1\nparams: ${SECRET}` });
    const res = await h.ingest([
      {
        ...ev,
        message: `insert failed: invalid input syntax for type integer: "${SECRET}"`,
        exception: {
          ...ev.exception,
          cause: {
            type: "PostgresError",
            code: "22P02",
            message: `invalid input syntax for type integer: "${SECRET}"`,
            frames: [],
          },
        },
        context: {
          path: `/api/v1/traces?token=${SECRET}`,
          tags: { traceId: "tr_1", params: SECRET, apiKey: SECRET, note: `x\nparams: ${SECRET}` },
        },
      },
    ]);
    expect(res.status).toBe(202);
    const [row] = await h.db.select().from(events);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(row?.exception?.message).toContain("params: [redacted]");
    expect(row?.exception?.stack).toContain("params: [redacted]");
    expect(row?.exception?.cause?.message).toContain('"[redacted]"');
    expect(row?.message).toContain('"[redacted]"');
    expect(row?.context).toMatchObject({
      path: "/api/v1/traces",
      tags: { traceId: "tr_1", note: "x\nparams: [redacted]" },
    });
  });

  it("drops events beyond the per-key token bucket and counts them", async () => {
    h = await harness({ ERRORS_INGEST_BURST: "2", ERRORS_INGEST_RATE_PER_MIN: "60" });
    const res = await h.ingest([errorEvent(), errorEvent(), errorEvent()]);
    expect(await res.json()).toEqual({ accepted: 2, dropped: 1 });
    // Another key has its own bucket.
    expect(await (await h.ingest([errorEvent()], KEYS.worker)).json()).toEqual({
      accepted: 1,
      dropped: 0,
    });
    h.advance(1_000); // one token back
    expect(await (await h.ingest([errorEvent(), errorEvent()])).json()).toEqual({
      accepted: 1,
      dropped: 1,
    });
    expect(h.app.dropped()).toEqual({ web: 2 });
  });
});

describe("grouping", () => {
  it("groups by type and in-app frames, ignoring line numbers and build hashes", () => {
    const a = errorEvent({ line: 10 }) as never;
    const b = errorEvent({ line: 99 }) as never;
    expect(fingerprint("web", a)).toBe(fingerprint("web", b));
    expect(fingerprint("web", a)).not.toBe(fingerprint("worker", a));
    expect(fingerprint("web", a)).not.toBe(fingerprint("web", errorEvent({ fn: "POST" }) as never));
    expect(normalizeFile("/app/apps/web/.next/server/chunks/8123.js")).toBe(
      "apps/web/.next/server/chunks/<chunk>.js",
    );
    expect(normalizeFile("https://traces.host/_next/static/chunks/app-3f2a9c1b7d.js")).toBe(
      "_next/static/chunks/app.js",
    );
    expect(normalizeMessage("trace tr_AbC123xyz not found after 3 tries (0xdeadbeef)")).toBe(
      "trace <id> not found after <n> tries (<hex>)",
    );
    // Without in-app frames the normalized message decides.
    const m1 = { level: "error", message: "user usr_abcdef12 missing" } as never;
    const m2 = { level: "error", message: "user usr_zzzzzz99 missing" } as never;
    expect(fingerprint("web", m1)).toBe(fingerprint("web", m2));
  });

  it("creates an issue per fingerprint and counts events on it", async () => {
    h = await harness();
    await h.ingest([errorEvent({ line: 1 }), errorEvent({ line: 2 })]);
    h.advance(60_000);
    await h.ingest([errorEvent({ release: "def456" }), errorEvent({ fn: "POST" })]);
    const rows = await allIssues(h);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      service: "web",
      type: "TypeError",
      title: "TypeError: boom",
      culprit: "GET (apps/web/.next/server/app/api/v1/traces/route.js)",
      status: "unresolved",
      eventCount: 3,
      lastRelease: "def456",
    });
    expect(rows[0]?.lastSeen.toISOString()).toBe("2026-12-02T12:01:00.000Z");
    expect(rows[0]?.firstSeen.toISOString()).toBe("2026-12-02T12:00:00.000Z");
  });

  it("alerts once for a new issue and once per regression; ignored issues stay quiet", async () => {
    h = await harness();
    await h.ingest([errorEvent(), errorEvent()]);
    await h.app.idle();
    expect(h.calls.map((c) => c.url)).toEqual([WEBHOOK]);
    const body = JSON.parse(h.calls[0]!.body);
    expect(body.content).toBe(body.text);
    expect(body.text).toContain("New error in web (release `abc123`)");
    expect(body.text).toContain("TypeError: boom");
    expect(body.text).toContain("https://errors.test/issues/");
    expect(body.allowed_mentions).toEqual({ parse: [] });

    const [issue] = await allIssues(h);
    await h.db
      .update(issues)
      .set({ status: "resolved", resolvedAt: h.clock.now })
      .where(eq(issues.id, issue!.id));
    await h.ingest([errorEvent({ release: "v2" }), errorEvent({ release: "v2" })]);
    await h.app.idle();
    expect(h.calls).toHaveLength(2);
    expect(JSON.parse(h.calls[1]!.body).text).toContain(
      "Regression (was resolved) in web (release `v2`)",
    );
    const [reopened] = await allIssues(h);
    expect(reopened).toMatchObject({ status: "unresolved", resolvedAt: null, eventCount: 4 });

    await h.db.update(issues).set({ status: "ignored" }).where(eq(issues.id, issue!.id));
    await h.ingest([errorEvent()]);
    await h.app.idle();
    expect(h.calls).toHaveLength(2);
    const [ignored] = await allIssues(h);
    expect(ignored).toMatchObject({ status: "ignored", eventCount: 5 });

    const sent = await h.db.select().from(alertsSent).orderBy(alertsSent.id);
    expect(sent.map((s) => s.kind)).toEqual(["new", "regression"]);
  });

  it("escapes mentions and keeps working when the webhook fails or is unset", async () => {
    h = await harness();
    h.respond = () => new Response("nope", { status: 500 });
    await h.ingest([errorEvent({ message: "@everyone <!channel>" })]);
    await h.app.idle();
    const text = JSON.parse(h.calls[0]!.body).text as string;
    expect(text).not.toContain("@everyone");
    expect(text).not.toContain("<!channel>");
    expect(await h.db.select().from(alertsSent)).toHaveLength(0);
    await h.close();

    h = await harness({ ERRORS_ALERT_WEBHOOK_URL: "" });
    await h.ingest([errorEvent()]);
    await h.app.idle();
    expect(h.calls).toHaveLength(0);
  });

  it("renders reporter text as inline code, so Markdown links can't render", async () => {
    h = await harness();
    await h.ingest([
      errorEvent({
        message: "[Reset your password](https://evil.test/login) `x`\n**now**",
        fn: "[docs](<https://evil.test>)",
        release: "v1`)[x](https://evil.test",
      }),
    ]);
    await h.app.idle();
    const body = JSON.parse(h.calls[0]!.body) as { content: string; text: string };
    expect(body.content).toBe(body.text);
    const lines = body.text.split("\n");
    // Header, title, culprit, link: nothing a reporter sent added a line.
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("New error in web (release `v1')[x](https://evil.test`)");
    expect(lines[1]).toBe("`TypeError: [Reset your password](https://evil.test/login) 'x'`");
    expect(lines[2]).toMatch(/^`\[docs\]\(&lt;https:\/\/evil\.test&gt;\) \(.*\)`$/);
    // Every reporter-controlled field is one backtick-delimited span with none inside.
    for (const line of lines.slice(1, 3)) {
      expect(line.startsWith("`") && line.endsWith("`")).toBe(true);
      expect(line.slice(1, -1)).not.toContain("`");
    }
  });
});

describe("alert limits", () => {
  /** Distinct fingerprints, so each event is a new issue. */
  const fresh = (i: number) => errorEvent({ fn: `fn${i}` });
  const texts = (hh: Harness) => hh.calls.map((c) => JSON.parse(c.body).text as string);

  it("alerts for every new issue while unset (today's behaviour)", async () => {
    h = await harness();
    await h.ingest(Array.from({ length: 12 }, (_, i) => fresh(i)));
    await h.app.idle();
    expect(h.calls).toHaveLength(12);
    expect(h.app.sendAlertSummaries()).toBe(0);
  });

  it("caps alerts per service per hour, then sends one summary of what it skipped", async () => {
    h = await harness({ ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "3" });
    await h.ingest([fresh(1), fresh(2), fresh(3), fresh(4), fresh(5)]);
    // Another service has its own window.
    await h.ingest([fresh(1), fresh(2)], KEYS.worker);
    await h.app.idle();
    expect(texts(h).filter((t) => t.includes("in web"))).toHaveLength(3);
    expect(texts(h).filter((t) => t.includes("in worker"))).toHaveLength(2);
    // Issues still open for skipped alerts.
    expect(await allIssues(h)).toHaveLength(7);

    h.advance(30 * 60_000);
    await h.ingest([fresh(6)]);
    await h.app.idle();
    expect(h.calls).toHaveLength(5);
    expect(h.app.sendAlertSummaries()).toBe(0);

    // The hour is over: the timer (or the next ingest) sends the summary, once.
    h.advance(30 * 60_000);
    expect(h.app.sendAlertSummaries()).toBe(1);
    expect(h.app.sendAlertSummaries()).toBe(0);
    await h.app.idle();
    expect(h.calls).toHaveLength(6);
    const summary = JSON.parse(h.calls[5]!.body);
    expect(summary.text).toBe(
      "Alert cap reached in web: 3 more alerts were skipped between 2026-12-02 12:00 UTC and " +
        "2026-12-02 13:00 UTC (cap 3 per hour)\nhttps://errors.test/?service=web",
    );
    expect(summary.allowed_mentions).toEqual({ parse: [] });

    // A new window: alerts go out again.
    await h.ingest([fresh(7)]);
    await h.app.idle();
    expect(texts(h)[6]).toContain("New error in web");
  });

  it("sends the summary before new alerts when the next ingest closes the window", async () => {
    h = await harness({ ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "1" });
    await h.ingest([fresh(1), fresh(2)]);
    await h.app.idle();
    h.advance(60 * 60_000);
    await h.ingest([fresh(3)]);
    await h.app.idle();
    expect(texts(h).map((t) => t.split(" ").slice(0, 3).join(" "))).toEqual([
      "New error in",
      "Alert cap reached",
      "New error in",
    ]);
    expect(texts(h)[1]).toContain(": 1 more alert was skipped");
  });

  it("counts regressions against the cap too", async () => {
    h = await harness({ ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "1" });
    await h.ingest([fresh(1)]);
    const [issue] = await allIssues(h);
    await h.db.update(issues).set({ status: "resolved" }).where(eq(issues.id, issue!.id));
    await h.ingest([fresh(1)]);
    await h.app.idle();
    expect(h.calls).toHaveLength(1);
    expect((await allIssues(h))[0]?.status).toBe("unresolved");
  });

  it("never alerts for muted services, and never summarises them", async () => {
    h = await harness({
      ERRORS_ALERT_MUTED_SERVICES: " web , web-client",
      ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "1",
    });
    await h.ingest([fresh(1), fresh(2)]);
    await h.ingest([fresh(1)], KEYS.worker);
    await h.app.idle();
    expect(texts(h)).toHaveLength(1);
    expect(texts(h)[0]).toContain("New error in worker");
    expect(await allIssues(h)).toHaveLength(3);
    h.advance(60 * 60_000);
    expect(h.app.sendAlertSummaries()).toBe(0);
  });

  it("validates both settings", () => {
    const problems: string[] = [];
    const config = errorsConfig(
      {
        ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "0",
        ERRORS_ALERT_MUTED_SERVICES: "web-client,Bad Name,web-client",
      },
      problems,
    );
    expect(config.alertMaxPerServicePerHour).toBeNull();
    expect(config.alertMutedServices).toEqual(["web-client"]);
    expect(problems).toEqual([
      "ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: must be a whole number between 1 and 1000000",
      "ERRORS_ALERT_MUTED_SERVICES: each entry is a service name in [a-z0-9-]",
    ]);
    expect(errorsConfig({ ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR: "20" })).toMatchObject({
      alertMaxPerServicePerHour: 20,
      alertMutedServices: [],
    });
  });
});

describe("alert text", () => {
  it("wraps reporter text in one inline-code span", () => {
    expect(code("[a](https://evil.test)\n\t**b**")).toBe("`[a](https://evil.test) **b**`");
    expect(code("``x``")).toBe("`''x''`");
    expect(code("@here <!channel> & co")).toBe("`@\u200bhere &lt;!channel&gt; &amp; co`");
    expect(code(" \n ")).toBe("(empty)");
    expect(code("y".repeat(500))).toBe(`\`${"y".repeat(300)}\``);
  });
});

describe("retention", () => {
  it("keeps everything when unset", async () => {
    h = await harness();
    await h.ingest([errorEvent()]);
    expect(await h.app.runRetention()).toBeNull();
  });

  it("deletes old events and issues left without events", async () => {
    h = await harness({ ERRORS_EVENT_RETENTION_DAYS: "30" });
    await h.ingest([errorEvent({ fn: "old" })]);
    h.advance(20 * 86_400_000);
    await h.ingest([errorEvent({ fn: "both" })]);
    h.advance(15 * 86_400_000);
    await h.ingest([errorEvent({ fn: "both" })]);
    const r = await h.app.runRetention();
    expect(r).toEqual({ events: 1, issues: 1 });
    const rows = await allIssues(h);
    expect(rows.map((i) => i.culprit)).toEqual([
      "both (apps/web/.next/server/app/api/v1/traces/route.js)",
    ]);
    expect(await h.db.select().from(events)).toHaveLength(2);
  });
});

describe("GET /healthz", () => {
  it("answers when the database does", async () => {
    h = await harness();
    const res = await h.request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
