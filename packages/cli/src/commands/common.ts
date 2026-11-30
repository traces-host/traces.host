import type { Trace } from "@traces-host/format";
import { SIGNAL_LABELS, safeScoreTrace } from "@traces-host/quality";
import type { RedactionReport } from "@traces-host/redact";
import { fetchMe } from "../core/auth.js";
import type { NerModelChoice } from "../core/config.js";
import type { CliContext } from "../core/context.js";
import {
  formatCounts,
  loadNer,
  type NerModelInfo,
  nerModelInfo,
  type PreparedTrace,
  RedactionContext,
} from "../core/redaction.js";
import { formatBytes } from "../util/format.js";
import { confirm, isInteractive, StatusLine } from "../util/prompt.js";
import { err } from "../util/style.js";

export function warn(message: string): void {
  process.stderr.write(`${err.yellow("warning:")} ${message}\n`);
}

export interface RedactionSetupOptions {
  /** --no-ner sets this to false. */
  ner: boolean;
  /** --ner-model; overrides `ner_model` from redact.toml. */
  nerModel?: NerModelChoice;
  /** Ask before downloading the NER model (interactive runs without --yes). */
  allowDownloadPrompt: boolean;
  /** Fetch the GitHub username from /me (network). Otherwise use the cached one. */
  fetchGithub: boolean;
}

/** Loads redact.toml, the GitHub username hint and (optionally) the local NER backend. */
export async function setupRedaction(
  ctx: CliContext,
  opts: RedactionSetupOptions,
): Promise<RedactionContext> {
  const config = await ctx.loadConfig();
  const state = await ctx.state.read();
  let githubUsername = state.githubUsername;
  if (opts.fetchGithub) {
    const me = await fetchMe(ctx.client);
    githubUsername = me.username;
    if (state.githubUsername !== me.username) {
      await ctx.state.update((s) => {
        s.githubUsername = me.username;
      });
    }
  }
  const model = opts.nerModel ?? config.ner_model;
  const info = nerModelInfo(model);
  // Naming the model on the command line is an explicit ask, so it is offered even if declined before.
  const declined = state.nerDeclined.includes(model) && opts.nerModel === undefined;
  const canPrompt = opts.allowDownloadPrompt && isInteractive() && !declined;
  const status = new StatusLine();
  const { backend } = await loadNer({
    enabled: config.ner && opts.ner,
    model,
    modelsDir: ctx.paths.modelsDir,
    warn: declined && opts.allowDownloadPrompt ? () => {} : warn,
    confirmDownload: canPrompt
      ? async (total) => {
          const ok = await confirm(downloadQuestion(info, total, ctx.paths.modelsDir), true);
          await ctx.state.update((s) => {
            s.nerDeclined = ok
              ? s.nerDeclined.filter((m) => m !== model)
              : [...new Set([...s.nerDeclined, model])];
          });
          return ok;
        }
      : undefined,
    onProgress: (done, total) =>
      status.update(
        `Downloading NER model ${formatBytes(done)}${total ? ` / ${formatBytes(total)}` : ""}`,
      ),
  });
  status.stop();
  return new RedactionContext(config, githubUsername, backend);
}

/** The y/n question asked before downloading a NER model. */
export function downloadQuestion(info: NerModelInfo, total: number | null, dir: string): string {
  const size = total ? formatBytes(total) : `~${info.approxMb} MB`;
  const note = info.resourceNote ? ` ${info.resourceNote}` : "";
  return (
    `Download the ${info.choice} local NER model ${info.name} (${size}, once, to ${dir})? ` +
    `It finds ${info.detects}.${note}`
  );
}

export function reportLines(report: RedactionReport): string[] {
  const lines = [`  redacted: ${formatCounts(report)}`];
  for (const f of report.riskFlags) {
    const sev =
      f.severity === "high"
        ? err.red("HIGH")
        : f.severity === "warn"
          ? err.yellow("warn")
          : err.dim("info");
    lines.push(`  ${sev} ${f.message}`);
  }
  if (report.ner.backend) lines.push(err.dim(`  NER: ${report.ner.backend}`));
  return lines;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * The content-based quality estimate the server will compute, with its strongest signals.
 * Shown before upload so people can see what makes a trace useful (or not) to others.
 */
export function qualityLines(trace: Trace, maxSignals = 3): string[] {
  const e = safeScoreTrace(trace);
  if (!e) return [];
  const lines = [`  quality estimate: ${pct(e.score)} (${pct(e.confidence)} confidence)`];
  for (const s of e.signals.filter((x) => Math.abs(x.impact) >= 0.05).slice(0, maxSignals)) {
    const mark = s.impact > 0 ? err.green("+") : err.red("-");
    lines.push(`    ${mark} ${SIGNAL_LABELS[s.code]}${s.detail ? err.dim(`: ${s.detail}`) : ""}`);
  }
  return lines;
}

export function blockedLines(p: PreparedTrace): string[] {
  const lines = [
    err.red(
      `  BLOCKED: verification found ${p.report.verification.findings.length} value(s) that survived redaction:`,
    ),
  ];
  for (const f of p.report.verification.findings.slice(0, 20)) {
    lines.push(`    - ${f.category} (${f.rule}) in ${f.field}: ${f.preview}`);
  }
  lines.push(
    err.dim(
      "  Add the value to `deny` with `traces config add deny …` or report a redaction bug; the trace was not uploaded.",
    ),
  );
  return lines;
}
