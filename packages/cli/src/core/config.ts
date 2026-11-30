import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { readTextFile, writeFileAtomic } from "../util/fs.js";

const Term = z.string().trim().min(1, "empty entries are not allowed").max(200);

/** Local NER model sizes: small = bert-base-NER, large = openai/privacy-filter. */
export const NER_MODEL_CHOICES = ["small", "large"] as const;
export const NerModelChoice = z.enum(NER_MODEL_CHOICES);
export type NerModelChoice = z.infer<typeof NerModelChoice>;

export const RedactConfigSchema = z
  .object({
    deny: z.array(Term).max(1000).default([]),
    allow: z.array(Term).max(1000).default([]),
    ner: z.boolean().default(true),
    ner_model: NerModelChoice.default("small"),
    keep_project_name: z.boolean().default(false),
  })
  .strict();

export type RedactConfig = z.infer<typeof RedactConfigSchema>;
export const CONFIG_KEYS = ["deny", "allow", "ner", "ner_model", "keep_project_name"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const DEFAULT_CONFIG: RedactConfig = {
  deny: [],
  allow: [],
  ner: true,
  ner_model: "small",
  keep_project_name: false,
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const HEADER = `# traces redaction settings (https://traces.host/docs/redaction)
# deny: extra terms always redacted (company, client and project names, internal domains)
# allow: terms never redacted (e.g. your public open-source project name)
# ner: run a local named-entity model (redaction happens only on this machine)
# ner_model: "small" (bert-base-NER, ~110 MB: person/org/location names) or
#            "large" (openai/privacy-filter, ~950 MB, ~4 GB RAM: names, emails, phones,
#            addresses, account numbers, private URLs, dates, secrets)
# keep_project_name: keep the project folder name instead of /workspace/project
`;

function formatIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => {
      const path = i.path.join(".");
      if (i.code === "unrecognized_keys") return `unknown key(s): ${i.keys.join(", ")}`;
      return path ? `${path}: ${i.message}` : i.message;
    })
    .join("; ");
}

export function parseRedactConfig(text: string, source = "redact.toml"): RedactConfig {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch (err) {
    throw new ConfigError(`${source}: invalid TOML: ${(err as Error).message.split("\n")[0]}`);
  }
  const r = RedactConfigSchema.safeParse(raw);
  if (!r.success) throw new ConfigError(`${source}: ${formatIssues(r.error)}`);
  return r.data;
}

export async function loadRedactConfig(path: string): Promise<RedactConfig> {
  const text = await readTextFile(path);
  if (text === null) return { ...DEFAULT_CONFIG, deny: [], allow: [] };
  return parseRedactConfig(text, path);
}

export function serializeRedactConfig(cfg: RedactConfig): string {
  return `${HEADER}\n${stringifyToml(cfg)}\n`;
}

export async function saveRedactConfig(path: string, cfg: RedactConfig): Promise<void> {
  const valid = RedactConfigSchema.parse(cfg);
  await writeFileAtomic(path, serializeRedactConfig(valid), { mode: 0o600, dirMode: 0o700 });
}

export function isConfigKey(key: string): key is ConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(key);
}

function parseBool(key: string, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (["true", "yes", "on", "1"].includes(v)) return true;
  if (["false", "no", "off", "0"].includes(v)) return false;
  throw new ConfigError(`${key} must be true or false (got "${value}")`);
}

/** Splits `a, b` and multiple CLI args into a de-duplicated list. */
function parseList(values: string[]): string[] {
  const items = values
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  return [...new Set(items)];
}

/** Applies `traces config set <key> <values...>` and validates the result. */
export function setConfigValue(cfg: RedactConfig, key: string, values: string[]): RedactConfig {
  if (!isConfigKey(key))
    throw new ConfigError(`unknown key "${key}" (expected one of: ${CONFIG_KEYS.join(", ")})`);
  const next: RedactConfig = { ...cfg, deny: [...cfg.deny], allow: [...cfg.allow] };
  if (key === "deny" || key === "allow") next[key] = parseList(values);
  else if (key === "ner_model") {
    const v = values.length === 1 ? values[0]!.trim().toLowerCase() : "";
    const r = NerModelChoice.safeParse(v);
    if (!r.success)
      throw new ConfigError(`ner_model must be one of: ${NER_MODEL_CHOICES.join(", ")}`);
    next.ner_model = r.data;
  } else {
    if (values.length !== 1) throw new ConfigError(`${key} takes exactly one value (true/false)`);
    next[key] = parseBool(key, values[0]!);
  }
  const r = RedactConfigSchema.safeParse(next);
  if (!r.success) throw new ConfigError(formatIssues(r.error));
  return r.data;
}

/** `traces config add|remove deny <term...>` */
export function editConfigList(
  cfg: RedactConfig,
  key: string,
  op: "add" | "remove",
  values: string[],
): RedactConfig {
  if (key !== "deny" && key !== "allow")
    throw new ConfigError(`${op} works on deny or allow, not "${key}"`);
  const items = parseList(values);
  if (items.length === 0) throw new ConfigError(`nothing to ${op}`);
  const current = cfg[key];
  const list =
    op === "add"
      ? [...new Set([...current, ...items])]
      : current.filter((v) => !items.some((i) => i.toLowerCase() === v.toLowerCase()));
  return setConfigValue(cfg, key, list.length ? list : []);
}

export function formatConfigValue(cfg: RedactConfig, key: ConfigKey): string {
  const v = cfg[key];
  return Array.isArray(v) ? v.join("\n") : String(v);
}
