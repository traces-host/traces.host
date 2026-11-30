import { spawnSync } from "node:child_process";
import { CliError } from "../api/errors.js";
import {
  CONFIG_KEYS,
  ConfigError,
  DEFAULT_CONFIG,
  editConfigList,
  formatConfigValue,
  isConfigKey,
  loadRedactConfig,
  type NerModelChoice,
  parseRedactConfig,
  type RedactConfig,
  saveRedactConfig,
  serializeRedactConfig,
  setConfigValue,
} from "../core/config.js";
import type { CliContext } from "../core/context.js";
import { readTextFile, writeFileAtomic } from "../util/fs.js";

async function load(ctx: CliContext) {
  try {
    return await loadRedactConfig(ctx.paths.redactConfig);
  } catch (e) {
    if (e instanceof ConfigError)
      throw new CliError(`${e.message}\nFix it with \`traces config edit\`.`);
    throw e;
  }
}

export async function runConfigShow(ctx: CliContext): Promise<void> {
  const cfg = await load(ctx);
  process.stdout.write(
    `# ${ctx.paths.redactConfig}\n${serializeRedactConfig(cfg)
      .split("\n")
      .filter((l) => !l.startsWith("#"))
      .join("\n")
      .trim()}\n`,
  );
}

export async function runConfigGet(ctx: CliContext, key?: string): Promise<void> {
  const cfg = await load(ctx);
  if (!key) return runConfigShow(ctx);
  if (!isConfigKey(key))
    throw new CliError(`Unknown key "${key}" (expected one of: ${CONFIG_KEYS.join(", ")}).`);
  const v = formatConfigValue(cfg, key);
  process.stdout.write(v ? `${v}\n` : "");
}

/** Turning NER on (again) offers every declined model download again. */
async function afterNerChange(ctx: CliContext, enabled: boolean): Promise<void> {
  if (!enabled) return;
  await ctx.state.update((s) => {
    s.nerDeclined = [];
  });
}

/** Choosing a model explicitly offers its download again even if it was declined before. */
async function afterNerModelChange(ctx: CliContext, model: NerModelChoice): Promise<void> {
  const state = await ctx.state.read();
  if (!state.nerDeclined.includes(model)) return;
  await ctx.state.update((s) => {
    s.nerDeclined = s.nerDeclined.filter((m) => m !== model);
  });
}

export async function runConfigSet(ctx: CliContext, key: string, values: string[]): Promise<void> {
  const cfg = await load(ctx);
  let next: RedactConfig;
  try {
    next = setConfigValue(cfg, key, values);
  } catch (e) {
    if (e instanceof ConfigError) throw new CliError(e.message);
    throw e;
  }
  await saveRedactConfig(ctx.paths.redactConfig, next);
  if (key === "ner") await afterNerChange(ctx, next.ner);
  if (key === "ner_model") await afterNerModelChange(ctx, next.ner_model);
  process.stdout.write(`Set ${key} = ${JSON.stringify(next[key as keyof typeof next])}\n`);
}

export async function runConfigEditList(
  ctx: CliContext,
  op: "add" | "remove",
  key: string,
  values: string[],
): Promise<void> {
  const cfg = await load(ctx);
  let next: RedactConfig;
  try {
    next = editConfigList(cfg, key, op, values);
  } catch (e) {
    if (e instanceof ConfigError) throw new CliError(e.message);
    throw e;
  }
  await saveRedactConfig(ctx.paths.redactConfig, next);
  process.stdout.write(`${key} = ${JSON.stringify(next[key as "deny" | "allow"])}\n`);
}

export function runConfigPath(ctx: CliContext): void {
  process.stdout.write(`${ctx.paths.redactConfig}\n`);
}

/** Opens redact.toml in $VISUAL/$EDITOR and validates the result. */
export async function runConfigEdit(ctx: CliContext): Promise<void> {
  const path = ctx.paths.redactConfig;
  if ((await readTextFile(path)) === null) {
    await writeFileAtomic(path, serializeRedactConfig(DEFAULT_CONFIG), {
      mode: 0o600,
      dirMode: 0o700,
    });
  }
  const editor =
    ctx.env.VISUAL || ctx.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
  const r = spawnSync(editor, [path], {
    stdio: "inherit",
    shell: process.platform === "win32" || /\s/.test(editor),
  });
  if (r.error) throw new CliError(`Could not start editor "${editor}": ${r.error.message}`);
  const text = (await readTextFile(path)) ?? "";
  try {
    const cfg = parseRedactConfig(text, path);
    await afterNerChange(ctx, cfg.ner);
    process.stdout.write("Saved. redact.toml is valid.\n");
  } catch (e) {
    throw new CliError(`${(e as Error).message}\nRun \`traces config edit\` again to fix it.`);
  }
}
