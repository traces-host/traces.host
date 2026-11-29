import { SearchQuery } from "@traces-host/api-contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
  schema,
  toSearchResponse,
  type UserRow,
} from "../src/index.js";
import {
  createTestContext,
  createUser,
  makeTrace,
  type TestContext,
  uploadTrace,
} from "../src/testing.js";

let t: TestContext;
let jmarlow: UserRow;
let ada: UserRow;
const ids: Record<string, string> = {};

const q = (input: Record<string, unknown>) => SearchQuery.parse(input);

beforeEach(async () => {
  t = await createTestContext();
  jmarlow = await createUser(t, "jmarlow");
  ada = await createUser(t, "ada");
  const long = Array.from(
    { length: 400 },
    (_, i) => `Paragraph ${i} about ordinary refactoring work.`,
  ).join("\n");
  const specs = [
    {
      name: "retry",
      user: jmarlow,
      o: {
        title: "Fix flaky retry logic",
        prompt: "The retry test is flaky in the HTTP client",
        agent: "claude-code" as const,
        toolCalls: 5,
      },
    },
    {
      name: "zebra",
      user: jmarlow,
      o: {
        title: "Database migration",
        prompt: "Write a migration",
        reply: `${long}\nFinally the quokka bug was the culprit.`,
        agent: "codex" as const,
        model: "gpt-5",
        reasoning: "raw" as const,
      },
    },
    {
      name: "parser",
      user: ada,
      o: {
        title: "Parser rewrite",
        prompt: "Rewrite the café parser in Rust",
        agent: "pi" as const,
        model: "gpt-5",
        reasoning: "summary" as const,
        tokens: { input: 50_000, output: 10_000 },
      },
    },
    { name: "draft", user: ada, o: { title: "Secret draft about retry", prompt: "retry retry" } },
  ];
  for (const s of specs) {
    const r = await uploadTrace(t, s.user.id, makeTrace(s.o), {
      publish: s.name !== "draft",
      agent: s.o.agent,
    });
    ids[s.name] = r.traceId;
    t.clock.advanceHours(1);
  }
});
afterEach(async () => {
  await t.close();
});

const titles = (r: { items: { trace: { title: string } }[] }) => r.items.map((i) => i.trace.title);

