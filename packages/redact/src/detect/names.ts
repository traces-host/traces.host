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
 * MCP servers whose names are public products or reference servers. Any other server name in
 * an `mcp__<server>__<tool>` tool name is redacted. Compared lowercase with `_` read as `-`.
 */
export const PUBLIC_MCP_SERVERS: ReadonlySet<string> = new Set(
  `
  github gitlab bitbucket git filesystem fetch memory time everything sequential-thinking
  sequentialthinking playwright puppeteer browserbase chrome-devtools claude-in-chrome
  computer-use context7 ide brave-search exa tavily perplexity firecrawl
  linear jira confluence atlassian asana trello clickup monday notion todoist airtable
  slack discord telegram gmail google-calendar google-drive gdrive google-maps outlook teams
  sentry datadog grafana pagerduty figma canva miro stripe paypal square shopify
  supabase neon prisma postgres sqlite redis mongodb upstash firebase
  vercel netlify cloudflare railway render heroku aws azure gcp docker kubernetes
  hugging-face huggingface zapier hubspot intercom twilio sendgrid box dropbox
`
    .split(/\s+/)
    .filter(Boolean),
);

function publicName(s: string): boolean {
  return PUBLIC_MCP_SERVERS.has(s) || PUBLIC_MCP_SERVERS.has(s.replace(/^claude-ai-/, ""));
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
