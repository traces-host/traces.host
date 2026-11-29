import { buildTrace, type Message, type Trace } from "@traces-host/format";
import { emptyHints, type IdentityHints } from "../src/types.js";

export function hints(over: Partial<IdentityHints> = {}): IdentityHints {
  return { ...emptyHints(), ...over };
}

export const user = (text: string): Message => ({
  role: "user",
  content: [{ type: "text", text }],
});
export const assistant = (text: string): Message => ({
  role: "assistant",
  model: "claude-opus-4-5",
  usage: null,
  content: [{ type: "text", text }],
});

let n = 0;
/** An assistant tool call + its result. */
export function tool(
  name: string,
  kind: "shell" | "read" | "write" | "edit" | "search" | "mcp" | "other",
  args: Record<string, unknown>,
  result: string,
  id = `toolu_${++n}`,
): Message[] {
  return [
    {
      role: "assistant",
      model: "claude-opus-4-5",
      usage: null,
      content: [{ type: "tool_call", id, name, kind, arguments: args }],
    },
    {
      role: "tool",
      tool_call_id: id,
      name,
      is_error: false,
      content: [{ type: "text", text: result }],
    },
  ];
}

export function trace(
  messages: Message[],
  extra: Partial<Parameters<typeof buildTrace>[0]> = {},
): Trace {
  return buildTrace({
    agent: "claude-code",
    agentVersion: "2.3.1",
    parserVersion: "parsers@test",
    messages,
    startedAt: "2026-11-20T10:00:00Z",
    title: "Test trace",
    ...extra,
  });
}

/** All user/assistant/tool texts of a trace in order. */
export function texts(t: Trace): string[] {
  const out: string[] = [];
  for (const m of t.messages) for (const p of m.content) if (p.type === "text") out.push(p.text);
  return out;
}

/** Random alphanumeric (fake credentials are generated, never written literally). */
export function rand(
  n: number,
  alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
): string {
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return /\d/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s) ? s : rand(n, alphabet);
}