describe("search", () => {
  it("full-text matches titles, prompts and deep assistant chunks (not drafts)", async () => {
    const r = await t.services.search.search(q({ q: "flaky retry", sort: "relevance" }), null);
    expect(titles(r)).toEqual(["Fix flaky retry logic"]);
    expect(r.items[0]!.snippet).toContain(`${SNIPPET_MARK_START}flaky${SNIPPET_MARK_END}`);

    // "quokka" lives at the end of a ~20 KB reply: only reachable through a later chunk.
    const chunks = await t.db
      .select()
      .from(schema.traceSearchChunks)
      .where(eq(schema.traceSearchChunks.traceId, ids.zebra!));
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.content.length <= 8_000)).toBe(true);
    const deep = await t.services.search.search(q({ q: "quokka", sort: "relevance" }), null);
    expect(titles(deep)).toEqual(["Database migration"]);
    expect(deep.items[0]!.snippet).toContain("quokka");

    // unaccent: "cafe" finds "café"
    expect(titles(await t.services.search.search(q({ q: "cafe parser" }), null))).toEqual([
      "Parser rewrite",
    ]);
  });

  it("falls back to trigram similarity on titles", async () => {
    const r = await t.services.search.search(q({ q: "Parsr rewrte", sort: "relevance" }), null);
    expect(titles(r)).toContain("Parser rewrite");
  });

  it("applies filters", async () => {
    const s = (f: Record<string, unknown>) =>
      t.services.search.search(q({ sort: "new", ...f }), null).then(titles);
    expect(await s({ agent: "codex,pi" })).toEqual(["Parser rewrite", "Database migration"]);
    expect(await s({ model: "gpt-5" })).toHaveLength(2);
    expect(await s({ language: "typescript" })).toHaveLength(3);
    expect(await s({ toolKind: "read" })).toHaveLength(3);
    expect(await s({ toolKind: "web" })).toHaveLength(0);
    expect(await s({ author: "ADA" })).toEqual(["Parser rewrite"]);
    expect(await s({ minTokens: 10_000 })).toEqual(["Parser rewrite"]);
    expect(await s({ maxTokens: 2_000 })).toHaveLength(2);
    expect(await s({ minToolCalls: 5 })).toEqual(["Fix flaky retry logic"]);
    expect(await s({ reasoning: "raw" })).toEqual(["Database migration"]);
    expect(await s({ reasoning: "summary" })).toEqual(["Parser rewrite"]);
    expect(await s({ reasoning: "none" })).toEqual(["Fix flaky retry logic"]);
    expect(await s({ since: "2026-11-29" })).toEqual([]);
    expect(await s({ since: "2026-11-28" })).toHaveLength(3);
  });

  it("tags filter after editing", async () => {
    await t.services.traces.update(
      ids.parser!,
      { userId: ada.id, role: "user" },
      { tags: ["rust", "parsing"] },
    );
    expect(titles(await t.services.search.search(q({ tag: "rust" }), null))).toEqual([
      "Parser rewrite",
    ]);
    // tags are indexed in the header vector (weight A)
    expect(titles(await t.services.search.search(q({ q: "parsing" }), null))).toEqual([
      "Parser rewrite",
    ]);
  });

  it("sorts by new/top/hot and paginates with opaque cursors", async () => {
    const newest = await t.services.search.search(q({ sort: "new", limit: 2 }), null);
    expect(titles(newest)).toEqual(["Parser rewrite", "Database migration"]);
    expect(newest.nextCursor).toBeTruthy();
    const page2 = await t.services.search.search(
      q({ sort: "new", limit: 2, cursor: newest.nextCursor }),
      null,
    );
    expect(titles(page2)).toEqual(["Fix flaky retry logic"]);
    expect(page2.nextCursor).toBeNull();
    await expect(
      t.services.search.search(q({ sort: "top", cursor: newest.nextCursor }), null),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Upvote the oldest trace: it should lead "top" and paging over top must not repeat items.
    const voters = await Promise.all(["v1", "v2", "v3"].map((n) => createUser(t, n)));
    for (const v of voters) await t.services.ranking.vote(ids.retry!, v.id, 1);
    const top = await t.services.search.search(q({ sort: "top" }), null);
    expect(titles(top)[0]).toBe("Fix flaky retry logic");
    const seen: string[] = [];
    let cursor: string | null | undefined;
    do {
      const p = await t.services.search.search(
        q({ sort: "top", limit: 1, cursor: cursor ?? undefined }),
        null,
      );
      seen.push(...titles(p));
      cursor = p.nextCursor;
    } while (cursor);
    expect(seen).toEqual(titles(top));

    await t.services.ranking.refreshHotScores();
    const hot = await t.services.search.search(q({ sort: "hot" }), null);
    expect(hot.items).toHaveLength(3);

    // relevance paging
    const rel1 = await t.services.search.search(
      q({ q: "parser OR migration OR retry", sort: "relevance", limit: 1 }),
      null,
    );
    const rel2 = await t.services.search.search(
      q({
        q: "parser OR migration OR retry",
        sort: "relevance",
        limit: 1,
        cursor: rel1.nextCursor,
      }),
      null,
    );
    expect(titles(rel2)).not.toEqual(titles(rel1));
  });

  it("returns myVote and maps to the api-contract response", async () => {
    const voter = await createUser(t, "voter");
    await t.services.ranking.vote(ids.parser!, voter.id, -1);
    const r = await t.services.search.search(q({ author: "ada" }), {
      userId: voter.id,
      role: "user",
    });
    const res = toSearchResponse(r);
    expect(res.items[0]!.myVote).toBe(-1);
    expect(res.items[0]!.author.username).toBe("ada");
    expect(res.total).toBeNull();
  });

  it("hides low-quality traces with enough weighted votes unless includeHidden; presets filter", async () => {
    const voters = await Promise.all(["d1", "d2", "d3", "d4", "d5"].map((n) => createUser(t, n)));
    for (const v of voters) await t.services.ranking.vote(ids.parser!, v.id, -1);
    const [row] = await t.db.select().from(schema.traces).where(eq(schema.traces.id, ids.parser!));
    expect(row!.quality).toBeLessThan(0.3);
    expect(titles(await t.services.search.search(q({}), null))).not.toContain("Parser rewrite");
    expect(titles(await t.services.search.search(q({ includeHidden: true }), null))).toContain(
      "Parser rewrite",
    );
    expect(
      titles(
        await t.services.search.search(q({ preset: "no_negatives", includeHidden: true }), null),
      ),
    ).not.toContain("Parser rewrite");
    // trusted requires author rep ≥ 50: nobody qualifies yet
    expect(
      await t.services.search.search(q({ preset: "trusted" }), null).then((r) => r.items),
    ).toHaveLength(0);
    expect(
      titles(await t.services.search.search(q({ minQuality: 0.5, includeHidden: true }), null)),
    ).toHaveLength(2);
  });

  it("hides traces by banned authors", async () => {
    const admin = await createUser(t, "root", { admin: true });
    await t.services.moderation.ban(ada.id, { userId: admin.id, role: "admin" }, "spam");
    expect(titles(await t.services.search.search(q({}), null))).not.toContain("Parser rewrite");
  });
});
