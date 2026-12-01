import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions } from "@traces-host/api-contract";
import { LOCAL_AGENT_IDS } from "@traces-host/format";
import { detectAgents, discoverSessions, PARSER_VERSION } from "@traces-host/parsers";
import { REDACTOR_VERSION } from "@traces-host/redact";
import { fetchCliConfig } from "../core/auth.js";
import type { Strength } from "../core/config.js";
import type { CliContext } from "../core/context.js";
import { NER_MODELS, strengthInfo } from "../core/redaction.js";
import type { Env } from "../paths.js";
import { out } from "../util/style.js";
import { bareVersion, CLI_VERSION } from "../version.js";

export const CLAUDE_DEFAULT_CLEANUP_DAYS = 30;

/** Claude Code deletes transcripts after `cleanupPeriodDays` (default 30). */
export async function claudeRetentionDays(
  env: Env,
  home: string,
): Promise<{ days: number; settingsPath: string; explicit: boolean }> {
  const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const settingsPath = join(dir, "settings.json");
  try {
    const json = JSON.parse(await readFile(settingsPath, "utf8")) as {
      cleanupPeriodDays?: unknown;
    };
    if (typeof json.cleanupPeriodDays === "number")
      return { days: json.cleanupPeriodDays, settingsPath, explicit: true };
  } catch {}
  return { days: CLAUDE_DEFAULT_CLEANUP_DAYS, settingsPath, explicit: false };
}

export function retentionWarning(r: { days: number; settingsPath: string }): string | null {
  if (r.days > CLAUDE_DEFAULT_CLEANUP_DAYS) return null;
  return (
    `Claude Code deletes transcripts older than ${r.days} days. To keep them longer, set ` +
    `"cleanupPeriodDays": 365 (or more) in ${r.settingsPath}.`
  );
}

export async function runDoctor(ctx: CliContext): Promise<number> {
  const ok = out.green("✓");
  const bad = out.red("✗");
  const warnIcon = out.yellow("!");
  let problems = 0;
  const line = (s = "") => process.stdout.write(`${s}\n`);
  const home = ctx.env.HOME || (await import("node:os")).homedir();

  line(out.bold("Versions"));
  line(`  cli        ${CLI_VERSION}`);
  line(`  redactor   ${REDACTOR_VERSION}`);
  line(`  parsers    ${PARSER_VERSION}`);
  line(`  node       ${process.versions.node}`);

  line();
  line(out.bold("Agents"));
  const [agents, refs] = await Promise.all([detectAgents(), discoverSessions()]);
  for (const a of agents) {
    const n = refs.filter((r) => r.agent === a.agent).length;
    line(
      `  ${a.found ? ok : out.dim("-")} ${a.agent.padEnd(11)} ${String(n).padStart(5)} sessions  ${out.dim(a.path)}`,
    );
  }
  if (agents.length !== LOCAL_AGENT_IDS.length) line(out.dim("  (some agents were filtered)"));

  const retention = await claudeRetentionDays(ctx.env, home);
  const rw = retentionWarning(retention);
  if (rw) line(`  ${warnIcon} ${rw}`);

  line();
  line(out.bold("Paths"));
  line(`  config     ${ctx.paths.redactConfig}`);
  line(`  state      ${ctx.paths.uploadsState}`);
  line(`  cache      ${ctx.paths.cacheDir}`);
  line(
    `  creds      ${(await ctx.credentials.backendName()) === "keychain" ? "OS keychain" : ctx.paths.credentials}`,
  );

  line();
  line(out.bold("Redaction"));
  let cfgNer = true;
  let strength: Strength = "low";
  try {
    const cfg = await ctx.loadConfig();
    cfgNer = cfg.ner;
    strength = cfg.strength;
    line(
      `  ${ok} redact.toml: ${cfg.deny.length} deny, ${cfg.allow.length} allow, ner=${cfg.ner}, strength=${cfg.strength}, keep_project_name=${cfg.keep_project_name}`,
    );
  } catch (e) {
    problems++;
    line(`  ${bad} ${(e as Error).message}`);
  }
  try {
    const ner = await import("@traces-host/redact-ner");
    let runtime = false;
    try {
      await import("onnxruntime-node");
      runtime = true;
    } catch {}
    line(
      `  ${runtime ? ok : warnIcon} onnxruntime ${runtime ? "available" : "unavailable"}${cfgNer ? "" : " (NER disabled in config)"}`,
    );
    const used = strengthInfo(strength).models;
    for (const m of Object.values(NER_MODELS)) {
      const cached = await ner.isNerModelCached(m.id, ctx.paths.modelsDir);
      const inUse = used.includes(m);
      const icon = !(inUse && cfgNer) ? out.dim("-") : cached && runtime ? ok : warnIcon;
      line(
        `  ${icon} NER model ${m.key.padEnd(5)} ${m.name}: ${cached ? "downloaded" : "not downloaded"}` +
          `${inUse ? ` (used at ${strength} strength)` : ""}`,
      );
    }
  } catch {
    line(
      `  ${warnIcon} NER backend unavailable on this system (names are redacted only by hints and your deny list)`,
    );
  }

  line();
  line(out.bold(`Server ${ctx.apiBase}`));
  try {
    const cfg = await fetchCliConfig(ctx.client);
    const cliOk = compareVersions(CLI_VERSION, cfg.minCliVersion) >= 0;
    const redOk =
      compareVersions(bareVersion(REDACTOR_VERSION), bareVersion(cfg.minRedactorVersion)) >= 0;
    if (!cliOk || !redOk) problems++;
    line(`  ${cliOk ? ok : bad} cli ${CLI_VERSION} (server minimum ${cfg.minCliVersion})`);
    line(
      `  ${redOk ? ok : bad} redactor ${bareVersion(REDACTOR_VERSION)} (server minimum ${bareVersion(cfg.minRedactorVersion)})`,
    );
    line(
      `  ${ok} login flow: ${cfg.deviceGrant ? "Clerk device authorization" : "traces.host device code"}`,
    );
    if (!cliOk || !redOk) line("  Upgrade with `npm install -g @traces-host/cli@latest`.");
  } catch (e) {
    line(`  ${warnIcon} could not fetch server config: ${(e as Error).message}`);
  }
  const st = await ctx.auth.status();
  line(
    `  ${st.loggedIn ? ok : warnIcon} ${st.loggedIn ? `logged in (${st.source === "env" ? "TRACES_TOKEN" : st.source})` : "not logged in (run `traces login`)"}`,
  );
  return problems > 0 ? 1 : 0;
}
