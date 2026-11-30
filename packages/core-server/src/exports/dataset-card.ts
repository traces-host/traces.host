/** README.md (Hugging Face dataset card) and manifest.json for export zips (PLAN §14). */
import { SCHEMA_ID } from "@traces-host/format";

export interface ShardInfo {
  path: string;
  traces: number;
  bytes: number;
  sha256: string;
}

export interface ExportManifest {
  name: string;
  schema: typeof SCHEMA_ID;
  format: "canonical" | "openai-chat";
  includeReasoning: boolean;
  /** "surrogates": placeholders replaced by synthetic values; "placeholders": kept. */
  replacements: "surrogates" | "placeholders";
  /** Generator version when `replacements` is "surrogates" (e.g. "surrogates@1"). */
  surrogateVersion?: string;
  exportId: string;
  createdAt: string;
  exportedAt: string;
  source:
    | {
        type: "collection";
        collection: {
          id: string;
          /** Repo name (`owner/name` on traces.host); older manifests omit it. */
          name?: string;
          tags?: string[];
          title: string;
          description: string | null;
          url: string;
          owner: string;
        };
      }
    | { type: "filter" };
  filters: Record<string, unknown>;
  counts: {
    traces: number;
    excluded: number;
    excludedReasons: Record<string, number>;
    shards: number;
    bytes: number;
  };
  shards: ShardInfo[];
  traces: { id: string; revision: number }[];
  license: "CC0-1.0";
  generator: string;
}

const pad5 = (n: number) => String(n).padStart(5, "0");

/** HF-style shard name; the shard count is fixed up front (see planShards). */
export function shardPath(index: number, total: number): string {
  return `data/train-${pad5(index)}-of-${pad5(total)}.jsonl`;
}

/**
 * Greedy sequential sharding by known canonical sizes, so the total shard count is known before
 * any shard is named. Always returns at least one (possibly empty) shard.
 */
export function planShards<T extends { sizeBytes: number }>(
  items: T[],
  targetBytes: number,
): T[][] {
  const shards: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const it of items) {
    if (cur.length > 0 && size + it.sizeBytes > targetBytes) {
      shards.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += it.sizeBytes;
  }
  if (cur.length > 0 || shards.length === 0) shards.push(cur);
  return shards;
}

function sizeCategory(n: number): string {
  if (n < 1_000) return "n<1K";
  if (n < 10_000) return "1K<n<10K";
  if (n < 100_000) return "10K<n<100K";
  return "100K<n<1M";
}

/** YAML-safe scalar (JSON strings are valid YAML double-quoted scalars). */
const y = (s: string) => JSON.stringify(s);

/** Escapes text that ends up in Markdown so untrusted titles can't inject links/HTML. */
function md(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+!<>|]/g, (c) => `\\${c}`).replace(/\r?\n/g, " ");
}

function redactedValuesSection(m: ExportManifest): string[] {
  if (m.replacements !== "surrogates") {
    return [
      "## Redacted values",
      "",
      "Redacted values appear as typed placeholders, for example `[REDACTED_EMAIL_1]`,",
      "`[REDACTED_SECRET_AWS_ACCESS_KEY_1]` or `[REDACTED_FILE_CONTENT: .env]`. The same original value",
      "always has the same placeholder within one trace. Format hints for generating your own",
      "replacements are in each trace's `redaction.shapes` (canonical format).",
      "",
    ];
  }
  const where =
    m.format === "canonical" ? "`redaction.surrogates.map`" : "the top-level `surrogates.map`";
  return [
    "## Redacted values",
    "",
    `Every redacted value was replaced by a **synthetic** value (\`${m.surrogateVersion ?? "surrogates"}\`), so the`,
    "text reads naturally for training. None of these values belong to a real person or account:",
    "",
    "- emails use reserved domains (`example.com`, `example.org`, `example.net`, `*.example.com`);",
    "- phone numbers use ranges reserved for fiction (NANP 555-01xx, Ofcom drama numbers, ACMA 5550 xxxx),",
    "  other countries keep the original layout with random digits;",
    "- IP addresses come from the documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32);",
    "- card numbers are public test numbers, SSNs are never-issued numbers, IBANs are registry examples;",
    "- names, organizations, places, usernames and hosts are invented from word lists;",
    "- secrets keep their provider prefix, length and alphabet but are random (they authenticate nothing);",
    "- whole files that were withheld read `<contents of FILE omitted>`.",
    "",
    "Replacements are consistent within a trace (the same original value always becomes the same synthetic",
    "value, and the uploader's own name, email and username form one coherent persona) and deterministic per",
    `trace id. Each trace lists its replacements in ${where} (placeholder → synthetic value),`,
    "so you can locate, mask or revert them.",
    "",
  ];
}

