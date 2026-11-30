/** Public docs rendered at /docs/<slug> from the repo's /docs/*.md files. */
export const DOCS = [
  {
    slug: "cli",
    file: "CLI.md",
    title: "CLI guide",
    summary: "Install, log in, pick sessions, redact and upload.",
  },
  {
    slug: "format",
    file: "FORMAT.md",
    title: "Trace format v1",
    summary: "The canonical traces.host/v1 JSON format, field by field.",
  },
  {
    slug: "redaction",
    file: "REDACTION.md",
    title: "Redaction",
    summary: "What gets redacted, how, and the limitations.",
  },
  {
    slug: "quality",
    file: "QUALITY.md",
    title: "Quality estimates",
    summary:
      "How traces.host estimates a trace's quality from its content, and how votes override it.",
  },
  {
    slug: "api",
    file: "API.md",
    title: "REST API",
    summary: "Endpoints, authentication, errors and rate limits.",
  },
] as const;

export type DocEntry = (typeof DOCS)[number];

export function findDoc(slug: string): DocEntry | undefined {
  return DOCS.find((d) => d.slug === slug);
}

/** Maps relative links between docs (`FORMAT.md#x`) to site routes (`/docs/format#x`). */
export function rewriteDocHref(href: string): string {
  const m = /^(?:\.\/)?([A-Za-z0-9_-]+)\.md(#.*)?$/.exec(href);
  if (!m) return href;
  const doc = DOCS.find((d) => d.file.toLowerCase() === `${m[1]}.md`.toLowerCase());
  return doc ? `/docs/${doc.slug}${m[2] ?? ""}` : href;
}

/** GitHub-style heading slug for anchors. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

/** Extracts h2/h3 headings for the table of contents (ignores fenced code). */
export function extractToc(markdown: string): { depth: 2 | 3; text: string; id: string }[] {
  const out: { depth: 2 | 3; text: string; id: string }[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(##|###)\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const text = m[2]!.replace(/`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    out.push({ depth: m[1] === "##" ? 2 : 3, text, id: slugify(text) });
  }
  return out;
}
