/**
 * Public docs rendered at /docs/<slug> from the repo's /docs/*.md files, in sidebar order.
 * /docs/llms.txt combines all of them, so a page added here appears there too.
 */
export const DOCS = [
  {
    slug: "getting-started",
    file: "GETTING_STARTED.md",
    group: "Guides",
    title: "Getting started",
    summary: "What traces.host is, and how to share your first trace in a few minutes.",
  },
  {
    slug: "cli",
    file: "CLI.md",
    group: "Guides",
    title: "CLI guide",
    summary: "Install the traces CLI, pick sessions, configure redaction and upload.",
  },
  {
    slug: "reviewing",
    file: "REVIEWING.md",
    group: "Guides",
    title: "Reviewing and publishing",
    summary: "Check a draft, redact what was missed, then publish, update or delete it.",
  },
  {
    slug: "redaction",
    file: "REDACTION.md",
    group: "Guides",
    title: "Redaction",
    summary: "What the CLI removes before upload, how placeholders work, and the limits.",
  },
  {
    slug: "collections",
    file: "COLLECTIONS.md",
    group: "Guides",
    title: "Collections and datasets",
    summary: "Group traces, export datasets, and how voting and reputation work.",
  },
  {
    slug: "traces-code",
    file: "TRACES_CODE.md",
    group: "Guides",
    title: "Traces Code",
    summary: "The free coding agent: usage windows, earning credit, uploading its sessions.",
  },
  {
    slug: "format",
    file: "FORMAT.md",
    group: "Reference",
    title: "Trace format",
    summary: "The traces.host/v1 JSON format, field by field.",
  },
  {
    slug: "api",
    file: "API.md",
    group: "Reference",
    title: "REST API",
    summary: "Authentication, endpoints, errors and rate limits.",
  },
] as const;

export const DOC_GROUPS = ["Guides", "Reference"] as const;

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
