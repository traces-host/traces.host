import { buildTrace, type Message, type Trace } from "@traces-host/format";
import { emptyHints, type IdentityHints } from "../../src/types.js";
import {
  type FilePlant,
  filePlants,
  HINT_GENERATORS,
  IDENTITY,
  LOOKALIKE_GENERATORS,
  PII_GENERATORS,
  type Plant,
  type PlantGroup,
  SECRET_GENERATORS,
} from "./plants.js";
import { Rng } from "./random.js";

export function corpusHints(): IdentityHints {
  return {
    ...emptyHints(),
    usernames: [IDENTITY.username],
    homeDirs: [IDENTITY.home],
    hostnames: [IDENTITY.hostname, IDENTITY.computerName],
    fullNames: [IDENTITY.fullName],
    emails: [IDENTITY.email],
    gitOwners: [IDENTITY.gitOwner],
    projectRoot: IDENTITY.projectRoot,
    extraRoots: [IDENTITY.worktree],
    deny: [IDENTITY.deny],
  };
}

const FILLER = [
  "import { describe, it, expect } from 'vitest';",
  "export function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {",
  "  const delay = Math.min(1000 * 2 ** attempt, 30_000);",
  "PASS  src/http.test.ts (12 tests) 431ms",
  "warning: LF will be replaced by CRLF in package.json",
  "  at Object.<anonymous> (src/client.ts:42:17)",
  "Compiled successfully in 2.3s (183 modules)",
  "def parse_config(path: str) -> dict:",
  "SELECT id, created_at FROM orders WHERE status = 'pending' LIMIT 50;",
  "The flaky test comes from a timer race between the retry and the abort signal.",
  "npm WARN deprecated inflight@1.0.6: This module is not supported",
  "Listening on http://localhost:3000",
  "diff --git a/src/server.ts b/src/server.ts",
  "+  if (!res.ok) throw new HttpError(res.status, await res.text());",
  "version: '3.9'",
  "  image: postgres:16-alpine",
];

function filler(r: Rng, n: number): string {
  return Array.from({ length: n }, () => r.pick(FILLER)).join("\n");
}

export interface CorpusPlant extends Plant {
  id: number;
}

export interface Corpus {
  traces: Trace[];
  plants: CorpusPlant[];
  files: (FilePlant & { id: number })[];
}

function wrapText(r: Rng, text: string): string {
  return `${filler(r, r.int(1, 3))}\n${text}\n${filler(r, r.int(1, 3))}`;
}

