/**
 * redact.toml: the same schema and defaults as the traces CLI (packages/cli/src/core/config.ts),
 * validated by hand so the bundle doesn't need the CLI's zod schema.
 */
import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import { RedactConfigError } from "./errors.js";

export const NER_MODEL_CHOICES = ["small", "large"] as const;
export type NerModelChoice = (typeof NER_MODEL_CHOICES)[number];

export interface RedactConfig {
  deny: string[];
  allow: string[];
  ner: boolean;
  ner_model: NerModelChoice;
  keep_project_name: boolean;
}

export const CONFIG_KEYS = ["deny", "allow", "ner", "ner_model", "keep_project_name"] as const;

export function defaultRedactConfig(): RedactConfig {
  return { deny: [], allow: [], ner: true, ner_model: "small", keep_project_name: false };
}

const MAX_TERMS = 1000;
const MAX_TERM_LENGTH = 200;

function terms(key: string, v: unknown, issues: string[]): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    issues.push(`${key}: expected an array of strings`);
    return [];
  }
  if (v.length > MAX_TERMS) issues.push(`${key}: at most ${MAX_TERMS} entries`);
  const out: string[] = [];
  v.forEach((item, i) => {
    if (typeof item !== "string") {
      issues.push(`${key}.${i}: expected a string`);
      return;
    }
    const t = item.trim();
    if (!t) issues.push(`${key}.${i}: empty entries are not allowed`);
    else if (t.length > MAX_TERM_LENGTH)
      issues.push(`${key}.${i}: at most ${MAX_TERM_LENGTH} characters`);
    else out.push(t);
  });
  return out;
}

function bool(key: string, v: unknown, fallback: boolean, issues: string[]): boolean {
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") {
    issues.push(`${key}: expected a boolean`);
    return fallback;
  }
  return v;
}

export function parseRedactConfig(text: string, source = "redact.toml"): RedactConfig {
  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch (err) {
    throw new RedactConfigError(
      `${source}: invalid TOML: ${(err as Error).message.split("\n")[0]}`,
    );
  }
  const obj = raw as Record<string, unknown>;
  const issues: string[] = [];
  const unknown = Object.keys(obj).filter((k) => !(CONFIG_KEYS as readonly string[]).includes(k));
  if (unknown.length) issues.push(`unknown key(s): ${unknown.join(", ")}`);
  const cfg = defaultRedactConfig();
  cfg.deny = terms("deny", obj.deny, issues);
  cfg.allow = terms("allow", obj.allow, issues);
  cfg.ner = bool("ner", obj.ner, true, issues);
  cfg.keep_project_name = bool("keep_project_name", obj.keep_project_name, false, issues);
  if (obj.ner_model !== undefined) {
    if ((NER_MODEL_CHOICES as readonly unknown[]).includes(obj.ner_model))
      cfg.ner_model = obj.ner_model as NerModelChoice;
    else issues.push(`ner_model: expected one of ${NER_MODEL_CHOICES.join(", ")}`);
  }
  if (issues.length) throw new RedactConfigError(`${source}: ${issues.join("; ")}`);
  return cfg;
}

/** Missing file → defaults. Invalid file → RedactConfigError (never silently ignored). */
export async function loadRedactConfig(path: string): Promise<RedactConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return defaultRedactConfig();
    throw new RedactConfigError(`${path}: ${(err as Error).message}`);
  }
  return parseRedactConfig(text, path);
}
