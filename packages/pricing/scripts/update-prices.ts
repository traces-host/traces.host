/**
 * Regenerates src/data/prices.generated.ts from two MIT-licensed public price lists:
 *
 *   - LiteLLM  model_prices_and_context_window.json  (https://github.com/BerriAI/litellm)
 *   - models.dev  api.json                            (https://models.dev, https://github.com/anomalyco/models.dev)
 *
 *   pnpm --filter @traces-host/pricing update-prices [--litellm-commit <sha>]
 *        [--litellm-file <path>] [--modelsdev-file <path>]
 *
 * Without --litellm-commit the current `main` commit is resolved and pinned in the output header.
 * models.dev has no versioned download, so the sha256 of the fetched api.json is recorded instead.
 * The --*-file options read local copies (offline or reproducible runs).
 *
 * Only text-generation models with an input and output price are kept. Prices are converted
 * to USD per 1M tokens. When both sources list the same provider + model id, LiteLLM wins (it
 * carries long-context tiers more consistently); models.dev fills everything else. Entries of
 * one provider that share a base model name and identical prices (Bedrock regional copies such
 * as us./eu./apac.) are collapsed into one, since lookups strip those prefixes anyway.
 *
 * Upstream content is untrusted data: every field is validated and strings are emitted with
 * JSON.stringify.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { modelKeys, STAGE } from "../src/normalize.js";
import { normalizeProvider } from "../src/providers.js";
import { entryToRow, type PriceEntry, type PriceTier } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "../src/data/prices.generated.ts");
const MODELS_DEV_URL = "https://models.dev/api.json";
const LITELLM_REPO = "BerriAI/litellm";
const LITELLM_PATH = "model_prices_and_context_window.json";
const LITELLM_MODES = new Set(["chat", "responses", "completion"]);
/** Anything above this (USD per 1M tokens) is treated as bad data. */
const MAX_PRICE = 10_000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function fetchText(url: string, accept?: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "user-agent": "traces-host-pricing-updater", ...(accept ? { accept } : {}) },
  });
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`);
  return res.text();
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A finite, non-negative, plausible price; null otherwise. */
function price(v: unknown, scale: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  const p = Number((v * scale).toPrecision(10));
  return p <= MAX_PRICE ? p : null;
}

function validId(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= 200 &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters
    !/[\u0000-\u001f\u007f`]/.test(v)
  );
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// ---------------------------------------------------------------------------------------------
// LiteLLM: per-token prices, provider in `litellm_provider`, tiers as `*_above_<N>k_tokens`.