/** Builds realistic synthetic traces with >= 500 planted secrets / PII / hints / sensitive files. */
export function buildRecallCorpus(
  seed = 1234,
  copies = { secret: 6, pii: 8, hint: 3, file: 2 },
): Corpus {
  const r = new Rng(seed);
  const plants: CorpusPlant[] = [];
  const add = (
    group: PlantGroup,
    gens: Record<string, (r: Rng) => Omit<Plant, "group" | "kind">>,
    n: number,
  ) => {
    for (const [kind, gen] of Object.entries(gens)) {
      for (let i = 0; i < n; i++) {
        const g = gen(r);
        plants.push({ id: plants.length, group, kind, ...g });
      }
    }
  };
  add("secret", SECRET_GENERATORS, copies.secret);
  add("pii", PII_GENERATORS, copies.pii);
  add("hint", HINT_GENERATORS, copies.hint);
  for (const [kind, gen] of Object.entries(LOOKALIKE_GENERATORS))
    add(gen.group, { [kind]: gen }, gen.group === "secret" ? copies.secret : copies.hint);
  const files: (FilePlant & { id: number })[] = [];
  for (let i = 0; i < copies.file; i++)
    for (const f of filePlants(r)) files.push({ ...f, id: files.length });

  // Shuffle and distribute across traces of ~40 plants each; title plants get a trace each.
  const order = plants
    .filter((p) => !p.title)
    .map((p) => p.id)
    .sort(() => r.next() - 0.5);
  const traces: Trace[] = [];
  const perTrace = 40;
  let callN = 0;
  let fileIdx = 0;
  for (let t = 0; t * perTrace < order.length; t++) {
    const ids = order.slice(t * perTrace, (t + 1) * perTrace);
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Help me fix the flaky retry test in the HTTP client." }],
      },
    ];
    const wheres = ["user", "assistant", "tool_result", "tool_args"] as const;
    ids.forEach((id, k) => {
      const p = plants[id]!;
      const where =
        p.args || p.toolName
          ? "tool_args"
          : p.command
            ? "tool_result"
            : p.model
              ? "assistant"
              : (p.where ?? wheres[(id + k) % wheres.length]!);
      const text = wrapText(r, p.text);
      if (where === "user") messages.push({ role: "user", content: [{ type: "text", text }] });
      else if (where === "assistant")
        messages.push({
          role: "assistant",
          model: p.model ?? "claude-opus-4-5",
          usage: null,
          content: [{ type: "text", text }],
        });
      else if (where === "tool_result") {
        const id = `toolu_${++callN}`;
        messages.push({
          role: "assistant",
          model: "claude-opus-4-5",
          usage: null,
          content: [
            {
              type: "tool_call",
              id,
              name: "Bash",
              kind: "shell",
              arguments: { command: p.command ?? "cat docs/notes.txt" },
            },
          ],
        });
        messages.push({
          role: "tool",
          tool_call_id: id,
          name: "Bash",
          is_error: false,
          content: [{ type: "text", text }],
        });
      } else {
        const id = `toolu_${++callN}`;
        messages.push({
          role: "assistant",
          model: "claude-opus-4-5",
          usage: null,
          content: [
            {
              type: "tool_call",
              id,
              name: p.toolName ?? "Write",
              kind: p.toolName ? "mcp" : "write",
              arguments: p.args ?? { file_path: "src/config.ts", content: text },
            },
          ],
        });
        messages.push({
          role: "tool",
          tool_call_id: id,
          name: p.toolName ?? "Write",
          is_error: false,
          content: [{ type: "text", text: "File written." }],
        });
      }
      // Interleave sensitive-file reads.
      if (k % 7 === 3 && fileIdx < files.length) {
        const f = files[fileIdx++]!;
        const cid = `toolu_${++callN}`;
        messages.push({
          role: "assistant",
          model: "claude-opus-4-5",
          usage: null,
          content: [{ type: "tool_call", id: cid, ...f.call }],
        });
        messages.push({
          role: "tool",
          tool_call_id: cid,
          name: f.call.name,
          is_error: false,
          content: [{ type: "text", text: `${f.marker}\nAPP_MODE=production\nFEATURE_FLAG=1` }],
        });
      }
    });
    traces.push(
      buildTrace({
        agent: "claude-code",
        agentVersion: "2.3.1",
        parserVersion: "parsers@test",
        messages,
        startedAt: "2026-11-20T10:00:00Z",
      }),
    );
  }
  for (const p of plants) {
    if (!p.title) continue;
    const prompt = p.title === "derived" ? p.text : "Look into the retry test.";
    traces.push(
      buildTrace({
        agent: "claude-code",
        agentVersion: "2.3.1",
        parserVersion: "parsers@test",
        title: p.title === "set" ? p.text : undefined,
        messages: [
          { role: "user", content: [{ type: "text", text: prompt }] },
          {
            role: "assistant",
            model: "claude-opus-4-5",
            usage: null,
            content: [{ type: "text", text: "On it." }],
          },
        ],
      }),
    );
  }
  // Any remaining file plants go into one extra trace.
  if (fileIdx < files.length) {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "check config" }] },
    ];
    for (; fileIdx < files.length; fileIdx++) {
      const f = files[fileIdx]!;
      const cid = `toolu_${++callN}`;
      messages.push({
        role: "assistant",
        model: "claude-opus-4-5",
        usage: null,
        content: [{ type: "tool_call", id: cid, ...f.call }],
      });
      messages.push({
        role: "tool",
        tool_call_id: cid,
        name: f.call.name,
        is_error: false,
        content: [{ type: "text", text: `${f.marker}\nA=1` }],
      });
    }
    traces.push(
      buildTrace({
        agent: "claude-code",
        agentVersion: "2.3.1",
        parserVersion: "parsers@test",
        messages,
      }),
    );
  }
  return { traces, plants, files };
}

/**
 * Everything in a trace joined for leak checks: every string, object key and number anywhere in
 * its JSON (the coverage of `JSON.stringify(trace)`, without JSON escaping, so a value is found
 * exactly as planted).
 */
export function allText(trace: unknown): string {
  const parts: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") parts.push(v);
    else if (typeof v === "number") parts.push(String(v));
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        parts.push(k);
        walk(x);
      }
  };
  walk(trace);
  return parts.join("\n\u0000\n");
}
