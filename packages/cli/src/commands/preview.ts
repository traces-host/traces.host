import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { AgentId } from "@traces-host/format";
import { applySurrogates } from "@traces-host/redact";
import type { NerModelChoice } from "../core/config.js";
import type { CliContext } from "../core/context.js";
import { prepareTrace } from "../core/redaction.js";
import { discover, resolveSession } from "../core/sessions.js";
import { formatBytes } from "../util/format.js";
import { StatusLine } from "../util/prompt.js";
import { err } from "../util/style.js";
import { blockedLines, qualityLines, reportLines, setupRedaction } from "./common.js";

export interface PreviewOptions {
  out?: string;
  ner: boolean;
  nerModel?: NerModelChoice;
  agent?: AgentId;
  /** Print the training-ready form (synthetic values) instead of the upload. */
  surrogates?: boolean;
}

/**
 * Prints the exact redacted JSON that would be uploaded (or, with `surrogates`, how downloads
 * and exports will read with synthetic values). No network calls; works logged out.
 */
export async function runPreview(
  ctx: CliContext,
  session: string,
  opts: PreviewOptions,
): Promise<number> {
  const rctx = await setupRedaction(ctx, {
    ner: opts.ner,
    nerModel: opts.nerModel,
    allowDownloadPrompt: true,
    fetchGithub: false,
  });
  const refs = await discover({ agent: opts.agent });
  const ref = await resolveSession(session, refs);
  const status = new StatusLine();
  status.start(`Redacting ${ref.agent}:${ref.sessionId}…`);
  const p = await prepareTrace(ref, rctx).finally(() => status.stop());
  const shown = opts.surrogates ? applySurrogates(p.trace, { seed: "preview" }).trace : p.trace;
  const json = `${JSON.stringify(shown, null, 2)}\n`;
  if (opts.out) {
    const target = resolve(opts.out);
    await writeFile(target, json, { mode: 0o600 });
    process.stderr.write(`Wrote ${formatBytes(Buffer.byteLength(json))} to ${target}\n`);
  } else {
    process.stdout.write(json);
  }
  const lines = [
    `${err.bold(`${ref.agent}:${ref.sessionId}`)} (${p.trace.stats.messages} messages)`,
    ...reportLines(p.report),
    ...qualityLines(p.trace),
  ];
  for (const w of p.warnings.slice(0, 5)) lines.push(err.dim(`  parser: ${w}`));
  if (p.blocked) lines.push(...blockedLines(p));
  process.stderr.write(`${lines.join("\n")}\n`);
  return p.blocked ? 2 : 0;
}
