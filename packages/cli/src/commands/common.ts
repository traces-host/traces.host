import type { RedactionReport } from "@traces-host/redact";
import { fetchMe } from "../core/auth.js";
import type { CliContext } from "../core/context.js";
import {
  formatCounts,
  loadNer,
  NER_APPROX_MB,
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
  const canPrompt = opts.allowDownloadPrompt && isInteractive() && state.nerDownload !== "declined";
  const status = new StatusLine();
  const { backend } = await loadNer({
    enabled: config.ner && opts.ner,
    modelsDir: ctx.paths.modelsDir,
    warn: state.nerDownload === "declined" && opts.allowDownloadPrompt ? () => {} : warn,
    confirmDownload: canPrompt
      ? async (total) => {
          const size = total ? formatBytes(total) : `~${NER_APPROX_MB} MB`;
          const ok = await confirm(
            `Download the local name-detection model (${size}, once, to ${ctx.paths.modelsDir})?`,
            true,
          );
          if (!ok) {
            await ctx.state.update((s) => {
              s.nerDownload = "declined";
            });
          }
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
