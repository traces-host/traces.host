/**
 * Request-side translation (docs/plans/AGENT_PLAN.md §4.4): the agent always sends Anthropic Messages;
 * OpenAI-compatible upstreams get the equivalent Chat Completions body. Pure functions only.
 */
import type {
  AnthropicBlock,
  AnthropicImageSource,
  AnthropicMessage,
  AnthropicRequest,
  ChatContentPart,
  ChatMessage,
  ChatRequest,
  ChatTool,
  ChatToolCall,
  ChatToolChoice,
} from "./types.js";

/**
 * Thinking blocks the gateway synthesizes from an OpenAI-compatible upstream carry one of these
 * signatures. Real Anthropic signatures never start with `tc.`, so replayed history can tell the
 * two apart: ours are echoed back as `reasoning_content` (some upstreams require that on tool
 * turns) and are never sent to an Anthropic upstream, which would reject the signature.
 */
export const SIGNATURE_PREFIX = "tc.";
export const SIGNATURE_REASONING_CONTENT = "tc.reasoning_content";
export const SIGNATURE_REASONING = "tc.reasoning";

/** Separator used when several Anthropic text blocks collapse into one Chat string. */
const TEXT_JOIN = "\n\n";

export interface ChatTranslationOptions {
  upstreamModel: string;
  /** The model is marked `reasoning` in the catalog; only then is `reasoning_effort` sent. */
  reasoning: boolean;
}

export function toChatRequest(req: AnthropicRequest, opts: ChatTranslationOptions): ChatRequest {
  const messages: ChatMessage[] = [];
  const system = systemText(req.system);
  if (system) messages.push({ role: "system", content: system });
  for (const m of req.messages) {
    if (m.role === "assistant") {
      const msg = assistantMessage(m);
      if (msg) messages.push(msg);
    } else {
      messages.push(...userMessages(m));
    }
  }

  const out: ChatRequest = { model: opts.upstreamModel, messages, stream: req.stream === true };
  if (typeof req.max_tokens === "number") out.max_completion_tokens = req.max_tokens;
  if (typeof req.temperature === "number") out.temperature = req.temperature;
  if (typeof req.top_p === "number") out.top_p = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length > 0) {
    out.stop = req.stop_sequences;
  }

  const tools = (req.tools ?? []).flatMap((t): ChatTool[] =>
    // Server tools (web search and friends) have a `type` and no schema; upstreams can't run them.
    t.input_schema === undefined
      ? []
      : [
          {
            type: "function",
            function: {
              name: t.name,
              ...(t.description ? { description: t.description } : {}),
              parameters: t.input_schema,
            },
          },
        ],
  );
  if (tools.length > 0) {
    out.tools = tools;
    const choice = req.tool_choice;
    if (choice) {
      const mapped = toolChoice(choice);
      if (mapped) out.tool_choice = mapped;
      if ("disable_parallel_tool_use" in choice && choice.disable_parallel_tool_use) {
        out.parallel_tool_calls = false;
      }
    }
  }

  if (opts.reasoning) {
    const effort = requestedEffort(req);
    if (effort) out.reasoning_effort = effort;
  }

  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

/**
 * The reasoning effort an Anthropic request asks for, or null for none. `output_config.effort`
 * (sent with adaptive thinking) wins over a thinking budget; disabled thinking asks for none.
 */
function requestedEffort(req: AnthropicRequest): "low" | "medium" | "high" | null {
  const thinking = req.thinking?.type;
  if (thinking === "disabled") return null;
  const effort = req.output_config?.effort;
  if (typeof effort === "string" && effort !== "none") return chatEffort(effort);
  const budget = req.thinking?.budget_tokens;
  if (thinking === "enabled" && typeof budget === "number" && budget > 0) {
    return reasoningEffort(budget);
  }
  return null;
}

/** Anthropic effort → `reasoning_effort`: Chat upstreams top out at high, so xhigh and max map to it. */
export function chatEffort(effort: string): "low" | "medium" | "high" {
  if (effort === "low") return "low";
  if (effort === "medium") return "medium";
  return "high";
}

/** `thinking.budget_tokens` → `reasoning_effort`: ≤4k low, ≤16k medium, otherwise high. */
export function reasoningEffort(budget: number): "low" | "medium" | "high" {
  if (budget <= 4096) return "low";
  if (budget <= 16_384) return "medium";
  return "high";
}

function toolChoice(choice: NonNullable<AnthropicRequest["tool_choice"]>): ChatToolChoice | null {
  switch (choice.type) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { type: "function", function: { name: choice.name } };
    default:
      return null;
  }
}

function systemText(system: AnthropicRequest["system"]): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system
    .filter(isText)
    .map((b) => b.text)
    .join(TEXT_JOIN);
}

function isText(b: AnthropicBlock): b is { type: "text"; text: string } {
  return b.type === "text" && typeof (b as { text?: unknown }).text === "string";
}

