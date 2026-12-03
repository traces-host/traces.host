import { CLI_TOOL_NAMES, ENGLISH_WORDS } from "./dictionary.js";
import { COMMON_WORDS, TECH_TERMS } from "./words.js";

/**
 * Model and tool names. Both are structural strings (they also drive pricing and the tool
 * list), but they can carry an organization's name: fine-tuned model ids embed the org and a
 * suffix, cloud resource names embed account and project ids, and MCP tool names embed the
 * name the user gave the server.
 */

/**
 * Strips the private parts of model ids that have a known public core:
 * - OpenAI fine-tunes `ft:<base>:<org>:<suffix>:<id>` → `ft:<base>`;
 * - Bedrock ARNs `arn:aws:bedrock:<region>:<account>:<type>/<id>` → `<id>`;
 * - resource names `…projects/<p>/…/models/<X>` and `…accounts/<a>/models/<X>` → `<X>`
 *   (Fireworks' own public catalog, `accounts/fireworks/models/<X>`, is kept as written).
 * Anything else is returned unchanged. Either way the result still gets a full scan.
 */
export function normalizeModel(model: string): string {
  const ft = /^ft:([^:]+):/.exec(model);
  if (ft) return `ft:${ft[1]}`;
  if (/^arn:aws[\w-]*:bedrock:/i.test(model)) {
    const slash = model.lastIndexOf("/");
    if (slash >= 0 && slash < model.length - 1) return model.slice(slash + 1);
  }
  if (/^accounts\/fireworks\/models\/[^/]+$/i.test(model)) return model;
  const res = /(?:^|\/)(?:projects|accounts)\/[^/]+\/(?:[^/]+\/)*?models\/([^/]+)$/.exec(model);
  if (res) return res[1]!;
  return model;
}

/**
 * MCP servers whose names are public products, reference servers or well-known community
 * servers. Any other server name in an `mcp__<server>__<tool>` tool name is redacted. Compared
 * lowercase with `_` read as `-`; a `-mcp`/`mcp-` affix or a `-server` suffix is ignored
 * (`playwright-mcp`, `mcp-server-git`). Plain words (`context`, `browser`) need not be listed:
 * they are still redacted in the tool name when unlisted, but never through the rest of the
 * trace (`privateServerTerms`).
 */
export const PUBLIC_MCP_SERVERS: ReadonlySet<string> = new Set(
  `
  github gitlab bitbucket git gitea forgejo filesystem fetch memory time everything
  sequential-thinking sequentialthinking playwright puppeteer browserbase stagehand
  chrome-devtools claude-in-chrome computer-use context7 ide brave-search exa tavily perplexity
  perplexity-ask firecrawl jina kagi duckduckgo searxng serper serpapi bing linkup apify
  brightdata bright-data browserless hyperbrowser steel scrapeless oxylabs zenrows scrapingbee
  crawl4ai markitdown docling pandoc browser-use browsermcp browser-tools browsertools
  linear jira confluence atlassian asana trello clickup monday notion todoist airtable coda
  shortcut height basecamp ticktick things obsidian logseq raycast
  slack discord telegram whatsapp mattermost zulip gmail google-calendar google-drive gdrive
  google-sheets google-docs google-maps google-workspace outlook teams microsoft-365 office
  onedrive sharepoint onenote zoom calendly cal-com
  sentry datadog grafana prometheus newrelic honeycomb axiom logfire betterstack pagerduty
  opsgenie incident-io launchdarkly statsig growthbook posthog amplitude mixpanel segment
  figma framelink figma-context figma-dev-mode canva miro excalidraw tldraw penpot storybook
  stripe paypal square shopify plaid xero quickbooks hubspot salesforce zendesk freshdesk
  intercom mailchimp resend postmark mailgun sendgrid twilio elevenlabs
  supabase neon prisma postgres postgresql mysql mssql sqlite redis mongodb upstash firebase
  convex turso planetscale cockroachdb clickhouse snowflake bigquery duckdb motherduck
  elasticsearch opensearch pinecone qdrant weaviate chroma milvus neo4j hasura appwrite
  vercel netlify cloudflare cloudflare-docs cloudflare-bindings cloudflare-observability
  railway render heroku fly digitalocean aws aws-docs aws-documentation awslabs aws-api azure
  azure-devops gcp google-cloud gcloud docker kubernetes k8s helm terraform pulumi ansible
  argocd circleci buildkite jenkins sonarqube sonarcloud codacy snyk semgrep socket trivy
  hugging-face huggingface replicate fal openai anthropic gemini ollama langfuse langsmith
  wandb mlflow zapier make n8n pipedream ifttt box dropbox cloudinary
  deepwiki gitmcp ref ref-tools microsoft-docs microsoft-learn ms-learn mdn devdocs
  sourcegraph grep octocode serena language-server lsp tree-sitter ast-grep codanna
  shadcn shadcn-ui magic magic-ui magicui 21st-dev 21st-dev-magic tailwind tailwindcss
  iconify lucide mui chakra radix
  desktop-commander terminal shell ssh iterm applescript macos windows peekaboo screenpipe
  mobile mobile-mcp appium maestro android adb ios-simulator xcode xcodebuild
  xcodebuildmcp unity unity-mcp unreal godot blender blender-mcp
  mermaid mermaid-chart plantuml d2 drawio graphviz
  mem0 zep letta basic-memory knowledge-graph context browser magic-mcp
  youtube youtube-transcript spotify reddit twitter x bluesky mastodon hackernews
  hacker-news wikipedia arxiv pubmed semantic-scholar
`
    .split(/\s+/)
    .filter(Boolean),
);

