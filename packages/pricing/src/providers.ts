/**
 * Provider names differ between LiteLLM (`fireworks_ai`, `bedrock_converse`, `vertex_ai-anthropic_models`),
 * models.dev (`fireworks-ai`, `amazon-bedrock`, `google-vertex`) and model-id prefixes (`fireworks/`,
 * `together_ai/`). Everything is mapped to one spelling here.
 */
const ALIASES: Record<string, string> = {
  "fireworks-ai": "fireworks",
  "amazon-bedrock": "bedrock",
  "bedrock-converse": "bedrock",
  "bedrock-mantle": "bedrock",
  "aws-bedrock": "bedrock",
  gemini: "google",
  "google-ai-studio": "google",
  "google-vertex": "vertex",
  "google-vertex-anthropic": "vertex",
  "vertex-ai": "vertex",
  vertexai: "vertex",
  "azure-ai": "azure",
  "azure-openai": "azure",
  "azure-cognitive-services": "azure",
  "together-ai": "together",
  togetherai: "together",
  "x-ai": "xai",
  grok: "xai",
  "cohere-chat": "cohere",
  moonshotai: "moonshot",
  "moonshot-ai": "moonshot",
  "novita-ai": "novita",
  "vercel-ai-gateway": "vercel",
  dashscope: "alibaba",
  mistralai: "mistral",
  "deepseek-ai": "deepseek",
  "meta-llama": "meta",
  "meta-llama-api": "meta",
  zhipu: "zai",
  "z-ai": "zai",
};

/** Lowercases, unifies `_`/`-`, and applies the alias table. */
export function normalizeProvider(raw: string): string {
  let p = raw.trim().toLowerCase().replace(/_/g, "-");
  if (p.startsWith("vertex-ai-")) p = "vertex"; // vertex_ai-language-models, vertex_ai-anthropic_models, …
  return ALIASES[p] ?? p;
}

/**
 * Tie-break when several providers list the same model: the model's own vendor first, then the
 * big clouds, then routers and inference hosts. Unlisted providers come after all of these.
 */
export const PROVIDER_PRIORITY: readonly string[] = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "mistral",
  "deepseek",
  "moonshot",
  "zai",
  "alibaba",
  "minimax",
  "cohere",
  "ai21",
  "perplexity",
  "vertex",
  "bedrock",
  "azure",
  "openrouter",
  "fireworks",
  "together",
  "groq",
  "cerebras",
  "deepinfra",
  "nebius",
  "novita",
  "baseten",
  "vercel",
];

const PRIORITY_INDEX = new Map(PROVIDER_PRIORITY.map((p, i) => [p, i]));

export function providerRank(provider: string): number {
  return PRIORITY_INDEX.get(provider) ?? PROVIDER_PRIORITY.length;
}

/**
 * Leading path segments of a model id that name where the request was routed
 * (`openrouter/…`, `fireworks_ai/…`, `bedrock/…`) or whose vendor it is (`anthropic/…`).
 * They are stripped during matching and the provider they name is preferred.
 */
export const ROUTE_PROVIDERS: ReadonlySet<string> = new Set([
  ...PROVIDER_PRIORITY,
  "sambanova",
  "hyperbolic",
  "databricks",
  "ollama",
  "lmstudio",
  "lambda-ai",
  "nvidia",
  "nvidia-nim",
  "replicate",
  "anyscale",
  "featherless",
  "chutes",
  "friendli",
  "inference-net",
  "requesty",
  "meta",
]);