function imageUrl(source: AnthropicImageSource): string | null {
  if (source.type === "base64") return `data:${source.media_type};base64,${source.data}`;
  if (source.type === "url") return source.url;
  return null;
}

function imagePart(b: AnthropicBlock): ChatContentPart | null {
  const source = (b as { source?: AnthropicImageSource }).source;
  const url = source ? imageUrl(source) : null;
  return url ? { type: "image_url", image_url: { url } } : null;
}

/**
 * A user turn becomes: one `tool` message per `tool_result` (they must directly follow the
 * assistant's `tool_calls`), then one user message with the remaining text and images. Chat
 * tool messages are text-only, so images returned by tools move into that user message.
 */
function userMessages(m: AnthropicMessage): ChatMessage[] {
  if (typeof m.content === "string") return [{ role: "user", content: m.content }];
  const out: ChatMessage[] = [];
  const toolImages: ChatContentPart[] = [];
  const parts: ChatContentPart[] = [];
  for (const b of m.content) {
    if (isText(b)) {
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "image") {
      const p = imagePart(b);
      if (p) parts.push(p);
    } else if (b.type === "tool_result") {
      const r = b as Extract<AnthropicBlock, { type: "tool_result" }>;
      const { text, images } = toolResultContent(r.content);
      toolImages.push(...images);
      let content = text;
      if (!content) content = images.length > 0 ? "(image output attached below)" : "(no output)";
      if (r.is_error) content = `Error: ${content}`;
      out.push({ role: "tool", tool_call_id: r.tool_use_id, content });
    }
    // Other block types (documents, search results) have no Chat equivalent and are dropped.
  }
  const all = [...toolImages, ...parts];
  if (all.length > 0) out.push({ role: "user", content: userContent(all) });
  return out;
}

/** Plain string when the turn is text-only: several upstreams reject array content there. */
function userContent(parts: ChatContentPart[]): string | ChatContentPart[] {
  if (parts.every((p) => p.type === "text")) {
    return parts.map((p) => (p as { text: string }).text).join(TEXT_JOIN);
  }
  return parts;
}

function toolResultContent(content: string | AnthropicBlock[] | undefined): {
  text: string;
  images: ChatContentPart[];
} {
  if (content === undefined) return { text: "", images: [] };
  if (typeof content === "string") return { text: content, images: [] };
  const texts: string[] = [];
  const images: ChatContentPart[] = [];
  for (const b of content) {
    if (isText(b)) texts.push(b.text);
    else if (b.type === "image") {
      const p = imagePart(b);
      if (p) images.push(p);
    }
  }
  return { text: texts.join(TEXT_JOIN), images };
}

function assistantMessage(m: AnthropicMessage): ChatMessage | null {
  if (typeof m.content === "string") {
    return m.content ? { role: "assistant", content: m.content } : null;
  }
  const texts: string[] = [];
  const toolCalls: ChatToolCall[] = [];
  const reasoning: string[] = [];
  for (const b of m.content) {
    if (isText(b)) {
      if (b.text) texts.push(b.text);
    } else if (b.type === "tool_use") {
      const t = b as Extract<AnthropicBlock, { type: "tool_use" }>;
      toolCalls.push({
        id: t.id,
        type: "function",
        function: { name: t.name, arguments: JSON.stringify(t.input ?? {}) },
      });
    } else if (b.type === "thinking") {
      // Only reasoning that came from an upstream's `reasoning_content` is echoed back; real
      // Anthropic thinking (and `redacted_thinking`) means nothing to a Chat upstream.
      const th = b as Extract<AnthropicBlock, { type: "thinking" }>;
      if (th.signature === SIGNATURE_REASONING_CONTENT && th.thinking) reasoning.push(th.thinking);
    }
  }
  if (texts.length === 0 && toolCalls.length === 0 && reasoning.length === 0) return null;
  const msg: Extract<ChatMessage, { role: "assistant" }> = {
    role: "assistant",
    content: texts.length > 0 ? texts.join(TEXT_JOIN) : null,
  };
  if (toolCalls.length > 0) msg.tool_calls = toolCalls;
  if (reasoning.length > 0) msg.reasoning_content = reasoning.join("");
  return msg;
}

/**
 * Body for an Anthropic upstream: the client's request with `model` swapped for the route's
 * upstream name. Thinking blocks the gateway synthesized for a Chat upstream are removed, since
 * Anthropic rejects signatures it did not issue (this happens after a cross-format failover).
 */
export function toAnthropicUpstreamBody(
  req: AnthropicRequest,
  upstreamModel: string,
): AnthropicRequest {
  const messages = req.messages.map((m): AnthropicMessage => {
    if (typeof m.content === "string" || m.role !== "assistant") return m;
    const content = m.content.filter(
      (b) =>
        !(
          b.type === "thinking" &&
          typeof (b as { signature?: unknown }).signature === "string" &&
          (b as { signature: string }).signature.startsWith(SIGNATURE_PREFIX)
        ),
    );
    return content.length === m.content.length ? m : { ...m, content };
  });
  return { ...req, model: upstreamModel, messages };
}
