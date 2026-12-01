import { type DocEntry, rewriteDocHref } from "@/lib/docs";

/**
 * Builds /docs/llms.txt: every docs page combined into one Markdown file for language models.
 *
 * Each page's own `# Title` becomes a `## Title` section and its other headings move down one
 * level, so the file has a single outline. Links become absolute URLs (doc-to-doc `.md` links,
 * in-page `#anchors` and site paths like `/terms`) because relative links mean nothing once the
 * text is pasted somewhere else. Fenced code and inline code are left exactly as written.
 */

export type LlmsPage = { doc: DocEntry; source: string };

const FENCE = /^\s*(```|~~~)/;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const LINK = /(\]\()([^)\s]+)(\))/g;

/** Resolves a link from a docs page to an absolute URL. External links are returned unchanged. */
export function absoluteDocHref(href: string, slug: string, baseUrl: string): string {
  if (href.startsWith("#")) return `${baseUrl}/docs/${slug}${href}`;
  const target = rewriteDocHref(href);
  return target.startsWith("/") ? `${baseUrl}${target}` : target;
}

/** Rewrites links in one line of prose, skipping inline code spans. */
function rewriteLinks(line: string, slug: string, baseUrl: string): string {
  let out = "";
  let last = 0;
  for (const m of line.matchAll(INLINE_CODE)) {
    out += line
      .slice(last, m.index)
      .replace(LINK, (_, open, href, close) => open + absoluteDocHref(href, slug, baseUrl) + close);
    out += m[0];
    last = m.index + m[0].length;
  }
  return (
    out +
    line
      .slice(last)
      .replace(LINK, (_, open, href, close) => open + absoluteDocHref(href, slug, baseUrl) + close)
  );
}

/** One page as a `##` section: its H1 becomes the section title, the rest moves down a level. */
export function pageSection({ doc, source }: LlmsPage, baseUrl: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let title: string = doc.title;
  let inFence = false;
  let sawTitle = false;
  const body: string[] = [];

  for (const line of lines) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      body.push(line);
      continue;
    }
    if (inFence) {
      body.push(line);
      continue;
    }
    const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (h1 && !sawTitle) {
      title = h1[1]!;
      sawTitle = true;
      continue;
    }
    const heading = /^(#{1,5})(\s.*)$/.exec(line);
    body.push(
      heading
        ? `#${heading[1]}${rewriteLinks(heading[2]!, doc.slug, baseUrl)}`
        : rewriteLinks(line, doc.slug, baseUrl),
    );
  }

  const text = body
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return `## ${title}\n\nSource: ${baseUrl}/docs/${doc.slug}\n\n${text}`;
}

/** The whole llms.txt: a short header, a contents list, then every page in order. */
export function buildLlmsTxt(pages: LlmsPage[], baseUrl: string): string {
  const base = baseUrl.replace(/\/$/, "");
  const header = [
    "# traces.host documentation",
    "",
    "> traces.host is a public library of coding-agent traces. The `traces` CLI redacts sessions from Claude Code, Codex, Pi, OpenCode, Gemini CLI and Traces Code on your machine and uploads them as private drafts; published traces are CC0 and can be searched, collected and exported as datasets.",
    "",
    `This file combines every page of the documentation at ${base}/docs into one document. It is generated from the same source as the website, so it is always current.`,
    "",
    "## Contents",
    "",
    ...pages.map(({ doc }) => `- [${doc.title}](${base}/docs/${doc.slug}): ${doc.summary}`),
  ].join("\n");
  return `${[header, ...pages.map((p) => pageSection(p, base))].join("\n\n---\n\n")}\n`;
}