function fromLitellm(json: unknown): PriceEntry[] {
  if (!isRecord(json)) throw new Error("LiteLLM: expected an object");
  const out: PriceEntry[] = [];
  for (const [key, v] of Object.entries(json)) {
    if (key === "sample_spec" || !isRecord(v) || !validId(key)) continue;
    if (typeof v.mode !== "string" || !LITELLM_MODES.has(v.mode)) continue;
    const input = price(v.input_cost_per_token, 1e6);
    const output = price(v.output_cost_per_token, 1e6);
    if (input === null || output === null) continue;
    const slash = key.indexOf("/");
    const rawProvider =
      typeof v.litellm_provider === "string" && v.litellm_provider
        ? v.litellm_provider
        : slash > 0
          ? key.slice(0, slash)
          : null;
    if (!rawProvider) continue;
    const provider = normalizeProvider(rawProvider);
    // "fireworks_ai/accounts/…" → "accounts/…": store ids the way the provider names them.
    const id =
      slash > 0 && normalizeProvider(key.slice(0, slash)) === provider ? key.slice(slash + 1) : key;
    if (!validId(id)) continue;

    const tiers: PriceTier[] = [];
    for (const k of Object.keys(v)) {
      const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(k);
      if (!m) continue;
      const n = m[1]!;
      const tIn = price(v[k], 1e6);
      if (tIn === null) continue;
      tiers.push({
        above: Number(n) * 1000,
        input: tIn,
        output: price(v[`output_cost_per_token_above_${n}k_tokens`], 1e6) ?? output,
        cacheRead: price(v[`cache_read_input_token_cost_above_${n}k_tokens`], 1e6),
        cacheWrite: price(v[`cache_creation_input_token_cost_above_${n}k_tokens`], 1e6),
      });
    }
    tiers.sort((a, b) => a.above - b.above);
    const reasoning = price(v.output_cost_per_reasoning_token, 1e6);
    out.push({
      provider,
      id,
      input,
      output,
      cacheRead: price(v.cache_read_input_token_cost, 1e6),
      cacheWrite: price(v.cache_creation_input_token_cost, 1e6),
      reasoning: reasoning === output ? null : reasoning,
      tiers,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// models.dev: { [provider]: { models: { [id]: { cost: { input, output, cache_read, … } } } } },
// prices already per 1M tokens.

function fromModelsDev(json: unknown): PriceEntry[] {
  if (!isRecord(json)) throw new Error("models.dev: expected an object");
  const out: PriceEntry[] = [];
  for (const [pid, p] of Object.entries(json)) {
    if (!isRecord(p) || !isRecord(p.models) || !validId(pid)) continue;
    const provider = normalizeProvider(pid);
    for (const [mid, m] of Object.entries(p.models)) {
      if (!isRecord(m) || !isRecord(m.cost)) continue;
      const outputs = isRecord(m.modalities) ? m.modalities.output : undefined;
      if (Array.isArray(outputs) && !outputs.includes("text")) continue;
      const id = validId(m.id) ? m.id : mid;
      if (!validId(id)) continue;
      const c = m.cost;
      const input = price(c.input, 1);
      const output = price(c.output, 1);
      if (input === null || output === null) continue;

      const tiers: PriceTier[] = [];
      const rawTiers = Array.isArray(c.tiers) ? c.tiers : [];
      for (const t of rawTiers) {
        if (!isRecord(t) || !isRecord(t.tier) || t.tier.type !== "context") continue;
        const above = typeof t.tier.size === "number" ? t.tier.size : null;
        const tIn = price(t.input, 1);
        if (above === null || !Number.isInteger(above) || above <= 0 || tIn === null) continue;
        tiers.push({
          above,
          input: tIn,
          output: price(t.output, 1) ?? output,
          cacheRead: price(t.cache_read, 1),
          cacheWrite: price(t.cache_write, 1),
        });
      }
      if (tiers.length === 0 && isRecord(c.context_over_200k)) {
        const t = c.context_over_200k;
        const tIn = price(t.input, 1);
        if (tIn !== null)
          tiers.push({
            above: 200_000,
            input: tIn,
            output: price(t.output, 1) ?? output,
            cacheRead: price(t.cache_read, 1),
            cacheWrite: price(t.cache_write, 1),
          });
      }
      tiers.sort((a, b) => a.above - b.above);
      const reasoning = price(c.reasoning, 1);
      out.push({
        provider,
        id,
        input,
        output,
        cacheRead: price(c.cache_read, 1),
        cacheWrite: price(c.cache_write, 1),
        reasoning: reasoning === output ? null : reasoning,
        tiers,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

function isFree(e: PriceEntry): boolean {
  return e.input === 0 && e.output === 0 && !e.tiers.some((t) => t.input > 0 || t.output > 0);
}

/** Base model name (route, region and vendor prefixes stripped) used to collapse duplicates. */
function baseKey(id: string): string {
  const keys = modelKeys(id).keys.filter((k) => k.stage <= STAGE.base);
  return keys[keys.length - 1]!.key;
}

function merge(primary: PriceEntry[], secondary: PriceEntry[]): PriceEntry[] {
  const byId = new Map<string, PriceEntry>();
  for (const list of [primary, secondary])
    for (const e of list) {
      // Zero-priced listings are subscription/free-tier aggregators or local runtimes; an
      // estimate of $0 from them would be misleading. (`:free` ids are handled at lookup.)
      if (isFree(e)) continue;
      const k = `${e.provider}\u0000${e.id.toLowerCase()}`;
      if (!byId.has(k)) byId.set(k, e);
    }

  const groups = new Map<string, PriceEntry>();
  for (const e of byId.values()) {
    const signature = JSON.stringify(entryToRow({ ...e, provider: "", id: "" }));
    const k = `${e.provider}\u0000${baseKey(e.id)}\u0000${signature}`;
    const prev = groups.get(k);
    if (!prev || e.id.length < prev.id.length || (e.id.length === prev.id.length && e.id < prev.id))
      groups.set(k, e);
  }
  return [...groups.values()].sort((a, b) =>
    a.provider === b.provider
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.provider < b.provider
        ? -1
        : 1,
  );
}

async function main() {
  const litellmFile = arg("--litellm-file");
  const modelsDevFile = arg("--modelsdev-file");
  let commit = arg("--litellm-commit") ?? null;
  if (!litellmFile && !commit) {
    const meta = JSON.parse(
      await fetchText(
        `https://api.github.com/repos/${LITELLM_REPO}/commits/main`,
        "application/vnd.github+json",
      ),
    ) as { sha?: unknown };
    if (typeof meta.sha !== "string" || !/^[0-9a-f]{40}$/.test(meta.sha))
      throw new Error("Could not resolve the LiteLLM main commit");
    commit = meta.sha;
  }
  const litellmText = litellmFile
    ? readFileSync(litellmFile, "utf8")
    : await fetchText(
        `https://raw.githubusercontent.com/${LITELLM_REPO}/${commit}/${LITELLM_PATH}`,
      );
  const modelsDevText = modelsDevFile
    ? readFileSync(modelsDevFile, "utf8")
    : await fetchText(MODELS_DEV_URL);

  const litellm = fromLitellm(JSON.parse(litellmText));
  const modelsDev = fromModelsDev(JSON.parse(modelsDevText));
  const entries = merge(litellm, modelsDev);
  if (entries.length < 1000)
    throw new Error(`Only ${entries.length} prices parsed; refusing to write`);

  const rows = entries.map((e) => JSON.stringify(entryToRow(e)));
  const generatedAt = new Date().toISOString().slice(0, 10);
  const dataVersion = `${generatedAt}.${sha256(rows.join("\n")).slice(0, 8)}`;
  const sources = [
    {
      name: "LiteLLM",
      url: `https://github.com/${LITELLM_REPO}/blob/${commit ?? "local"}/${LITELLM_PATH}`,
      version: commit ? commit : `local sha256:${sha256(litellmText).slice(0, 16)}`,
      entries: litellm.length,
    },
    {
      name: "models.dev",
      url: MODELS_DEV_URL,
      version: `sha256:${sha256(modelsDevText).slice(0, 16)}`,
      entries: modelsDev.length,
    },
  ];

  const src = `// GENERATED by scripts/update-prices.ts on ${generatedAt}. Do not edit by hand; use src/overrides.ts.
// Sources (MIT, see THIRD_PARTY_NOTICES.md):
${sources.map((s) => `//   ${s.name} ${s.version} (${s.entries} usable entries)`).join("\n")}
// Rows: [provider, id, input, output, cacheRead, cacheWrite, reasoning, tiers] in USD per 1M tokens;
// tiers: [aboveTokens, input, output, cacheRead, cacheWrite][] or 0.
/* eslint-disable */
import type { PriceRow } from "../types.js";

export const PRICES_GENERATED_AT = ${JSON.stringify(generatedAt)};
export const PRICES_DATA_VERSION = ${JSON.stringify(dataVersion)};
export const PRICES_SOURCES: readonly { name: string; url: string; version: string }[] = ${JSON.stringify(
    sources.map(({ name, url, version }) => ({ name, url, version })),
  )};

export const PRICE_ROWS: readonly PriceRow[] = [
${rows.join(",\n")},
];
`;
  writeFileSync(OUT, src);
  const providers = new Set(entries.map((e) => e.provider));
  console.log(
    `Wrote ${entries.length} prices across ${providers.size} providers (LiteLLM ${litellm.length}, models.dev ${modelsDev.length}) → ${OUT}`,
  );
}

await main();
