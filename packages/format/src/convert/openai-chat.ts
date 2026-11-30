import type { Message, Trace } from "../schema.js";
import type { SurrogateInfo } from "../shapes.js";

/** OpenAI Chat Completions-style message (the de-facto fine-tuning format). */
export type OpenAIChatMessage =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface OpenAIChatRecord {
  id: string | null;
  source: Trace["source"];
  models: string[];
  messages: OpenAIChatMessage[];
  license: "CC0-1.0";
  /** Present when placeholders were replaced by synthetic values (placeholder → value). */
  surrogates?: SurrogateInfo;
}

export interface OpenAIChatOptions {
  /** Include reasoning text as `reasoning_content` on assistant messages. Default false. */
  includeReasoning?: boolean;
  /** Render compaction/other events as user-visible notes. Default true for compaction. */
  includeCompaction?: boolean;
}

function textOf(parts: { type: string; text?: string; omitted?: boolean }[]): string {
  return parts
    .map((p) => (p.type === "image" ? "[image omitted]" : (p.text ?? "")))
    .filter((t) => t.length > 0)
    .join("\n\n");
}

export function messagesToOpenAIChat(
  messages: Message[],
  opts: OpenAIChatOptions = {},
): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  for (const m of messages) {
    switch (m.role) {
      case "user":
        out.push({ role: "user", content: textOf(m.content) });
        break;
      case "assistant": {
        const text = textOf(m.content.filter((p) => p.type === "text" || p.type === "image"));
        const calls = m.content.flatMap((p) =>
          p.type === "tool_call"
            ? [
                {
                  id: p.id,
                  type: "function" as const,
                  function: { name: p.name, arguments: JSON.stringify(p.arguments) },
                },
              ]
            : [],
        );
        const msg: OpenAIChatMessage = {
          role: "assistant",
          content: text.length > 0 ? text : null,
        };
        if (opts.includeReasoning) {
          const r = m.content.flatMap((p) => (p.type === "reasoning" ? [p.text] : [])).join("\n\n");
          if (r) msg.reasoning_content = r;
        }
        if (calls.length > 0) msg.tool_calls = calls;
        if (msg.content !== null || msg.tool_calls || msg.reasoning_content) out.push(msg);
        break;
      }
      case "tool":
        out.push({ role: "tool", tool_call_id: m.tool_call_id, content: textOf(m.content) });
        break;
      case "event":
        if (m.event === "compaction" && opts.includeCompaction !== false) {
          out.push({
            role: "user",
            content: `[Context compacted. Summary of earlier conversation:]\n${textOf(m.content)}`,
          });
        }
        break;
    }
  }
  return out;
}

export function toOpenAIChat(trace: Trace, opts: OpenAIChatOptions = {}): OpenAIChatRecord {
  return {
    id: trace.id,
    source: trace.source,
    models: trace.models,
    messages: messagesToOpenAIChat(trace.messages, opts),
    license: trace.license,
    ...(trace.redaction?.surrogates ? { surrogates: trace.redaction.surrogates } : {}),
  };
}
