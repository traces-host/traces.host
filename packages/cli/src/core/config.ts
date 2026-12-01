import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { readTextFile, writeFileAtomic } from "../util/fs.js";

const Term = z.string().trim().min(1, "empty entries are not allowed").max(200);

/**
 * How hard local NER looks: low runs the small model (bert-base-NER); high runs it together
 * with the large model (openai/privacy-filter) and needs both downloaded.
 */
export const STRENGTHS = ["low", "high"] as const;
export const Strength = z.enum(STRENGTHS);
export type Strength = z.infer<typeof Strength>;

/** `ner_model` (older CLIs) picked one model; each maps to the strength that runs it. */
const LEGACY_NER_MODEL: Record<string, Strength> = { small: "low", large: "high" };

/**
 * Reads an older `ner_model = "small"|"large"` as `strength`. The file is rewritten without it
 * the next time it is saved. An unrecognized value is left in place so parsing reports it.
 */
function migrateLegacyConfig(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (!("ner_model" in obj)) return raw;
  const { ner_model, ...rest } = obj;
  if (typeof ner_model !== "string" || !Object.hasOwn(LEGACY_NER_MODEL, ner_model)) return raw;
  return "strength" in rest ? rest : { ...rest, strength: LEGACY_NER_MODEL[ner_model] };
}

const RedactConfigObject = z
  .object({
    deny: z.array(Term).max(1000).default([]),
    allow: z.array(Term).max(1000).default([]),
    ner: z.boolean().default(true),
    strength: Strength.default("low"),
    keep_project_name: z.boolean().default(false),
  })
  .strict();

export const RedactConfigSchema = z.preprocess(migrateLegacyConfig, RedactConfigObject);

export type RedactConfig = z.infer<typeof RedactConfigObject>;
export const CONFIG_KEYS = ["deny", "allow", "ner", "strength", "keep_project_name"] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const DEFAULT_CONFIG: RedactConfig = {
  deny: [],
  allow: [],
  ner: true,
  strength: "low",
  keep_project_name: false,
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const HEADER = `# traces redaction settings (https://traces.host/docs/redaction)
# deny: extra terms always redacted (company, client and project names, internal domains)
# allow: terms never redacted (e.g. your public open-source project name)
# ner: run a local named-entity model (redaction happens only on this machine)
# strength: "low" runs the small NER model (bert-base-NER, ~110 MB: person/org/location names);
#           "high" also runs the large one (openai/privacy-filter, ~950 MB more, ~4 GB RAM:
#           names, emails, phones, addresses, account numbers, private URLs, dates, secrets)
#           and needs both downloaded
# keep_project_name: keep the project folder name instead of /workspace/project
`;

function formatIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => {
      const path = i.path.join(".");
      if (i.code === "unrecognized_keys") {
        if (i.keys.includes("ner_model"))
          return `ner_model was replaced by strength (${STRENGTHS.map((v) => `"${v}"`).join(" or ")})`;
        return `unknown key(s): ${i.keys.join(", ")}`;
      }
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
  else if (key === "strength") {
    const v = values.length === 1 ? values[0]!.trim().toLowerCase() : "";
    const r = Strength.safeParse(v);
    if (!r.success) throw new ConfigError(`strength must be one of: ${STRENGTHS.join(", ")}`);
    next.strength = r.data;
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
