import type { AgentId } from "@traces-host/format";
import type { CliContext } from "../core/context.js";
import { RedactionContext } from "../core/redaction.js";
import { type DisplaySummary, discover, SummaryCache, sessionState } from "../core/sessions.js";
import { compactNumber, pad, relativeTime } from "../util/format.js";
import { mapPool } from "../util/pool.js";
import { out } from "../util/style.js";

export interface ListOptions {
  agent?: AgentId;
  json?: boolean;
  limit?: number;
}

export async function runList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const config = await ctx.loadConfig();
  const state = await ctx.state.read();
  const rctx = new RedactionContext(config, state.githubUsername, null);
  const cache = new SummaryCache(ctx.paths.summaryCache, await rctx.displayRedactor());
  const refs = await discover({ agent: opts.agent });
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 50;
  const shown = refs.slice(0, limit);
  const now = Date.now();
  const rows = await mapPool(shown, 4, async (ref) => {
    let summary: DisplaySummary | null = null;
    let error: string | null = null;
    try {
      summary = await cache.summarize(ref);
    } catch (e) {
      error = (e as Error).message;
    }
    return { ref, summary, error, state: sessionState(ref, state, now) };
  });
  await cache.flush();

  if (opts.json) {
    const data = rows.map(({ ref, summary, error, state: st }) => ({
      agent: ref.agent,
      sessionId: ref.sessionId,
      path: ref.path,
      modifiedAt: new Date(ref.mtimeMs).toISOString(),
      sizeBytes: ref.sizeBytes,
      state: st,
      title: summary?.title ?? null,
      project: summary?.project ?? null,
      messages: summary?.messageCount ?? null,
      totalTokens: summary?.totalTokens ?? null,
      model: summary?.model ?? null,
      error,
    }));
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }

  if (rows.length === 0) {
    process.stdout.write(
      "No local sessions found. Run `traces doctor` to see where traces looks.\n",
    );
    return;
  }
  const cols = process.stdout.columns || 120;
  const fixed = 12 + 10 + 10 + 6 + 7 + 18 + 9 + 14 + 8;
  const titleW = Math.max(20, cols - fixed);
  process.stdout.write(
    out.dim(
      `${pad("AGENT", 12)}${pad("ID", 10)}${pad("MODIFIED", 10)}${pad("MSGS", 6, "right")} ${pad("TOKENS", 7, "right")} ${pad("MODEL", 18)}${pad("STATE", 9)}${pad("PROJECT", 14)}TITLE\n`,
    ),
  );
  for (const r of rows) {
    const s = r.summary;
    process.stdout.write(
      `${pad(r.ref.agent, 12)}${pad(r.ref.sessionId.slice(0, 8), 10)}${pad(relativeTime(r.ref.mtimeMs, now), 10)}` +
        `${pad(s ? String(s.messageCount) : "?", 6, "right")} ${pad(compactNumber(s?.totalTokens), 7, "right")} ` +
        `${pad(s?.model ?? "", 18)}${pad(r.state, 9)}${pad(s?.project ?? "", 14)}` +
        `${pad(s?.title ?? (r.error ? `(unreadable: ${r.error})` : ""), titleW)}\n`,
    );
  }
  if (refs.length > shown.length) {
    process.stdout.write(out.dim(`… ${refs.length - shown.length} more (use --limit)\n`));
  }
}
