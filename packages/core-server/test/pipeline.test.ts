import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { applyManualRedactions } from "@traces-host/redact";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER, schema, toTraceDetail } from "../src/index.js";
import { blobKeys } from "../src/storage/blob-store.js";
import {
  createTestContext,
  createUser,
  gzipTrace,
  makeTrace,
  revisionBlobKey,
  sourceKey,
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

describe("schema", () => {
  it("migrates with extensions and every table", async () => {
    const r = await t.pg.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by 1",
    );
    expect(r.rows.map((x) => x.table_name)).toEqual(
      expect.arrayContaining([
        "users",
        "traces",
        "trace_revisions",
        "trace_search_chunks",
        "trace_votes",
        "collections",
        "collection_items",
        "exports",
        "export_traces",
        "reports",
        "reputation_events",
        "audit_log",
        "uploads",
        "rate_limits",
      ]),
    );
    const ext = await t.pg.query<{ extname: string }>("select extname from pg_extension");
    expect(ext.rows.map((e) => e.extname)).toEqual(expect.arrayContaining(["pg_trgm", "unaccent"]));
    const idx = await t.pg.query<{ indexdef: string }>(
      "select indexdef from pg_indexes where indexname = 'traces_title_trgm'",
    );
    expect(idx.rows[0]?.indexdef).toContain("gin_trgm_ops");
  });

  // Migration lint (docs/plans/BETA_READINESS_PLAN.md C6, docs/MIGRATIONS.md).
  const journal = (
    JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf8")) as {
      entries: { idx: number; when: number; tag: string }[];
    }
  ).entries;

  it("journal: idx runs 0..n-1 and `when` strictly increases", () => {
    // Drizzle skips an entry whose `when` is older than the last applied one, silently.
    expect(journal.map((e) => e.idx)).toEqual(journal.map((_, i) => i));
    for (let i = 1; i < journal.length; i++) {
      const [prev, cur] = [journal[i - 1], journal[i]];
      expect(
        cur && prev && cur.when > prev.when,
        `${cur?.tag} (when ${cur?.when}) must be newer than ${prev?.tag} (when ${prev?.when}); ` +
          "regenerate it on top of main",
      ).toBe(true);
    }
  });

  it("journal: tags match the migration files", () => {
    const files = readdirSync(MIGRATIONS_FOLDER)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.slice(0, -4))
      .sort();
    expect(journal.map((e) => e.tag).sort()).toEqual(files);
    for (const e of journal)
      expect(e.tag).toMatch(new RegExp(`^${String(e.idx).padStart(4, "0")}_`));
  });

  it("migrations after 0009 contain no destructive statement without `-- contract:`", () => {
    const offenders = journal
      .filter((e) => e.idx > LAST_GRANDFATHERED_MIGRATION)
      .map((e) => ({
        tag: e.tag,
        sql: readFileSync(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), "utf8"),
      }))
      .filter(({ sql }) => !hasContractMarker(sql))
      .flatMap(({ tag, sql }) => destructiveStatements(sql).map((s) => `${tag}: ${s}`));
    expect(offenders, "add `-- contract: <reason>` once the code no longer uses it").toEqual([]);
  });

  it("migration lint catches each destructive form and honours the contract marker", () => {
    const flagged = [
      'ALTER TABLE "users" DROP COLUMN "bio";',
      "drop table old_things;",
      'ALTER TABLE "users" RENAME COLUMN "a" TO "b";',
      'ALTER TABLE "users" RENAME TO "people";',
      'ALTER TABLE "users" ALTER COLUMN "age" TYPE bigint;',
      'ALTER TABLE "users" ALTER COLUMN "age" SET DATA TYPE bigint;',
      'ALTER TABLE "users" ALTER COLUMN "email" SET NOT NULL;',
      "TRUNCATE rate_limits;",
    ];
    for (const sql of flagged) expect(destructiveStatements(sql), sql).toHaveLength(1);
    const allowed = [
      'ALTER TABLE "users" ADD COLUMN "bio" text;',
      'CREATE INDEX IF NOT EXISTS "x" ON "users" ("dropped_at");',
      "-- DROP TABLE mentioned in a comment only",
      'ALTER TABLE "users" ALTER COLUMN "bio" DROP NOT NULL;',
    ];
    for (const sql of allowed) expect(destructiveStatements(sql), sql).toEqual([]);
    expect(hasContractMarker("-- contract: users.bio unused since 0.4.0\nALTER TABLE ...")).toBe(
      true,
    );
    expect(hasContractMarker("-- contract:\nALTER TABLE ...")).toBe(false);
    expect(hasContractMarker("ALTER TABLE ...")).toBe(false);
  });
});

