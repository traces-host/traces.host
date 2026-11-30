import {
  type AgentId,
  buildTrace,
  type EventKind,
  type Message,
  type Subagent,
  type ToolKind,
  type Trace,
} from "@traces-host/format";
import { type QualityEstimate, type SignalCode, scoreTrace } from "../src/index.js";

let counter = 0;
const nextId = () => `c${++counter}`;

export const user = (text: string, t?: number): Message => ({
  role: "user",
  content: [{ type: "text", text }],
  ...(t === undefined ? {} : { t }),
});

export const say = (text: string, t?: number): Message => ({
  role: "assistant",
  model: "test-model",
  usage: null,
  content: [{ type: "text", text }],
  ...(t === undefined ? {} : { t }),
});

export const event = (e: EventKind, text = ""): Message => ({
  role: "event",
  event: e,
  content: text ? [{ type: "text", text }] : [],
});

export interface CallOptions {
  id?: string;
  /** null: the call never got a result. */
  result?: { text: string; isError?: boolean } | null;
}

/** An assistant tool call followed by its result. */
export function call(
  name: string,
  kind: ToolKind,
  args: Record<string, unknown>,
  o: CallOptions = {},
): Message[] {
  const id = o.id ?? nextId();
  const out: Message[] = [
    {
      role: "assistant",
      model: "test-model",
      usage: null,
      content: [{ type: "tool_call", id, name, kind, arguments: args }],
    },
  ];
  const result = o.result === undefined ? { text: "ok" } : o.result;
  if (result) {
    out.push({
      role: "tool",
      tool_call_id: id,
      name,
      is_error: result.isError ?? false,
      content: [{ type: "text", text: result.text }],
    });
  }
  return out;
}

export const sh = (command: string, output: string, isError = false, id?: string) =>
  call("Bash", "shell", { command }, { result: { text: output, isError }, id });

export const read = (path: string, output = "export const x = 1;") =>
  call("Read", "read", { file_path: path }, { result: { text: output } });

export const edit = (path: string, oldS = "a", newS = "b", output = "The file was updated.") =>
  call(
    "Edit",
    "edit",
    { file_path: path, old_string: oldS, new_string: newS },
    { result: { text: output } },
  );

export const PROMPT =
  "Fix the flaky retry test in src/http.ts: the backoff should reset after a success.";

export function trace(
  messages: Message[],
  o: { agent?: AgentId; subagents?: Subagent[]; redaction?: Trace["redaction"] } = {},
): Trace {
  const t = buildTrace({
    agent: o.agent ?? "claude-code",
    agentVersion: null,
    parserVersion: "test",
    messages,
    subagents: o.subagents ?? [],
  });
  return { ...t, redaction: o.redaction ?? null };
}

export function signal(e: QualityEstimate, code: SignalCode) {
  return e.signals.find((s) => s.code === code) ?? null;
}

export function unmeasured(e: QualityEstimate, code: SignalCode) {
  return e.unmeasured.find((s) => s.code === code) ?? null;
}

export const score = (messages: Message[], o?: Parameters<typeof trace>[1]) =>
  scoreTrace(trace(messages, o));
