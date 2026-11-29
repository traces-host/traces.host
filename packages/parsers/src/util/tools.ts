import type { ToolKind } from "@traces-host/format";

export type KindTable = Readonly<Record<string, ToolKind>>;

/**
 * Resolves a tool's normalized kind from an adapter's table. Lookup is exact first,
 * then case-insensitive; `mcp__*` (and `mcp_*` / `mcp:` variants) map to "mcp".
 */
export function toolKind(name: string, table: KindTable): ToolKind {
  const exact = table[name];
  if (exact) return exact;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(table)) if (k.toLowerCase() === lower) return v;
  if (/^mcp(__|_|:|\.)/i.test(name)) return "mcp";
  return "other";
}

/** Parses tool arguments: JSON objects are kept, anything else becomes `{ input: "<raw>" }`. */
export function toolArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("{")) {
      try {
        const v: unknown = JSON.parse(t);
        if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
      } catch {
        // fall through to raw input
      }
    }
    return { input: raw };
  }
  if (raw === undefined || raw === null) return {};
  return { input: raw };
}