function publicName(s: string): boolean {
  const base = s.replace(/^claude-ai-/, "");
  if (PUBLIC_MCP_SERVERS.has(s) || PUBLIC_MCP_SERVERS.has(base)) return true;
  // `playwright-mcp`, `mcp-server-git`, `figma-server`.
  const bare = base.replace(/^(?:mcp-(?:server-)?)|(?:-mcp(?:-server)?|-server)$/g, "");
  return bare !== base && bare.length > 0 && PUBLIC_MCP_SERVERS.has(bare);
}

/**
 * True for an allowlisted server, a claude.ai connector of one (`claude_ai_Slack`), or a
 * Claude Code plugin server whose plugin and server names are both allowlisted
 * (`plugin_playwright_playwright`).
 */
export function isPublicMcpServer(server: string): boolean {
  const s = server.toLowerCase().replace(/_/g, "-");
  if (publicName(s)) return true;
  if (!s.startsWith("plugin-")) return false;
  const rest = s.slice("plugin-".length);
  for (let i = rest.indexOf("-"); i > 0; i = rest.indexOf("-", i + 1))
    if (publicName(rest.slice(0, i)) && publicName(rest.slice(i + 1))) return true;
  return false;
}

/** Span of the server part of an `mcp__<server>__<tool>` name, or null for other names. */
export function mcpServerSpan(name: string): { start: number; end: number } | null {
  if (!name.startsWith("mcp__")) return null;
  const start = 5;
  const sep = name.indexOf("__", start);
  const end = sep < 0 ? name.length : sep;
  return end > start ? { start, end } : null;
}

/** Words that say nothing about whose server it is (`plugin_acme_tools` → only `acme`). */
const GENERIC_SERVER_WORDS = new Set(
  "tools tool server servers mcp api apis client clients local remote dev prod internal plugin plugins core main app apps service services data docs utils db search notes".split(
    " ",
  ),
);

/** A plain word: English, a technology or tool, or a word that says nothing about whose it is. */
function plainWord(lower: string): boolean {
  return (
    GENERIC_SERVER_WORDS.has(lower) ||
    COMMON_WORDS.has(lower) ||
    TECH_TERMS.has(lower) ||
    ENGLISH_WORDS.has(lower) ||
    CLI_TOOL_NAMES.has(lower) ||
    // Plurals: `contexts`, `browsers`, `refs`.
    (lower.endsWith("s") &&
      (ENGLISH_WORDS.has(lower.slice(0, -1)) || TECH_TERMS.has(lower.slice(0, -1))))
  );
}

function distinctiveWord(w: string): boolean {
  const lower = w.toLowerCase();
  return w.length >= 3 && !plainWord(lower) && !publicName(lower.replace(/_/g, "-"));
}

/**
 * Spellings of a private MCP server's name to redact everywhere in the trace, matched without
 * regard to case (docs/plans/PRODUCTION_READINESS_PLAN.md §R17): for each name its words joined
 * by `-`, `_`, a space and nothing (`megabank-internal`, `Megabank_Internal`, `Megabank Internal`,
 * `MegabankInternal`). For a claude.ai connector (`claude_ai_Megabank_Ledger`) that is the connector's
 * own name; for a Claude Code plugin server (`plugin_quillfeather_tools`) the plugin and server
 * names and each distinctive word in them. A name made only of common English, technical, tool or generic words (`context`,
 * `notes`, `postgres`, `browser-tools`) gives no term at all: it identifies no one, and
 * redacting it everywhere would wreck the code and prose that use the word.
 */
export function privateServerTerms(server: string): string[] {
  const out = new Set<string>();
  const add = (name: string) => {
    const words = name
      .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
      .split(/[-_ ]+/)
      .filter(Boolean);
    if (words.length === 0 || !words.some(distinctiveWord)) return;
    out.add(name);
    for (const sep of ["-", "_", " ", ""]) out.add(words.join(sep));
  };
  add(server);
  const connector = /^claude_ai_(.+)$/i.exec(server)?.[1];
  if (connector) add(connector);
  const plugin = /^plugin_(.+)$/i.exec(server)?.[1];
  if (plugin) {
    add(plugin);
    for (const w of plugin.split(/_/)) if (w.length >= 4 && distinctiveWord(w)) add(w);
  }
  return [...out].filter((v) => v.length >= 3);
}

/** Model vendors that OpenRouter's `~<vendor>/<model>-latest` aliases name. */
const MODEL_VENDORS = new Set(
  "anthropic openai google deepseek moonshotai x-ai z-ai meta-llama mistralai qwen nvidia cohere amazon microsoft minimax".split(
    " ",
  ),
);

/**
 * Drops the one detector hit that real model ids trigger: a `~vendor/` OpenRouter alias read
 * as a home-directory user. Everything else found in a model id stays.
 */
export function modelDetections<T extends { rule: string; start: number; end: number }>(
  model: string,
  dets: T[],
): T[] {
  return dets.filter(
    (d) =>
      !(
        d.rule === "tilde-user" &&
        d.start === 0 &&
        model[d.end] === "/" &&
        MODEL_VENDORS.has(model.slice(1, d.end).toLowerCase())
      ),
  );
}
