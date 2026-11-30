import { normalizeProvider, ROUTE_PROVIDERS } from "./providers.js";

/**
 * Model ids arrive in many spellings for the same model:
 *
 *   claude-sonnet-4-5-20250929                     Anthropic API (Claude Code)
 *   anthropic/claude-sonnet-4.5                    OpenRouter
 *   openrouter/anthropic/claude-sonnet-4.5         LiteLLM-style route prefix
 *   us.anthropic.claude-sonnet-4-5-20250929-v1:0   Bedrock cross-region inference profile
 *   claude-sonnet-4-5@20250929                     Vertex AI
 *   accounts/fireworks/models/llama-v3p1-70b-instruct   Fireworks
 *   models/gemini-2.5-pro                          Gemini API resource name
 *   claude-opus-4-6[1m]                            Claude Code context-window suffix
 *
 * `modelKeys` produces progressively looser lookup keys ("stages"). The price index registers
 * every entry under the same keys, so a query matches an entry when they share any key; the
 * stage numbers rank how loose the match was.
 */
export interface ModelKeys {
  /** Distinct keys, most exact first. */
  keys: { key: string; stage: number }[];
  /** Provider implied by the id itself (route prefix, Bedrock/Vertex/Fireworks shape). */
  hint: string | null;
  /** OpenRouter `:free` variant (billed at $0). */
  free: boolean;
}

/** Stage numbers (exported for tests and ranking). */
export const STAGE = {
  exact: 0,
  route: 1,
  base: 2,
  suffix: 3,
  separators: 4,
  date: 5,
} as const;

const REGION_PREFIX = /^(?:us|eu|apac|ap|global|jp|au|ca|sa|us-gov|eu-gov)\./;
/** Bedrock model ids: `<vendor>.<model>` (optionally behind a region prefix). */
const DOT_VENDOR =
  /^(?:anthropic|meta|amazon|mistral|cohere|ai21|deepseek|qwen|openai|writer|moonshot|moonshotai|minimax|google|nvidia|zai|twelvelabs|stability)\./;
const VARIANT_SUFFIX = /:(?:free|beta|thinking|extended|nitro|floor|online|exacto|latest)$/;
const BEDROCK_VERSION = /-v\d+(?::\d+)?$/;
const BEDROCK_COLON_VERSION = /-v\d+:\d+$/;
const VERTEX_VERSION = /@[\w.-]+$/;
const DATE_SUFFIX = /-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest)$/;
const BRACKET_SUFFIX = /\[[^\]]*\]$/;

function canonicalSeparators(s: string): string {
  return s
    .replace(/(\d)p(\d)/g, "$1-$2") // Fireworks: v3p1 → v3-1
    .replace(/[._:\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function modelKeys(raw: string): ModelKeys {
  const keys: { key: string; stage: number }[] = [];
  const seen = new Set<string>();
  const add = (key: string, stage: number) => {
    if (key && !seen.has(key)) {
      seen.add(key);
      keys.push({ key, stage });
    }
  };

  let s = raw.trim().toLowerCase().replace(BRACKET_SUFFIX, "").trim();
  let hint: string | null = null;
  const free = /:free$/.test(s);
  add(s, STAGE.exact);

  // 1. Route prefixes: openrouter/, fireworks_ai/, bedrock/, together_ai/, anthropic/, …
  for (;;) {
    const slash = s.indexOf("/");
    if (slash <= 0) break;
    const provider = normalizeProvider(s.slice(0, slash));
    if (!ROUTE_PROVIDERS.has(provider)) break;
    hint ??= provider;
    s = s.slice(slash + 1);
  }
  if (s.includes("accounts/fireworks/")) hint ??= "fireworks";
  add(s, STAGE.route);

  // 2. Base model name: last path segment, minus Bedrock region and vendor prefixes.
  s = s.slice(s.lastIndexOf("/") + 1);
  const bedrockShaped = REGION_PREFIX.test(s) || DOT_VENDOR.test(s.replace(REGION_PREFIX, ""));
  if (bedrockShaped) hint ??= "bedrock";
  s = s.replace(REGION_PREFIX, "").replace(DOT_VENDOR, "");
  add(s, STAGE.base);

  // 3. Version/variant suffixes: Vertex @20250929, Bedrock -v1:0, OpenRouter :free / :thinking.
  if (VERTEX_VERSION.test(s)) hint ??= "vertex";
  s = s
    .replace(VERTEX_VERSION, "")
    .replace(VARIANT_SUFFIX, "")
    .replace(bedrockShaped ? BEDROCK_VERSION : BEDROCK_COLON_VERSION, "");
  add(s, STAGE.suffix);

  // 4. Separators: claude-sonnet-4.5 ≡ claude-sonnet-4-5, llama-v3p1 ≡ llama-v3-1.
  s = canonicalSeparators(s);
  add(s, STAGE.separators);

  // 5. Release dates: -20250929, -2024-08-06, -latest (only when nothing more exact matched).
  add(s.replace(DATE_SUFFIX, ""), STAGE.date);

  return { keys, hint, free };
}
