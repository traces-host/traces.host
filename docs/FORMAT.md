# Trace format v1

Every trace on traces.host is stored and downloaded in one JSON format, `traces.host/v1`, whatever agent produced it. A Claude Code session and a Codex session look the same once converted: the same message roles, the same tool-call structure, the same token accounting. You can write one loader and use every trace.

- The format is defined by a zod schema in `packages/format`, and published as JSON Schema at [`/schema/v1.json`](/schema/v1.json).
- A single trace downloads as gzipped JSON (`<id>.json.gz`). Dataset exports are zip files with one trace per line in JSONL files; see [What's in an export](COLLECTIONS.md#whats-in-an-export).
- Breaking changes get a new `schema` identifier. New optional fields may be added to v1, so loaders should ignore fields they don't know.

## A short example

This trace is shortened: the real one would have 64 messages, matching its `stats`.

```json
{
  "schema": "traces.host/v1",
  "id": "t_8f2kq0x1Lm4Q",
  "title": "Fix the flaky retry test in the http client",
  "source": { "agent": "claude-code", "agent_version": "2.3.1", "parser_version": "0.1.0" },
  "models": ["claude-sonnet-4-5", "claude-haiku-4-5"],
  "usage": {
    "input_tokens": 1820,
    "output_tokens": 9411,
    "cache_read_tokens": 410233,
    "cache_write_tokens": 38112,
    "reasoning_tokens": 2210,
    "cost_usd": null,
    "estimated_cost_usd": 0.412615
  },
  "stats": {
    "messages": 64,
    "turns": 3,
    "tool_calls": 27,
    "duration_ms": 1284000,
    "languages": ["typescript"],
    "tool_kinds": { "read": 11, "edit": 6, "shell": 9, "subagent": 1 }
  },
  "started_at": "2026-11-20",
  "tools": [
    { "name": "Bash", "kind": "shell" },
    { "name": "Read", "kind": "read" },
    { "name": "Edit", "kind": "edit" },
    { "name": "Task", "kind": "subagent" }
  ],
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "The retry test in /workspace/project fails sometimes. Can you find out why?" }
      ],
      "t": 0
    },
    {
      "role": "assistant",
      "model": "claude-sonnet-4-5",
      "usage": {
        "input_tokens": 12,
        "output_tokens": 340,
        "cache_read_tokens": 18000,
        "cache_write_tokens": 2100,
        "reasoning_tokens": 120,
        "cost_usd": null,
        "estimated_cost_usd": 0.018411
      },
      "content": [
        { "type": "reasoning", "form": "summary", "text": "Look at the test and the backoff code first." },
        {
          "type": "tool_call",
          "id": "call_1",
          "name": "Bash",
          "kind": "shell",
          "arguments": { "command": "rg -n retry src" }
        },
        {
          "type": "tool_call",
          "id": "call_2",
          "name": "Task",
          "kind": "subagent",
          "arguments": { "description": "Find every test that uses fake timers" }
        }
      ],
      "t": 4100
    },
    {
      "role": "tool",
      "tool_call_id": "call_1",
      "name": "Bash",
      "is_error": false,
      "content": [{ "type": "text", "text": "src/http.ts:42:  const delay = retryDelay(attempt)…" }],
      "t": 5200
    },
    {
      "role": "event",
      "event": "compaction",
      "content": [{ "type": "compaction", "text": "Summary of the earlier conversation…" }],
      "t": 600000
    }
  ],
  "subagents": [
    {
      "id": "agent_1",
      "parent_tool_call_id": "call_2",
      "agent_type": "explore",
      "models": ["claude-haiku-4-5"],
      "usage": null,
      "messages": [],
      "subagents": []
    }
  ],
  "redaction": {
    "redactor_version": "redact@0.2.0",
    "counts": { "secret": 2, "path": 31, "email": 1, "person": 1 },
    "passes": ["redact@0.2.0 (client)"],
    "risk_flags": [
      { "code": "ner_persons", "severity": "warn", "message": "NER found 1 person name" }
    ]
  },
  "license": "CC0-1.0"
}
```

## Top-level fields

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `"traces.host/v1"` | Format identifier. |
| `id` | string or null | The trace id (`t_` and 12 characters). `null` in `traces preview` output, before upload. |
| `title` | string, up to 300 characters | The title you set, the agent's own session title, or the first line of the first prompt (cut to 120 characters). |
| `source.agent` | string | The agent: `claude-code`, `codex`, `pi`, `opencode`, `gemini-cli` or `traces-code`. |
| `source.agent_version` | string or null | The agent's version, when the session records it. |
| `source.parser_version` | string | The version of the traces.host parser that converted the session. |
| `models` | string[] | Every model used by assistant messages, subagents included, most used first. |
| `usage` | [Usage](#usage) | Token and cost totals for the whole trace, subagents included. |
| `stats` | [Stats](#stats) | Counts derived from the content. |
| `started_at` | `YYYY-MM-DD` or null | The day the session started (UTC). The time of day is dropped on purpose. |
| `tools` | `{ name, kind }[]` | Every distinct tool that was called, with its [kind](#tool-kinds). |
| `messages` | [Message](#messages)[] | The conversation. |
| `subagents` | [Subagent](#subagents)[] | Agent runs spawned by tool calls, each with its own conversation. |
| `redaction` | [Redaction](#redaction) or null | What was redacted. Every uploaded trace has one. |
| `license` | `"CC0-1.0"` | Every published trace is in the public domain. |

## Messages

A trace is a list of messages. Each has a `role`, a `content` array of parts, and an optional `t`: the time in milliseconds since the session started. Absolute timestamps are not kept.

| Role | Extra fields | Content parts allowed |
| --- | --- | --- |
| `user` | none | `text`, `image` |
| `assistant` | `model` (string or null), `usage` ([Usage](#usage) or null) | `text`, `reasoning`, `tool_call`, `image` |
| `tool` | `tool_call_id`, `name`, `is_error` | `text`, `image` |
| `event` | `event`, see below | `text`, `compaction` |

**How tool calls connect.** An assistant message contains `tool_call` parts. Each is answered by a later `tool` message whose `tool_call_id` matches the call's `id`. An assistant message can make several calls at once, and the answers can arrive in any order. Ids are `call_1`, `call_2`… within a trace.

**There is no `system` role.** Agents' built-in system prompts and the instructions their harness injects (such as `CLAUDE.md` or `AGENTS.md` contents and system reminders) are dropped. What remains is what you typed and what the agent did.

**Events** mark things that happened in the session but aren't messages:

| `event` | Meaning |
| --- | --- |
| `compaction` | The agent summarized its context to free up room. The summary is in a `compaction` part. |
| `model_change` | The model was switched mid-session. |
| `mode_change` | The agent's mode changed (for example, plan mode). |
| `interrupted` | You stopped the agent mid-turn. |
| `error` | The agent reported an error. |
| `info` | Any other notice. |

### Content parts

**`text`**: `{ "type": "text", "text": "…" }`. Plain text or Markdown, as written.

**`reasoning`**: `{ "type": "reasoning", "form": "raw" | "summary", "text": "…" }`. The model's thinking. `raw` is the model's own reasoning text; Pi, OpenCode and Traces Code keep it. `summary` is a summary of it; Claude Code, Codex and Gemini CLI store that. Reasoning blocks that are encrypted with no readable text, or empty, are dropped.

**`tool_call`**: `{ "type": "tool_call", "id", "name", "kind", "arguments" }`. `name` is the agent's own tool name (`Bash`, `shell`, `read_file`…). `kind` normalizes it so you can compare tools across agents. `arguments` is the tool's input as parsed JSON, or `{ "input": "<raw text>" }` for tools that take free text, like Codex's `apply_patch`.

**`image`**: `{ "type": "image", "omitted": true, "mime": "image/png" | null }`. Image bytes are never uploaded, because screenshots leak personal information. The part records that an image was there. Attached documents and other files become text such as `[attached document: application/pdf]`.

**`compaction`**: `{ "type": "compaction", "text": "…" }`. The summary an agent wrote when it compacted its context.

### Tool kinds

| `kind` | What the tool does | Examples |
| --- | --- | --- |
| `shell` | Runs commands | `Bash` (Claude Code), `exec_command` (Codex), `run_shell_command` (Gemini CLI) |
| `read` | Reads files | `Read`, `read_file` |
| `write` | Creates or overwrites files | `Write`, `write_file` |
| `edit` | Changes part of a file | `Edit`, `MultiEdit`, `apply_patch`, `replace` |
| `search` | Searches or lists files | `Grep`, `Glob`, `list_dir` |
| `web` | Fetches URLs or searches the web | `WebFetch`, `WebSearch`, `google_web_search` |
| `subagent` | Starts a subagent | `Task`, `Agent`, `spawn_agent` |
| `todo` | Manages a to-do list or plan | `TodoWrite`, `update_plan`, `write_todos` |
| `ask_user` | Asks you a question | `AskUserQuestion`, `request_user_input` |
| `mcp` | Comes from an MCP server | Any tool named `mcp__…` |
| `other` | Anything else | |

## Subagents

Agents can start other agents to work on part of a task. Each subagent run is kept separately, with its own conversation, so you can follow either the main thread or a subagent's work in full.

| Field | Meaning |
| --- | --- |
| `id` | Id within the trace: `agent_1`, `agent_2`… |
| `parent_tool_call_id` | The `tool_call` that started it, or `null` if the agent didn't record the link. |
| `agent_type` | The agent type, when the agent records one (for example `explore`). |
| `models`, `usage` | As at the top level, for this subagent only. |
| `messages`, `subagents` | Its own conversation, and any subagents it started. |

## Usage

Token counts follow one convention across all agents, so totals are comparable.

| Field | Meaning |
| --- | --- |
| `input_tokens` | **Uncached** input tokens. For agents that count cached tokens as part of input (such as Codex), the cached part is subtracted. |
| `output_tokens` | Output tokens, **including** reasoning tokens. |
| `cache_read_tokens` | Input tokens served from the prompt cache. |
| `cache_write_tokens` | Input tokens written to the prompt cache. |
| `reasoning_tokens` | Reasoning tokens, a subset of `output_tokens`. |
| `cost_usd` | The cost the agent itself reported, if any. Pi, OpenCode and Traces Code report one. traces.host never computes or changes it. |
| `estimated_cost_usd` | traces.host's estimate at API list prices. See [Cost estimates](#cost-estimates). |

**`null` means "not reported", never zero.** An agent that doesn't record cache tokens leaves them `null`. When adding up, `null` is treated as unknown: a total is `null` only if no message reported that field.

`usage` at the top level sums every assistant message and every subagent, plus usage the agent recorded only for the session as a whole.

### Cost estimates

traces.host adds `estimated_cost_usd` to every assistant message, every subagent and the trace total when it processes an upload.

- **Prices** come from a list generated from [LiteLLM](https://github.com/BerriAI/litellm) and [models.dev](https://models.dev) (both MIT-licensed), covering over 300 providers: first-party APIs, Bedrock, Vertex AI, Azure, OpenRouter, Fireworks, Together, Groq, DeepInfra and more.
- **Model ids** are recognized in any common spelling: `claude-sonnet-4-5-20250929`, `anthropic/claude-sonnet-4.5`, `us.anthropic.claude-sonnet-4-5-20250929-v1:0` (Bedrock), `claude-sonnet-4-5@20250929` (Vertex), `accounts/fireworks/models/…`, `models/gemini-2.5-pro`. If the id names a provider, that provider's price is used. Otherwise it's the model vendor's own price. Model ids ending in `:free` cost $0.
- **The math** (USD): `input × input price + cache_read × cache-read price + cache_write × cache-write price + output × output price`. Reasoning tokens are already part of output. A missing cache price falls back to the input price. Long-context price tiers (for example above 200k prompt tokens) apply per message, based on `input + cache_read + cache_write`.
- **Usage not attached to any message** (side calls the agent only counted in its session total) is priced with that trace's or subagent's most used model.
- **Unknown models** get `null`. The trace total then covers only the priced messages, and the trace page lists the models it left out.

Estimates use standard list prices. They don't reflect subscriptions, negotiated discounts, batch or priority tiers, or price changes since the session. All cache writes are priced at the 5-minute cache rate, because the format keeps a single `cache_write_tokens` count. When the price list is updated, stored traces are re-estimated in the background, which saves a new revision.

## Stats

| Field | Meaning |
| --- | --- |
| `messages` | Number of messages of every role, subagents included. |
| `turns` | Number of top-level user messages containing text. Subagent prompts aren't turns. |
| `tool_calls` | Number of `tool_call` parts, subagents included. |
| `duration_ms` | Time between the earliest and latest message, subagents included, if times are known. |
| `languages` | Programming languages, inferred from the file paths in tool arguments, most frequent first. |
| `tool_kinds` | Number of tool calls of each [kind](#tool-kinds). |

Stats are recomputed from the content every time the trace changes, so they always match it.

## Redaction

| Field | Meaning |
| --- | --- |
| `redactor_version` | Version of the redactor that produced the upload. |
| `counts` | Number of replacements per category. The categories are `secret`, `file_content`, `email`, `phone`, `ip`, `mac`, `credit_card`, `ssn`, `iban`, `geo`, `address`, `person`, `org`, `location`, `path`, `username`, `hostname`, `git_remote`, `git_sha`, `url_secret`, `identity`, `custom`, `high_entropy` and `manual`. |
| `passes` | The redaction passes applied, such as `redact@0.2.0 (client)`. |
| `risk_flags` | Optional. Notes from the CLI about what to check: `code`, `severity` (`info`, `warn` or `high`) and `message`. See [Risk flags](REDACTION.md#risk-flags). Traces from older CLIs don't have them. |
| `shapes` | Optional. The format of each redacted value, never its content, keyed by placeholder. For example `{ "[REDACTED_PHONE_1]": { "kind": "phone", "cc": "1", "mask": "+d (ddd) ddd-dddd" } }`. See [Shapes](REDACTION.md#shapes). |
| `surrogates` | Only in downloads and exports with synthetic values: `{ "version": "surrogates@1", "map": { "[REDACTED_EMAIL_1]": "priya.natarajan@example.com" } }`. See [Synthetic replacements](REDACTION.md#synthetic-replacements). |

### Placeholders

Redacted values are replaced in the text by typed placeholders matching this pattern:

```text
\[REDACTED_[A-Z0-9_]+(?:: [^\]\n]{1,80})?\]
```

For example `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_1]`, `[REDACTED_PERSON_2]` or `[REDACTED_FILE_CONTENT: .env]`. Within one trace, the same original value always gets the same placeholder, so conversations stay coherent. Original values are never stored. [Redaction](REDACTION.md#placeholders) explains how they're chosen.

Stored traces always contain placeholders. Downloads and exports replace them with synthetic values by default (`replacements=surrogates`). Request `replacements=placeholders` to get the trace exactly as reviewed.

## How sessions are normalized

Agents store sessions in very different ways. To make traces comparable, the parsers apply the same rules to every agent:

- **Final branch only.** Agents that keep conversation trees (Claude Code, Pi) are exported along the branch you ended on. Messages you rewound or reverted (in OpenCode, Traces Code and Gemini CLI) are dropped too.
- **Streaming merged.** Fragments of one streamed model response become one assistant message, and its usage is counted once.
- **Tool output truncated.** Tool results longer than 64 KB (65,536 bytes of UTF-8) are cut, and end with `…[truncated N bytes]`. Tool arguments are not truncated.
- **Internal records dropped.** API request logs, file-history snapshots, UI state, system prompts and harness instructions are never read into the trace.
- **Commands kept readable.** Slash commands appear as `/command args`, and shell commands you ran yourself as `! command`.
- **Paths generalized.** Your project folder becomes `/workspace/project` (unless you opt out) and other home paths become `~/…`.
- **Identifiers re-keyed.** Session, request and message ids are dropped. Tool calls and subagents get fresh ids, and commit SHAs are replaced with consistent fake ones.
- **Times reduced.** `started_at` keeps only the day, and message times are offsets from the start.

## Other download formats

`openai-chat` turns a trace into Chat Completions-style records, which most fine-tuning tools accept. It's available for single downloads and exports.

```json
{
  "id": "t_8f2kq0x1Lm4Q",
  "source": { "agent": "claude-code", "agent_version": "2.3.1", "parser_version": "0.1.0" },
  "models": ["claude-sonnet-4-5"],
  "license": "CC0-1.0",
  "messages": [
    { "role": "user", "content": "The retry test fails sometimes…" },
    {
      "role": "assistant",
      "content": null,
      "reasoning_content": "Look at the test and the backoff code first.",
      "tool_calls": [
        {
          "id": "call_1",
          "type": "function",
          "function": { "name": "Bash", "arguments": "{\"command\":\"rg -n retry src\"}" }
        }
      ]
    },
    { "role": "tool", "tool_call_id": "call_1", "content": "src/http.ts:42: …" }
  ]
}
```

The conversion keeps the conversation and leaves out everything else:

- **Reasoning** is kept as `reasoning_content`, unless you choose the no-reasoning variant.
- **Compaction** becomes a user message starting with `[Context compacted. Summary of earlier conversation:]`. Other events are dropped.
- **Images** become the text `[image omitted]`.
- **Subagent conversations** are not included.
- **Title, usage, stats and the redaction summary** are not included. Use the canonical format if you need them.
- **Synthetic values:** when placeholders were replaced, the record also has a `surrogates` field (`{ version, map }`).

A single `openai-chat` download is one gzipped JSON record (`<id>.openai-chat.json.gz`). In exports, each line of the JSONL files is one record.
