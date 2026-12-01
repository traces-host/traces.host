import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import yauzl from "yauzl";
import {
  CC0_LEGAL_CODE,
  planShards,
  schema,
  shardPath,
  toCollectionDetail,
  toExportJob,
  type UserRow,
} from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

function unzip(buf: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const files = new Map<string, Buffer>();
      zip.on("entry", (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.on("end", () => resolve(files));
      zip.on("error", reject);
      zip.readEntry();
    });
  });
}

let t: TestContext;
let jmarlow: UserRow;
let ada: UserRow;
const as = (u: UserRow) => ({ userId: u.id, role: u.role });

beforeEach(async () => {
  t = await createTestContext();
  jmarlow = await createUser(t, "jmarlow");
  ada = await createUser(t, "ada");
});
afterEach(async () => {
  await t.close();
});

describe("collections", () => {
  it("CRUD, privacy, items, reorder and counts", async () => {
    const pub = await uploadTrace(t, ada.id, makeTrace({ title: "Ada public" }), { publish: true });
    const adaDraft = await uploadTrace(t, ada.id, makeTrace({ title: "Ada draft" }));
    const mine = await uploadTrace(t, jmarlow.id, makeTrace({ title: "Jmarlow draft" }));

    const c = await t.services.collections.create(as(jmarlow), {
      title: "Best Retries!",
      visibility: "private",
    });
    expect(c.collection.id).toMatch(/^c_/);
    expect(c.collection.name).toBe("best-retries");
    await t.services.collections.addItem(c.collection.id, as(jmarlow), pub.traceId, "great");
    await t.services.collections.addItem(c.collection.id, as(jmarlow), mine.traceId);
    await expect(
      t.services.collections.addItem(c.collection.id, as(jmarlow), adaDraft.traceId),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await t.services.collections.addItem(c.collection.id, as(jmarlow), pub.traceId, "still great"); // idempotent

    // private: invisible to others
    await expect(t.services.collections.get(c.collection.id, as(ada))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(t.services.collections.get(c.collection.id, null)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await t.services.collections.listByOwner(jmarlow.id, null)).toHaveLength(0);
    await expect(
      t.services.collections.addItem(c.collection.id, as(ada), pub.traceId),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    const detail = toCollectionDetail(
      await t.services.collections.get(c.collection.id, as(jmarlow)),
    );
    expect(detail.itemCount).toBe(2);
    expect(detail.isOwner).toBe(true);
    expect(detail.items.map((i) => i.trace.title)).toEqual(["Ada public", "Jmarlow draft"]);
    expect(detail.items[0]!.note).toBe("still great");

    await t.services.collections.reorder(c.collection.id, as(jmarlow), [mine.traceId]);
    expect(
      (await t.services.collections.get(c.collection.id, as(jmarlow))).items.map(
        (i) => i.trace.trace.title,
      ),
    ).toEqual(["Jmarlow draft", "Ada public"]);

    // public: others see it, but not the owner's drafts
    await t.services.collections.update(c.collection.id, as(jmarlow), {
      visibility: "public",
      title: "Retries",
    });
    const seen = await t.services.collections.get(c.collection.id, as(ada));
    expect(seen.items.map((i) => i.trace.trace.title)).toEqual(["Ada public"]);
    expect(await t.services.collections.listByOwner(jmarlow.id, null)).toHaveLength(1);

    await t.services.collections.removeItem(c.collection.id, as(jmarlow), mine.traceId);
    // deleting a trace decrements counts of collections holding it
    await t.services.traces.delete(pub.traceId, as(ada));
    const after = await t.services.collections.get(c.collection.id, as(jmarlow));
    expect(after.collection.itemCount).toBe(0);
    await expect(
      t.services.collections.update(c.collection.id, as(ada), { title: "x" }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await t.services.collections.delete(c.collection.id, as(jmarlow));
    await expect(t.services.collections.get(c.collection.id, as(jmarlow))).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("exports", () => {
  it("plans shards so the count is known before naming", () => {
    const items = [5, 5, 5, 12, 1].map((sizeBytes) => ({ sizeBytes }));
    expect(planShards(items, 10).map((s) => s.length)).toEqual([2, 1, 1, 1]);
    expect(planShards([], 10)).toEqual([[]]);
    expect(shardPath(0, 3)).toBe("data/train-00000-of-00003.jsonl");
  });

  it("builds a zip with README/LICENSE/manifest/schema/shards and applies quality filters", async () => {
    await t.close();
    t = await createTestContext({ limits: { exportShardBytes: 3_000 } });
    jmarlow = await createUser(t, "jmarlow");
    ada = await createUser(t, "ada");
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(
        (
          await uploadTrace(t, ada.id, makeTrace({ title: `Trace ${i}`, reasoning: "raw" }), {
            publish: true,
          })
        ).traceId,
      );
    }
    const draft = await uploadTrace(t, jmarlow.id, makeTrace({ title: "Jmarlow draft" }));
    // Downvote trace 0 so the quality filter excludes it.
    const voters = await Promise.all(["d1", "d2"].map((n) => createUser(t, n)));
    for (const v of voters) await t.services.ranking.vote(ids[0]!, v.id, -1);

    const c = await t.services.collections.create(as(jmarlow), {
      title: "Dataset",
      description: "My *best* traces",
    });
    for (const id of [...ids, draft.traceId])
      await t.services.collections.addItem(c.collection.id, as(jmarlow), id);

    const e = await t.services.exports.createExport(as(jmarlow), {
      collectionId: c.collection.id,
      filter: { minQuality: 0.45 },
      format: "canonical",
    });
    expect(e.status).toBe("queued");
    expect(e.excludedCount).toBe(2);
    expect(e.excludedReasons).toEqual({ not_published: 1, quality: 1 });
    await t.drain();

    const job = await t.services.exports.getExportJob(e.id, as(jmarlow));
    expect(job.status).toBe("ready");
    expect(job.traceCount).toBe(3);
    expect(job.excludedCount).toBe(2);
    expect(job.downloadUrl).toContain(`exports/${e.id}.zip`);

    const files = await unzip(await t.blobs.getBytes(`exports/${e.id}.zip`));
    const names = [...files.keys()].sort();
    const shardNames = names.filter((n) => n.startsWith("data/"));
    expect(shardNames.length).toBeGreaterThan(1);
    expect(
      shardNames.every((n) =>
        n.endsWith(`-of-${String(shardNames.length).padStart(5, "0")}.jsonl`),
      ),
    ).toBe(true);
    expect(names).toEqual(
      expect.arrayContaining(["README.md", "LICENSE", "manifest.json", "schema.json"]),
    );

    expect(files.get("LICENSE")!.toString()).toBe(CC0_LEGAL_CODE);
    const readme = files.get("README.md")!.toString();
    expect(readme.startsWith("---\nlicense: cc0-1.0\n")).toBe(true);
    expect(readme).toContain(
      "configs:\n- config_name: default\n  data_files:\n  - split: train\n    path: data/train-*.jsonl",
    );
    expect(readme).toContain("My \\*best\\* traces");
    const schemaJson = JSON.parse(files.get("schema.json")!.toString());
    expect(schemaJson.$schema).toContain("2020-12");

    const manifest = JSON.parse(files.get("manifest.json")!.toString());
    expect(manifest.counts).toMatchObject({ traces: 3, excluded: 2, shards: shardNames.length });
    expect(manifest.source.collection.title).toBe("Dataset");
    expect(manifest.filters).toEqual({ minQuality: 0.45 });
    let lines = 0;
    for (const s of manifest.shards) {
      const body = files.get(s.path)!;
      expect(createHash("sha256").update(body).digest("hex")).toBe(s.sha256);
      expect(body.length).toBe(s.bytes);
      for (const line of body.toString().trim().split("\n").filter(Boolean)) {
        const tr = JSON.parse(line);
        expect(tr.schema).toBe("traces.host/v1");
        expect(ids.slice(1)).toContain(tr.id);
        lines++;
      }
    }
    expect(lines).toBe(3);
    expect(manifest.traces.map((x: { id: string }) => x.id)).toEqual(ids.slice(1));

    // Same content → cached export reused.
    const again = await t.services.exports.createExport(as(jmarlow), {
      collectionId: c.collection.id,
      filter: { minQuality: 0.45 },
    });
    expect(again.id).toBe(e.id);

    // Deleting a contained trace invalidates the cached zip.
    await t.services.traces.delete(ids[1]!, as(ada));
    const invalidated = toExportJob(
      (await t.services.exports.getExport(e.id, as(jmarlow))).export,
      null,
    );
    expect(invalidated.status).toBe("expired");
    expect(t.blobs.keys().some((k) => k.startsWith("exports/"))).toBe(false);
  });

  it("replaces placeholders with synthetic values unless placeholders are requested", async () => {
    const trace = {
      ...makeTrace({ title: "Mail", prompt: "Ask [REDACTED_PERSON_1] at [REDACTED_EMAIL_1]" }),
      redaction: {
        redactor_version: "redact@0.2.0",
        counts: { person: 1, email: 1 },
        passes: [],
        shapes: {
          "[REDACTED_PERSON_1]": { kind: "name", entity: "person", tokens: 2, case: "title" },
          "[REDACTED_EMAIL_1]": { kind: "email", local: "first.last", domain: "public" },
        },
      },
    };
    const { traceId } = await uploadTrace(t, ada.id, trace, { publish: true });
    const c = await t.services.collections.create(as(jmarlow), { title: "Mail set" });
    await t.services.collections.addItem(c.collection.id, as(jmarlow), traceId);

    const build = async (replacements?: "surrogates" | "placeholders") => {
      const e = await t.services.exports.createExport(as(jmarlow), {
        collectionId: c.collection.id,
        format: "openai-chat",
        ...(replacements ? { replacements } : {}),
      });
      await t.drain();
      const files = await unzip(await t.blobs.getBytes(`exports/${e.id}.zip`));
      const manifest = JSON.parse(files.get("manifest.json")!.toString());
      const line = JSON.parse(files.get(manifest.shards[0].path)!.toString().trim());
      return { e, manifest, line, readme: files.get("README.md")!.toString() };
    };

    const syn = await build();
    expect(toExportJob(syn.e, null).replacements).toBe("surrogates");
    expect(syn.manifest).toMatchObject({
      replacements: "surrogates",
      surrogateVersion: "surrogates@1",
    });
    expect(syn.readme).toContain("**synthetic** value");
    const text = syn.line.messages[0].content as string;
    expect(text).toMatch(
      /^Ask [A-Z][a-z]+ [A-Z][a-z]+ at [a-z]+\.[a-z]+@example\.(?:com|org|net)$/,
    );
    expect(syn.line.surrogates.map["[REDACTED_PERSON_1]"]).toBe(text.split(" at ")[0]!.slice(4));

    const ph = await build("placeholders");
    expect(ph.e.id).not.toBe(syn.e.id);
    expect(ph.manifest.replacements).toBe("placeholders");
    expect(ph.manifest.surrogateVersion).toBeUndefined();
    expect(ph.readme).toContain("typed placeholders");
    expect(ph.line.messages[0].content).toBe("Ask [REDACTED_PERSON_1] at [REDACTED_EMAIL_1]");
    expect(ph.line.surrogates).toBeUndefined();
  });

  it("openai-chat filter exports without reasoning; private-collection exports are restricted", async () => {
    for (let i = 0; i < 2; i++) {
      await uploadTrace(
        t,
        ada.id,
        makeTrace({ title: `Rust ${i}`, agent: "codex", reasoning: "raw" }),
        {
          publish: true,
          agent: "codex",
        },
      );
    }
    await uploadTrace(t, ada.id, makeTrace({ title: "Other" }), { publish: true });
    const e = await t.services.exports.createExport(as(jmarlow), {
      filter: { agent: ["codex"] },
      format: "openai-chat",
      includeReasoning: false,
    });
    await t.drain();
    const job = await t.services.exports.getExportJob(e.id, null);
    expect(job.status).toBe("ready");
    expect(job.traceCount).toBe(2);
    const files = await unzip(await t.blobs.getBytes(`exports/${e.id}.zip`));
    const shard = files.get("data/train-00000-of-00001.jsonl")!.toString().trim().split("\n");
    expect(shard).toHaveLength(2);
    const rec = JSON.parse(shard[0]!);
    expect(rec.messages[0].role).toBe("user");
    expect(JSON.stringify(rec)).not.toContain("reasoning_content");
    expect(JSON.parse(files.get("manifest.json")!.toString()).source).toEqual({ type: "filter" });

    // Private collection
    const tr = await uploadTrace(t, ada.id, makeTrace({ title: "x" }), { publish: true });
    const c = await t.services.collections.create(as(jmarlow), {
      title: "Secret",
      visibility: "private",
    });
    await t.services.collections.addItem(c.collection.id, as(jmarlow), tr.traceId);
    await expect(
      t.services.exports.createExport(as(ada), { collectionId: c.collection.id }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    const pe = await t.services.exports.createExport(as(jmarlow), {
      collectionId: c.collection.id,
    });
    expect(pe.restricted).toBe(true);
    await expect(t.services.exports.getExport(pe.id, as(ada))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(t.services.exports.getExport(pe.id, null)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("enforces export limits and rejects empty exports", async () => {
    await t.close();
    t = await createTestContext({ limits: { exportMaxTraces: 2 } });
    jmarlow = await createUser(t, "jmarlow");
    ada = await createUser(t, "ada");
    for (let i = 0; i < 3; i++)
      await uploadTrace(t, ada.id, makeTrace({ title: `T${i}` }), { publish: true });
    await expect(
      t.services.exports.createExport(as(jmarlow), { filter: {} }),
    ).rejects.toMatchObject({
      code: "payload_too_large",
    });
    await expect(
      t.services.exports.createExport(as(jmarlow), { filter: { agent: ["pi"] } }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    await expect(t.services.exports.createExport(null, { filter: {} })).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it("skips traces unpublished between snapshot and build", async () => {
    const a = await uploadTrace(t, ada.id, makeTrace({ title: "A" }), { publish: true });
    const b = await uploadTrace(t, ada.id, makeTrace({ title: "B" }), { publish: true });
    const c = await t.services.collections.create(as(jmarlow), { title: "C" });
    await t.services.collections.addItem(c.collection.id, as(jmarlow), a.traceId);
    await t.services.collections.addItem(c.collection.id, as(jmarlow), b.traceId);
    const e = await t.services.exports.createExport(as(jmarlow), { collectionId: c.collection.id });
    // Simulate a race: B becomes unavailable without going through the service (no invalidation).
    await t.db
      .update(schema.traces)
      .set({ status: "draft" })
      .where(eq(schema.traces.id, b.traceId));
    await t.drain();
    const job = await t.services.exports.getExportJob(e.id, as(jmarlow));
    expect(job).toMatchObject({ status: "ready", traceCount: 1, excludedCount: 1 });
  });

  it("deletes a collection's exports, which copy its text, with the collection", async () => {
    const a = await uploadTrace(t, ada.id, makeTrace({ title: "A" }), { publish: true });
    const c = await t.services.collections.create(as(jmarlow), { title: "Gone soon" });
    await t.services.collections.addItem(c.collection.id, as(jmarlow), a.traceId);
    const mine = await t.services.exports.createExport(as(jmarlow), {
      collectionId: c.collection.id,
    });
    const theirs = await t.services.exports.createExport(as(ada), {
      collectionId: c.collection.id,
    });
    const other = await t.services.exports.createExport(as(ada), { filter: {} });
    await t.drain();
    const zips = () => t.blobs.keys().filter((k) => k.startsWith("exports/"));
    const rows = await t.db.select().from(schema.exportsTable);
    const otherZip = rows.find((r) => r.id === other.id)!.blobKey;
    expect(otherZip).toBeTruthy();
    expect(zips().length).toBeGreaterThan(1);

    await t.services.collections.delete(c.collection.id, as(jmarlow));
    const left = await t.db.select({ id: schema.exportsTable.id }).from(schema.exportsTable);
    expect(left.map((r) => r.id)).toEqual([other.id]);
    expect(zips()).toEqual([otherZip]);
    await expect(t.services.exports.getExport(mine.id, null)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(t.services.exports.getExport(theirs.id, as(ada))).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
