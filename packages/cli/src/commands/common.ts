import type { Me } from "@traces-host/api-contract";
import type { RedactionReport } from "@traces-host/redact";
import { fetchMe } from "../core/auth.js";
import type { Strength } from "../core/config.js";
import type { CliContext } from "../core/context.js";
import {
  approxMb,
  formatCounts,
  loadNer,
  type NerModelInfo,
  type PreparedTrace,
  RedactionContext,
  type StrengthInfo,
  strengthInfo,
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
  /** --strength; overrides `strength` from redact.toml. */
  strength?: Strength;
  /** Ask before downloading NER models (interactive runs without --yes). */
  allowDownloadPrompt: boolean;
  /** Fetch the GitHub username from /me (network). Otherwise use the cached one. */
  fetchGithub: boolean;
  /** A /me response the caller already fetched (used instead of fetching it again). */
  me?: Me;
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
    const me = opts.me ?? (await fetchMe(ctx.client));
    githubUsername = me.username;
    if (state.githubUsername !== me.username) {
      await ctx.state.update((s) => {
        s.githubUsername = me.username;
      });
    }
  }
  const strength = opts.strength ?? config.strength;
  const info = strengthInfo(strength);
  // Naming the strength on the command line is an explicit ask, so it is offered even if declined before.
  const declined = state.nerDeclined.includes(strength) && opts.strength === undefined;
  const canPrompt = opts.allowDownloadPrompt && isInteractive() && !declined;
  const status = new StatusLine();
  const { backend } = await loadNer({
    enabled: config.ner && opts.ner,
    strength,
    modelsDir: ctx.paths.modelsDir,
    warn: declined && opts.allowDownloadPrompt ? () => {} : warn,
    confirmDownload: canPrompt
      ? async (missing, total) => {
          const ok = await confirm(
            downloadQuestion(info, missing, total, ctx.paths.modelsDir),
            true,
          );
          await ctx.state.update((s) => {
            s.nerDeclined = ok
              ? s.nerDeclined.filter((v) => v !== strength)
              : [...new Set([...s.nerDeclined, strength])];
          });
          return ok;
        }
      : undefined,
    onProgress: (done, total) =>
      status.update(
        `Downloading NER ${info.models.length === 1 ? "model" : "models"} ${formatBytes(done)}${total ? ` / ${formatBytes(total)}` : ""}`,
      ),
  });
  status.stop();
  return new RedactionContext(config, githubUsername, backend);
}

/** The y/n question asked once before downloading a strength's missing NER models. */
export function downloadQuestion(
  info: StrengthInfo,
  missing: NerModelInfo[],
  total: number | null,
  dir: string,
): string {
  const size = total ? formatBytes(total) : `~${approxMb(missing)} MB`;
  const names = missing.map((m) => m.name).join(" and ");
  const plural = missing.length === 1 ? "" : "s";
  const ask =
    missing.length === info.models.length
      ? `Download the ${info.strength}-strength local NER model${plural} ${names} (${size}, once, to ${dir})?`
      : `${info.strength[0]!.toUpperCase()}${info.strength.slice(1)} strength also needs the local NER model${plural} ${names}. ` +
        `Download ${missing.length === 1 ? "it" : "them"} (${size}, once, to ${dir})?`;
  const finds = info.models.length === 1 ? "It finds" : "Together they find";
  const notes = missing.flatMap((m) => (m.resourceNote ? [` ${m.resourceNote}`] : []));
  return `${ask} ${finds} ${info.detects}.${notes.join("")}`;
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