export function renderDatasetCard(
  m: ExportManifest,
  appUrl: string,
  extras: { readme?: string | null } = {},
): string {
  const title =
    m.source.type === "collection"
      ? `${m.source.collection.title} (traces.host collection)`
      : "traces.host search export";
  const fm = [
    "---",
    "license: cc0-1.0",
    `pretty_name: ${y(title)}`,
    "task_categories:",
    "- text-generation",
    "tags:",
    "- agent-traces",
    "- coding-agents",
    "- tool-use",
    "- traces.host",
    ...(m.source.type === "collection"
      ? (m.source.collection.tags ?? [])
          .filter((t) => /^[a-z0-9][a-z0-9-]*$/.test(t))
          .map((t) => `- ${t}`)
      : []),
    m.format === "openai-chat" ? "- chat" : `- ${y(SCHEMA_ID)}`,
    "size_categories:",
    `- ${sizeCategory(m.counts.traces)}`,
    "configs:",
    "- config_name: default",
    "  data_files:",
    "  - split: train",
    "    path: data/train-*.jsonl",
    "---",
  ].join("\n");

  const lines: string[] = [fm, "", `# ${md(title)}`, ""];
  if (m.source.type === "collection") {
    const c = m.source.collection;
    if (c.description) lines.push(md(c.description), "");
    lines.push(
      `Source: [${md(c.title)}](${c.url}) by \`${c.owner.replace(/`/g, "")}\` on traces.host.`,
      "",
    );
    const readme = extras.readme?.trim();
    if (readme) lines.push("## About this collection", "", readme, "");
  } else {
    lines.push(`Exported from a filtered search on [traces.host](${appUrl}).`, "");
  }
  lines.push(
    "## Contents",
    "",
    `- **Traces:** ${m.counts.traces}`,
    `- **Excluded:** ${m.counts.excluded} (unpublished, unavailable, or below the quality filters)`,
    `- **Format:** \`${m.format}\`${m.format === "canonical" ? ` (schema \`${SCHEMA_ID}\`, see \`schema.json\`)` : " (OpenAI chat-completions style messages with tool calls)"}`,
    `- **Reasoning included:** ${m.includeReasoning ? "yes" : "no"}`,
    `- **Redacted values:** ${m.replacements === "surrogates" ? "synthetic replacements (see below)" : "typed placeholders such as `[REDACTED_EMAIL_1]`"}`,
    `- **Shards:** ${m.counts.shards} JSONL file(s) under \`data/\`, one trace per line`,
    `- **Exported:** ${m.exportedAt}`,
    "",
    "`manifest.json` lists every trace id and revision, the filters applied, and a sha256 for each shard.",
    "",
    "## Loading",
    "",
    "```python",
    "from datasets import load_dataset",
    'ds = load_dataset("json", data_files="data/train-*.jsonl", split="train")',
    "```",
    "",
    ...redactedValuesSection(m),
    "## Filters",
    "",
    "```json",
    JSON.stringify(m.filters, null, 2),
    "```",
    "",
    "## License",
    "",
    "Every trace was dedicated to the public domain by its author under",
    "[CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/) (see `LICENSE`).",
    "",
    "## Disclaimer",
    "",
    "Traces were redacted automatically on the author's machine before upload, then reviewed by the",
    "author. Redaction is best-effort: if you find personal data or secrets, report the trace on",
    `traces.host (${appUrl}). Traces removed after this export was downloaded cannot be recalled from copies.`,
    "",
  );
  return lines.join("\n");
}