/** 0000–0009 predate the lint; 0005 and 0009 drop columns. */
const LAST_GRANDFATHERED_MIGRATION = 9;

const DESTRUCTIVE = [
  /\bDROP\s+COLUMN\b/i,
  /\bDROP\s+TABLE\b/i,
  /\bRENAME\b/i,
  /\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+NOT\s+NULL\b/i,
  /\bTRUNCATE\b/i,
];

/** Statements (comments stripped) matching a destructive form. */
function destructiveStatements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, "")
    .split(/;|--> statement-breakpoint/)
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter((s) => DESTRUCTIVE.some((re) => re.test(s)));
}

function hasContractMarker(sql: string): boolean {
  return /^\s*--\s*contract:[ \t]*\S/im.test(sql);
}

describe("upload pipeline", () => {
  it("upload → complete → process → draft → publish", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const trace = makeTrace({ title: "Fix flaky retry", reasoning: "summary", toolCalls: 3 });
    const { body, sha256 } = gzipTrace(trace);
    const res = await t.services.uploads.createUpload(
      jmarlow.id,
      {
        agent: "claude-code",
        sourceKeyHash: sourceKey("s1"),
        sizeBytes: body.length,
        sha256,
        publish: false,
      },
      { clientVersion: "cli/0.1.0", redactorVersion: "redact@0.1.0" },
    );
    expect(res.traceId).toMatch(/^t_[0-9A-Za-z]{12}$/);
    expect(res.isUpdate).toBe(false);
    expect(res.putUrl).toContain(`incoming/${res.uploadId}.json.gz`);
    expect(res.putHeaders["content-length"]).toBe(String(body.length));
    expect(res.putHeaders["x-amz-checksum-sha256"]).toBe(
      Buffer.from(sha256, "hex").toString("base64"),
    );

    await expect(t.services.uploads.completeUpload(jmarlow.id, res.uploadId)).rejects.toMatchObject(
      {
        code: "bad_request",
      },
    );
    await t.blobs.put(blobKeys.incoming(res.uploadId), body);
    const done = await t.services.uploads.completeUpload(jmarlow.id, res.uploadId);
    expect(done.status).toBe("processing");
    expect(t.queue.jobs.map((j) => j.name)).toEqual(["trace.process"]);
    await t.drain();

    const viewer = { userId: jmarlow.id, role: "user" as const };
    const view = await t.services.traces.get(res.traceId, viewer);
    expect(view.trace.status).toBe("draft");
    expect(view.trace.revision).toBe(1);
    expect(view.trace.toolCallCount).toBe(3);
    expect(view.trace.hasSummaryReasoning).toBe(true);
    expect(view.trace.hasRawReasoning).toBe(false);
    expect(view.trace.totalTokens).toBe(1200);
    expect(view.trace.languages).toEqual(["typescript"]);
    expect(view.trace.redactorPasses).toEqual(["redact@0.1.0 (client)"]);
    expect(view.trace.redactorVersionServer).toBeNull();
    expect(view.trace.riskFlags).toEqual([
      { code: "ner_persons", severity: "warn", message: "NER found 1 person name" },
    ]);
    expect(view.trace.quality).toBeCloseTo(0.5);
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, res.traceId, 1)]); // incoming deleted

    const content = await t.services.traces.getContent(res.traceId, viewer);
    expect(content.id).toBe(res.traceId);
    expect(content.title).toBe("Fix flaky retry");

    const chunks = await t.db
      .select()
      .from(schema.traceSearchChunks)
      .where(eq(schema.traceSearchChunks.traceId, res.traceId));
    expect(chunks.map((c) => c.kind).sort()).toEqual(["assistant", "prompt"]);

    // Anonymous users cannot see drafts.
    await expect(t.services.traces.get(res.traceId, null)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      t.services.traces.publish(res.traceId, viewer, { acceptCc0: false }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    const pub = await t.services.traces.publish(res.traceId, viewer, { acceptCc0: true });
    expect(pub.trace.status).toBe("published");
    expect(pub.trace.publishedAt?.toISOString()).toBe(t.clock.now().toISOString());
    const anon = toTraceDetail(await t.services.traces.get(res.traceId, null));
    expect(anon.isOwner).toBe(false);
    expect(anon.status).toBe("published");
  });

  it("--publish publishes directly", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const view = await t.services.traces.get(r.traceId, null);
    expect(view.trace.status).toBe("published");
    expect(view.trace.topScore).toBeCloseTo(0.5); // 0.5 · log2(2)
  });

  it("stores the client's redaction as-is: no server pass, client risk flags kept", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const base = makeTrace({ title: "Key", prompt: "my key is AKIAIOSFODNN7EXAMPLE" });
    const flags = [
      { code: "read_sensitive_file", severity: "high" as const, message: "Output removed: .env" },
    ];
    const r = await uploadTrace(
      t,
      jmarlow.id,
      { ...base, redaction: { ...base.redaction!, counts: { secret: 3 }, risk_flags: flags } },
      { publish: true },
    );
    const viewer = { userId: jmarlow.id, role: "user" as const };
    const v = await t.services.traces.get(r.traceId, viewer);
    // High-severity client flags were shown in the CLI before upload; they don't hold publication.
    expect(v.trace.status).toBe("published");
    expect(v.trace.blocked).toBe(false);
    expect(v.trace.redactionCounts).toEqual({ secret: 3 });
    expect(v.trace.riskFlags).toEqual(flags);
    const content = await t.services.traces.getContent(r.traceId, viewer);
    expect(JSON.stringify(content)).toContain("AKIAIOSFODNN7EXAMPLE");
    expect(content.redaction?.risk_flags).toEqual(flags);
  });

  it("accepts summaries from older CLIs without risk flags", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const base = makeTrace();
    const { risk_flags: _, ...legacy } = base.redaction!;
    const r = await uploadTrace(t, jmarlow.id, { ...base, redaction: legacy });
    const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.status).toBe("draft");
    expect(v.trace.riskFlags).toEqual([]);
  });

  it("rejects traces without a client redaction summary", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(
      t,
      jmarlow.id,
      { ...makeTrace(), redaction: null },
      { publish: true },
    );
    const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.status).toBe("failed");
    expect(v.trace.lastError).toMatch(/no redaction summary/);
    expect(t.blobs.keys()).toEqual([]);
  });

  it("rejects traces whose own redactor version is below the minimum, whatever the header says", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const withVersion = (v: string) => {
      const base = makeTrace();
      return { ...base, redaction: { ...base.redaction!, redactor_version: v } };
    };
    // makeTrace's redactor is redact@0.1.0.
    const old = await uploadTrace(t, jmarlow.id, makeTrace(), {
      publish: true,
      minRedactorVersion: "0.2.0",
    });
    const oldView = await t.services.traces.get(old.traceId, { userId: jmarlow.id, role: "user" });
    expect(oldView.trace.status).toBe("failed");
    expect(oldView.trace.lastError).toMatch(
      /redact@0\.1\.0, older than the minimum redact@0\.2\.0/,
    );

    for (const forged of ["mock", "manual", "redact@", "cli/9.9.9", "redact@9.9"]) {
      const r = await uploadTrace(t, jmarlow.id, withVersion(forged), {
        minRedactorVersion: "0.2.0",
      });
      const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
      expect(v.trace.status, forged).toBe("failed");
      expect(v.trace.lastError, forged).toMatch(/not redacted by a recognised traces redactor/);
    }

    for (const ok of ["redact@0.2.0", "redact@0.3.0", "redact@1.0.0-beta.1"]) {
      const r = await uploadTrace(t, jmarlow.id, withVersion(ok), { minRedactorVersion: "0.2.0" });
      const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
      expect(v.trace.status, ok).toBe("draft");
    }

    // No minimum (jobs queued before the check, or MIN_REDACTOR_VERSION unset): unchanged.
    for (const min of [undefined, "0.0.0"]) {
      const r = await uploadTrace(t, jmarlow.id, withVersion("mock"), { minRedactorVersion: min });
      const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
      expect(v.trace.status).toBe("draft");
    }
  });

  it("completeUpload carries the minimum redactor version in the processing job", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const { body, sha256 } = gzipTrace(makeTrace());
    const up = await t.services.uploads.createUpload(jmarlow.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("claude-code:min"),
      sizeBytes: body.length,
      sha256,
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(up.uploadId), body);
    await t.services.uploads.completeUpload(jmarlow.id, up.uploadId, {
      minRedactorVersion: "0.3.0",
    });
    expect(t.queue.take("trace.process").map((j) => j.data)).toEqual([
      { uploadId: up.uploadId, minRedactorVersion: "0.3.0" },
    ]);
  });

  it("re-uploading the same session with publish: true replaces the live revision", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const first = await uploadTrace(t, jmarlow.id, makeTrace({ reply: "first" }), {
      key: "sess",
      publish: true,
    });
    const oldKey = await revisionBlobKey(t, first.traceId, 1);
    expect(t.blobs.keys()).toContain(oldKey);
    // Without publish: true this would become a pending revision (see revisions.test.ts).
    const second = await uploadTrace(t, jmarlow.id, makeTrace({ reply: "second version" }), {
      key: "sess",
      publish: true,
    });
    expect(second.traceId).toBe(first.traceId);
    expect(second.isUpdate).toBe(true);
    const v = await t.services.traces.get(first.traceId, null);
    expect(v.trace.revision).toBe(2);
    expect(v.trace.status).toBe("published"); // stays published
    const revs = await t.db
      .select()
      .from(schema.traceRevisions)
      .where(eq(schema.traceRevisions.traceId, first.traceId));
    expect(revs).toHaveLength(2);
    expect(revs.find((r) => r.revision === 1)?.supersededAt).not.toBeNull();
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, first.traceId, 2)]);
    const content = await t.services.traces.getContent(first.traceId, null);
    expect(JSON.stringify(content)).toContain("second version");
  });

  it("a redelivered processing job that loses the race leaves the live blob alone", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const { body, sha256 } = gzipTrace(makeTrace({ reply: "only version" }));
    const up = await t.services.uploads.createUpload(jmarlow.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("twice"),
      sizeBytes: body.length,
      sha256,
      publish: true,
    });
    await t.blobs.put(blobKeys.incoming(up.uploadId), body);
    await t.db
      .update(schema.uploads)
      .set({ status: "processing" })
      .where(eq(schema.uploads.id, up.uploadId));

    // Hold both runs after their revision blob write, so both have seen the upload in
    // `processing` and picked revision 1 before either commits. Then one commits and the other
    // finds the upload already processed and drops what it wrote.
    const put = t.blobs.put.bind(t.blobs);
    let written = 0;
    let release = () => {};
    const bothWritten = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.blobs.put = async (key, body, opts) => {
      await put(key, body, opts);
      if (!key.startsWith("traces/")) return;
      if (++written === 2) release();
      await bothWritten;
    };
    const outcomes = await Promise.all([
      t.services.processing.processTrace(up.uploadId),
      t.services.processing.processTrace(up.uploadId),
    ]);
    expect(outcomes.map((o) => o.result).sort()).toEqual(["processed", "skipped"]);

    const live = await revisionBlobKey(t, up.traceId, 1);
    expect(t.blobs.keys()).toEqual([live]);
    const content = await t.services.traces.getContent(up.traceId, null);
    expect(JSON.stringify(content)).toContain("only version");
  });

  it("rejects decompression bombs", async () => {
    await t.close();
    t = await createTestContext({ limits: { maxDecompressedBytes: 64 * 1024 } });
    const jmarlow = await createUser(t, "jmarlow");
    const bomb = gzipSync(Buffer.alloc(10 * 1024 * 1024, 0x20)); // 10 MB of spaces, ~10 KB gzipped
    const r = await uploadTrace(t, jmarlow.id, null, { corruptBody: bomb });
    const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.status).toBe("failed");
    expect(v.trace.lastError).toMatch(/exceeds 65536 bytes/);
    expect(t.blobs.keys()).toEqual([]);
  });

  it("stores the revision's hash and size of the raw JSON bytes (§C5)", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, jmarlow.id, makeTrace({ prompt: "naïve café ☕" }));
    const [row] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, r.traceId));
    const gz = await t.blobs.getBytes(row!.blobKey!);
    const raw = gunzipSync(gz);
    expect(row!.contentSha256).toBe(createHash("sha256").update(raw).digest("hex"));
    expect(row!.sizeBytes).toBe(raw.length);
    expect(row!.compressedBytes).toBe(gz.length);
    expect(JSON.parse(raw.toString("utf8")).id).toBe(r.traceId);
  });

  it("fails a body that isn't JSON", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, jmarlow.id, null, { corruptBody: gzipSync("{not json") });
    const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.status).toBe("failed");
    expect(v.trace.lastError).toBe("Body is not valid JSON");
  });

  it("fails invalid traces with a readable error", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, jmarlow.id, { schema: "nope" });
    const v = await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.status).toBe("failed");
    expect(v.trace.lastError).toMatch(/Invalid traces.host\/v1 trace/);
  });

  it("enforces the minimum content gate and size limits", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const empty = {
      ...makeTrace(),
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    const r = await uploadTrace(t, jmarlow.id, empty);
    expect(
      (await t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" })).trace
        .lastError,
    ).toMatch(/at least one user message and one assistant/);
    await expect(
      t.services.uploads.createUpload(jmarlow.id, {
        agent: "codex",
        sourceKeyHash: sourceKey("big"),
        sizeBytes: 51 * 1024 * 1024,
        sha256: sourceKey("x"),
        publish: false,
      }),
    ).rejects.toMatchObject({ code: "payload_too_large" });
  });

  it("detects checksum mismatches", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const { body } = gzipTrace(makeTrace());
    const res = await t.services.uploads.createUpload(jmarlow.id, {
      agent: "claude-code",
      sourceKeyHash: sourceKey("cs"),
      sizeBytes: body.length,
      sha256: sourceKey("wrong"),
      publish: false,
    });
    await t.blobs.put(blobKeys.incoming(res.uploadId), body);
    await t.services.uploads.completeUpload(jmarlow.id, res.uploadId);
    await t.drain();
    const v = await t.services.traces.get(res.traceId, { userId: jmarlow.id, role: "user" });
    expect(v.trace.lastError).toMatch(/sha256/);
  });

  it("manual redaction creates a new revision and reindexes", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const viewer = { userId: jmarlow.id, role: "user" as const };
    const r = await uploadTrace(
      t,
      jmarlow.id,
      makeTrace({ title: "Zebra", prompt: "Ask Jane Doe about the zebra migration" }),
    );
    const v = await t.services.traces.update(r.traceId, viewer, {
      redactStrings: ["Jane Doe"],
      tags: ["Go", "go"],
    });
    expect(v.trace.revision).toBe(2);
    expect(v.trace.tags).toEqual(["go"]);
    expect(v.trace.redactionCounts.manual).toBe(1);
    const content = await t.services.traces.getContent(r.traceId, viewer);
    expect(JSON.stringify(content)).not.toContain("Jane Doe");
    expect(t.blobs.keys()).toEqual([await revisionBlobKey(t, r.traceId, 2)]);
    const chunks = await t.db
      .select()
      .from(schema.traceSearchChunks)
      .where(eq(schema.traceSearchChunks.traceId, r.traceId));
    expect(chunks.some((c) => c.content.includes("Jane"))).toBe(false);

    const titled = await t.services.traces.update(r.traceId, viewer, { title: "Zebra migration" });
    expect(titled.trace.revision).toBe(3);
    expect((await t.services.traces.getContent(r.traceId, viewer)).title).toBe("Zebra migration");
    const desc = await t.services.traces.update(r.traceId, viewer, { description: "notes" });
    expect(desc.trace.revision).toBe(3);
    expect(desc.trace.description).toBe("notes");
  });

  it("counts each manual redaction once with the real redactor", async () => {
    t.redact.applyManualRedactions = applyManualRedactions;
    const jmarlow = await createUser(t, "jmarlow");
    const viewer = { userId: jmarlow.id, role: "user" as const };
    const r = await uploadTrace(
      t,
      jmarlow.id,
      makeTrace({ title: "Zebra", prompt: "Ask Jane Doe and Max Roe about the zebra migration" }),
    );
    const first = await t.services.traces.update(r.traceId, viewer, {
      redactStrings: ["Jane Doe"],
    });
    expect(first.trace.redactionCounts.manual).toBe(1);
    expect((await t.services.traces.getContent(r.traceId, viewer)).redaction?.counts.manual).toBe(
      1,
    );

    const second = await t.services.traces.update(r.traceId, viewer, {
      redactStrings: ["Max Roe"],
    });
    expect(second.trace.redactionCounts.manual).toBe(2);
    const content = await t.services.traces.getContent(r.traceId, viewer);
    expect(content.redaction?.counts.manual).toBe(2);
    expect(JSON.stringify(content)).toContain("[REDACTED_MANUAL_2]");
  });

  it("downloads canonical and cached openai-chat conversions", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const r = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const raw = { replacements: "placeholders" as const };
    const c = await t.services.traces.download(r.traceId, null, "canonical", raw);
    expect(c.url).toContain(await revisionBlobKey(t, r.traceId, 1));
    expect(c.filename).toBe(`${r.traceId}.json.gz`);
    const o = await t.services.traces.download(r.traceId, null, "openai-chat", raw);
    expect(o.filename).toBe(`${r.traceId}.openai-chat.json.gz`);
    expect(t.blobs.keys()).toContain(blobKeys.traceConverted(r.traceId, 1, "openai-chat"));
    expect((await t.services.traces.get(r.traceId, null)).trace.downloadCount).toBe(2);
  });

  it("downloads synthetic replacements by default, cached per revision and invalidated by edits", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const viewer = { userId: jmarlow.id, role: "user" as const };
    const base = makeTrace({
      prompt: "Email [REDACTED_EMAIL_1] about Apollo; key [REDACTED_SECRET_X_1]",
    });
    const shapes = {
      "[REDACTED_EMAIL_1]": { kind: "email", local: "first.last", domain: "public" },
      "[REDACTED_SECRET_X_1]": { kind: "token", prefix: "ghp_", length: 40, charset: "b62" },
    };
    const trace = {
      ...base,
      redaction: {
        redactor_version: "redact@0.2.0",
        counts: { email: 1, secret: 1 },
        passes: [],
        shapes,
      },
    };
    const r = await uploadTrace(t, jmarlow.id, trace, { publish: true });
    const read = async (key: string) =>
      JSON.parse(gunzipSync(await t.blobs.getBytes(key)).toString("utf8"));

    // The stored canonical trace keeps placeholders (and the validated shapes).
    const stored = await read(await revisionBlobKey(t, r.traceId, 1));
    expect(JSON.stringify(stored.messages)).toContain("[REDACTED_EMAIL_1]");
    expect(stored.redaction.shapes).toEqual(shapes);

    const d = await t.services.traces.download(r.traceId, null, "canonical");
    const key = blobKeys.traceConverted(r.traceId, 1, "canonical-surrogates");
    expect(d.url).toContain(key);
    const out = await read(key);
    const prompt = out.messages[0].content[0].text as string;
    expect(prompt).toMatch(
      /^Email [a-z]+\.[a-z]+@example\.(?:com|org|net) about Apollo; key ghp_[A-Za-z0-9]{36}$/,
    );
    expect(out.redaction.surrogates.version).toBe("surrogates@1");
    expect(Object.keys(out.redaction.surrogates.map).sort()).toEqual(Object.keys(shapes).sort());

    // Deterministic per trace id: a rebuilt cache is byte-identical.
    const first = await t.blobs.getBytes(key);
    await t.blobs.delete(key);
    await t.services.traces.download(r.traceId, null, "canonical");
    expect(gunzipSync(await t.blobs.getBytes(key)).equals(gunzipSync(first))).toBe(true);

    await t.services.traces.download(r.traceId, null, "openai-chat", { includeReasoning: false });
    const chatKey = blobKeys.traceConverted(r.traceId, 1, "openai-chat-noreasoning-surrogates");
    const chat = await read(chatKey);
    expect(chat.messages[0].content).toBe(prompt);
    expect(chat.surrogates.map).toEqual(out.redaction.surrogates.map);

    // A manual redaction creates revision 2 and deletes every cached variant of revision 1.
    await t.services.traces.update(r.traceId, viewer, { redactStrings: ["Apollo"] });
    expect(t.blobs.keys()).not.toContain(key);
    expect(t.blobs.keys()).not.toContain(chatKey);
  });

  it("delete removes rows, blobs and cascades", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const viewer = { userId: jmarlow.id, role: "user" as const };
    const r = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    const other = await createUser(t, "mallory");
    await expect(
      t.services.traces.delete(r.traceId, { userId: other.id, role: "user" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await t.services.traces.delete(r.traceId, viewer);
    await expect(t.services.traces.get(r.traceId, viewer)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(t.blobs.keys()).toEqual([]);
    expect(await t.db.select().from(schema.traceSearchChunks)).toHaveLength(0);
  });

  it("visibility: removed traces 404 for owners, admins can still see them", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const admin = await createUser(t, "root", { admin: true });
    const r = await uploadTrace(t, jmarlow.id, makeTrace(), { publish: true });
    await t.services.moderation.remove(r.traceId, { userId: admin.id, role: "admin" }, "other");
    await expect(
      t.services.traces.get(r.traceId, { userId: jmarlow.id, role: "user" }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    expect(
      (await t.services.traces.get(r.traceId, { userId: admin.id, role: "admin" })).trace.status,
    ).toBe("removed");
    // A removed trace cannot be re-uploaded.
    await expect(
      t.services.uploads.createUpload(jmarlow.id, {
        agent: "claude-code",
        sourceKeyHash: (await t.services.traces.get(r.traceId, { userId: admin.id, role: "admin" }))
          .trace.sourceKeyHash,
        sizeBytes: 10,
        sha256: sourceKey("x"),
        publish: false,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("lists a user's traces with privacy and cursors", async () => {
    const jmarlow = await createUser(t, "jmarlow");
    const viewer = { userId: jmarlow.id, role: "user" as const };
    for (let i = 0; i < 3; i++) {
      await uploadTrace(t, jmarlow.id, makeTrace({ title: `T${i}` }), { publish: i !== 1 });
      t.clock.advance(1000);
    }
    const mine = await t.services.traces.listByOwner(jmarlow.id, viewer, { limit: 2 });
    expect(mine.items.map((i) => i.trace.title)).toEqual(["T2", "T1"]);
    const next = await t.services.traces.listByOwner(jmarlow.id, viewer, {
      limit: 2,
      cursor: mine.nextCursor!,
    });
    expect(next.items.map((i) => i.trace.title)).toEqual(["T0"]);
    expect(next.nextCursor).toBeNull();
    const pub = await t.services.traces.listByOwner(jmarlow.id, null);
    expect(pub.items.map((i) => i.trace.title)).toEqual(["T2", "T0"]);
  });
});
