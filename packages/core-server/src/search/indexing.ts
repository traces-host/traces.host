/**
 * Search index maintenance (PLAN §12). A single tsvector per trace would hit Postgres's
 * 1 MB / 16,383-position limits, so each trace gets a small weighted header vector plus
 * ~8 KB chunks of natural-language text in `trace_search_chunks`.
 */
import { collectSearchText, type Trace } from "@traces-host/format";
import { eq, sql } from "drizzle-orm";
import type { Executor } from "../db/client.js";
import { chunked, pgSafeText } from "../db/helpers.js";
import { traceSearchChunks, traces } from "../db/schema.js";
import type { Limits } from "../limits.js";

export const TS_CONFIG = "english";

export interface SearchChunk {
  kind: "prompt" | "assistant";
  content: string;
}

/**
 * Packs texts into chunks of about `target` characters, splitting oversized texts on
 * whitespace (or hard-splitting when there is none).
 */
export function packChunks(texts: string[], target: number): string[] {
  const out: string[] = [];
  let cur = "";
  const flush = () => {
    const t = cur.trim();
    if (t) out.push(t);
    cur = "";
  };
  for (const raw of texts) {
    const text = raw.trim();
    if (!text) continue;
    if (cur.length + text.length + 2 <= target) {
      cur = cur ? `${cur}\n\n${text}` : text;
      continue;
    }
    flush();
    let rest = text;
    while (rest.length > target) {
      let cut = rest.lastIndexOf(" ", target);
      const nl = rest.lastIndexOf("\n", target);
      cut = Math.max(cut, nl);
      if (cut < target * 0.5) cut = target;
      // Don't split a surrogate pair.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut);
    }
    cur = rest;
  }
  flush();
  return out.filter((c) => c.length > 0);
}

/** Splits a trace's prompts and assistant text/reasoning (tool output excluded) into chunks. */
export function buildSearchChunks(
  trace: Trace,
  limits: Pick<Limits, "searchChunkChars" | "maxSearchChunks">,
): SearchChunk[] {
  const text = collectSearchText(trace);
  const chunks: SearchChunk[] = [
    ...packChunks(text.prompts, limits.searchChunkChars).map((content) => ({
      kind: "prompt" as const,
      content,
    })),
    ...packChunks(text.assistant, limits.searchChunkChars).map((content) => ({
      kind: "assistant" as const,
      content,
    })),
  ];
  return chunks.slice(0, limits.maxSearchChunks);
}

export function firstPrompt(trace: Trace): string {
  for (const m of trace.messages) {
    if (m.role !== "user") continue;
    const text = m.content
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

export interface HeaderFields {
  title: string;
  tags: string[];
  description: string | null;
  /** First user prompt (truncated by caller). */
  firstPrompt: string;
  /** Agent id, models and tool names. */
  meta: string[];
}

/** SQL expression for the weighted header vector: A title/tags/description, B first prompt, D metadata. */
export function headerVectorSql(h: HeaderFields) {
  const a = pgSafeText([h.title, h.tags.join(" "), h.description ?? ""].join(" "));
  const b = pgSafeText(h.firstPrompt);
  const d = pgSafeText(h.meta.join(" "));
  return sql`setweight(to_tsvector(${TS_CONFIG}::regconfig, unaccent(${a})), 'A')
    || setweight(to_tsvector(${TS_CONFIG}::regconfig, unaccent(${b})), 'B')
    || setweight(to_tsvector(${TS_CONFIG}::regconfig, unaccent(${d})), 'D')`;
}

/** Header fields derived from a canonical trace + editable metadata. */
export function headerFieldsFor(
  trace: Trace,
  meta: { title: string; tags: string[]; description: string | null },
  limits: Pick<Limits, "headerPromptChars">,
): HeaderFields {
  return {
    title: meta.title,
    tags: meta.tags,
    description: meta.description,
    firstPrompt: firstPrompt(trace).slice(0, limits.headerPromptChars),
    meta: [trace.source.agent, ...trace.models, ...trace.tools.map((t) => t.name)],
  };
}

/** Replaces a trace's header vector and search chunks. Call inside the writing transaction. */
export async function reindexTrace(
  tx: Executor,
  traceId: string,
  trace: Trace,
  meta: { title: string; tags: string[]; description: string | null },
  limits: Pick<Limits, "searchChunkChars" | "maxSearchChunks" | "headerPromptChars">,
): Promise<{ chunks: number }> {
  await tx
    .update(traces)
    .set({ headerVector: headerVectorSql(headerFieldsFor(trace, meta, limits)) })
    .where(eq(traces.id, traceId));
  await tx.delete(traceSearchChunks).where(eq(traceSearchChunks.traceId, traceId));
  const chunks = buildSearchChunks(trace, limits);
  let ord = 0;
  for (const batch of chunked(chunks, 100)) {
    await tx.insert(traceSearchChunks).values(
      batch.map((c) => {
        // Strip the snippet highlight markers so they can only come from ts_headline.
        const content = pgSafeText(c.content).replace(/[\uE000\uE001]/g, "");
        return {
          traceId,
          ord: ord++,
          kind: c.kind,
          content,
          vector: sql`to_tsvector(${TS_CONFIG}::regconfig, unaccent(${content}))`,
        };
      }),
    );
  }
  return { chunks: chunks.length };
}

/** Rebuilds only the header vector (title/tags/description edits that don't touch content). */
export async function reindexHeaderOnly(
  tx: Executor,
  traceId: string,
  h: HeaderFields,
): Promise<void> {
  await tx
    .update(traces)
    .set({ headerVector: headerVectorSql(h) })
    .where(eq(traces.id, traceId));
}
