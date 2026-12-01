import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/docs/llms.txt/route";
import { DOCS, type DocEntry, findDoc } from "@/lib/docs";
import { absoluteDocHref, buildLlmsTxt, pageSection } from "@/lib/llms-txt";
import { readDoc } from "@/server/docs";

const BASE = "https://traces.test";
const cli = findDoc("cli") as DocEntry;
const format = findDoc("format") as DocEntry;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("absoluteDocHref", () => {
  it("maps doc-to-doc links, anchors and site paths to absolute URLs", () => {
    expect(absoluteDocHref("FORMAT.md#usage", "cli", BASE)).toBe(`${BASE}/docs/format#usage`);
    expect(absoluteDocHref("./REDACTION.md", "cli", BASE)).toBe(`${BASE}/docs/redaction`);
    expect(absoluteDocHref("#picker-keys", "cli", BASE)).toBe(`${BASE}/docs/cli#picker-keys`);
    expect(absoluteDocHref("/terms", "cli", BASE)).toBe(`${BASE}/terms`);
  });

  it("leaves external links and unknown .md files alone", () => {
    expect(absoluteDocHref("https://models.dev", "cli", BASE)).toBe("https://models.dev");
    expect(absoluteDocHref("NOT_A_DOC.md", "cli", BASE)).toBe("NOT_A_DOC.md");
  });
});

describe("pageSection", () => {
  const source = [
    "# traces CLI",
    "",
    "Intro with a [link](FORMAT.md#usage) and `[not a link](FORMAT.md)` in code.",
    "",
    "## Commands",
    "",
    "### `traces list`",
    "",
    "```sh",
    "# a shell comment, not a heading",
    "[x](FORMAT.md)",
    "```",
    "",
    "",
    "",
    "See [above](#commands).   ",
  ].join("\n");
  const out = pageSection({ doc: cli, source }, BASE);

  it("turns the page title into a level-2 section with its source URL", () => {
    expect(out.startsWith(`## traces CLI\n\nSource: ${BASE}/docs/cli\n\n`)).toBe(true);
    // The only remaining "# " line is the shell comment inside the fence.
    expect(out.split("\n").filter((l) => l.startsWith("# "))).toEqual([
      "# a shell comment, not a heading",
    ]);
  });

  it("moves every other heading down one level", () => {
    expect(out).toContain("\n### Commands\n");
    expect(out).toContain("\n#### `traces list`\n");
  });

  it("rewrites links in prose but not in inline or fenced code", () => {
    expect(out).toContain(`[link](${BASE}/docs/format#usage)`);
    expect(out).toContain("`[not a link](FORMAT.md)`");
    expect(out).toContain("```sh\n# a shell comment, not a heading\n[x](FORMAT.md)\n```");
    expect(out).toContain(`[above](${BASE}/docs/cli#commands)`);
  });

  it("collapses runs of blank lines and trailing spaces", () => {
    expect(out).not.toMatch(/\n{3,}/);
    expect(out).not.toMatch(/[ \t]+$/m);
  });

  it("falls back to the registry title when the page has no H1", () => {
    expect(pageSection({ doc: format, source: "Body only." }, BASE)).toMatch(/^## Trace format\n/);
  });
});

describe("buildLlmsTxt", () => {
  it("has one H1, a contents list and every page in order, separated by rules", () => {
    const txt = buildLlmsTxt(
      [
        { doc: cli, source: "# CLI\n\nA." },
        { doc: format, source: "# Format\n\nB." },
      ],
      `${BASE}/`,
    );
    expect(txt.match(/^# /gm)).toHaveLength(1);
    expect(txt).toContain(`- [CLI guide](${BASE}/docs/cli): ${cli.summary}`);
    expect(txt).toContain(`- [Trace format](${BASE}/docs/format): ${format.summary}`);
    expect(txt.indexOf("## CLI\n")).toBeLessThan(txt.indexOf("## Format\n"));
    expect(txt.split("\n---\n")).toHaveLength(3);
    expect(txt.endsWith("B.\n")).toBe(true);
  });
});

describe("GET /docs/llms.txt", () => {
  it("serves every registered docs page from docs/*.md as plain text", async () => {
    vi.stubEnv("APP_URL", `${BASE}/`);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const txt = await res.text();
    for (const doc of DOCS) {
      expect(txt).toContain(`Source: ${BASE}/docs/${doc.slug}\n`);
    }
    // Every relative doc link was resolved; none point at a .md file any more.
    expect(txt).not.toMatch(/\]\((?:\.\/)?[A-Za-z0-9_-]+\.md/);
    expect(txt.startsWith("# traces.host documentation\n")).toBe(true);
  });

  it("every registered page exists and starts with a title", async () => {
    for (const doc of DOCS) {
      expect(await readDoc(doc)).toMatch(/^# \S/);
    }
  });
});
