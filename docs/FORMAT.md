# Trace format v1 (`traces.host/v1`)

Every trace on traces.host is stored and downloaded in one canonical JSON format, whatever agent produced it. The format is defined by the zod schema in `packages/format` and published as JSON Schema at [`/schema/v1.json`](/schema/v1.json). Downloads of the canonical format are gzipped JSON (`.json.gz`); dataset exports are JSONL, one trace per line.

## Example

```json
{
  "schema": "traces.host/v1",
  "id": "t_8f2kq0x1",
  "title": "Fix the flaky retry test in http client",
  "source": { "agent": "claude-code", "agent_version": "2.3.1", "parser_version": "0.1.0" },
  "models": ["claude-sonnet-4-5"],
  "usage": {
    "input_tokens": 1820,
    "output_tokens": 9411,
    "cache_read_tokens": 410233,
    "cache_write_tokens": 38112,
    "reasoning_tokens": 2210,
    "cost_usd": null,
    "estimated_cost_usd": 1.92
  },
  "stats": {
    "messages": 64,
    "turns": 3,
    "tool_calls": 27,
    "duration_ms": 1284000,
    "languages": ["typescript"],
    "tool_kinds": { "read": 11, "edit": 6, "shell": 10 }
  },
  "started_at": "2026-11-20",
  "tools": [{ "name": "Bash", "kind": "shell" }, { "name": "Read", "kind": "read" }],
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "The retry test in /workspace/project fails sometimes…" }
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
        {
          "type": "reasoning",
          "form": "summary",
          "text": "Look at the test and the backoff code first."
        },
        {
          "type": "tool_call",
          "id": "c1",
          "name": "Bash",
          "kind": "shell",
          "arguments": { "command": "rg -n retry src" }
        }
      ],
      "t": 4100
    },
    {
      "role": "tool",
      "tool_call_id": "c1",
      "name": "Bash",
      "is_error": false,
      "content": [{ "type": "text", "text": "src/http.ts:42: …" }],
      "t": 5200
    },
    {
      "role": "event",
      "event": "compaction",
      "content": [{ "type": "compaction", "text": "Summary of earlier context…" }],
      "t": 600000
    }
  ],
  "subagents": [
    {
      "id": "s1",
      "parent_tool_call_id": "c7",
      "agent_type": "explore",
      "models": ["claude-haiku-4-5"],
      "usage": null,
      "messages": [],
      "subagents": []
    }
  ],
  "redaction": {
    "redactor_version": "redact@1.0.0",
    "counts": { "secret": 2, "path": 31, "email": 1, "person": 1 },
    "passes": ["redact@1.0.0 (client)"],
    "risk_flags": [
      { "code": "ner_persons", "severity": "warn", "message": "NER found 1 person name" }
    ]
  },
  "license": "CC0-1.0"
}
```

## Top-level fields

| Field                   | Type                                                           | Meaning                                                                        |
| ----------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `schema`                | `"traces.host/v1"`                                             | Format identifier. Breaking changes get a new identifier.                      |
| `id`                    | string \| null                                                 | traces.host trace id (`t_…`); `null` in `traces preview` output before upload. |
| `title`                 | string (≤ 300)                                                 | User-provided title, or the first line of the first user message.              |
| `source.agent`          | `claude-code` \| `codex` \| `pi` \| `opencode` \| `gemini-cli` \| `traces-code` | Which agent produced the session (`traces-code` is the Traces Code agent). |
| `source.agent_version`  | string \| null                                                 | Agent version, when the session records it.                                    |
| `source.parser_version` | string                                                         | Version of the traces.host parser that converted it.                           |
| `models`                | string[]                                                       | Models used by assistant messages (main and subagents), most used first.       |
| `usage`                 | [Usage](#usage)                                                | Totals over the whole trace, subagents included.                               |
| `stats`                 | [Stats](#stats)                                                | Derived counts (recomputed after every transformation).                        |
| `started_at`            | `YYYY-MM-DD` \| null                                           | Day the session started. Time of day is intentionally dropped.                 |
| `tools`                 | `{ name, kind }[]`                                             | Every distinct tool called, with its normalized kind.                          |
| `messages`              | [Message](#messages)[]                                         | The conversation (final active branch only).                                   |
| `subagents`             | [Subagent](#subagents)[]                                       | Nested agent runs spawned by tool calls.                                       |
| `redaction`             | [Redaction summary](#redaction) \| null                        | What was redacted, by category.                                                |
| `license`               | `"CC0-1.0"`                                                    | Every published trace is public domain.                                        |

## Usage

| Field                | Meaning                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `input_tokens`       | **Uncached** input tokens (Anthropic convention). Adapters for agents that count cached tokens inside input (e.g. Codex) subtract them. |
| `output_tokens`      | Output tokens, **including** reasoning tokens.                                                                                          |
| `cache_read_tokens`  | Input tokens served from the prompt cache.                                                                                              |
| `cache_write_tokens` | Input tokens written to the prompt cache.                                                                                               |
| `reasoning_tokens`   | Reasoning tokens (a subset of `output_tokens`).                                                                                         |
| `cost_usd`           | Cost as reported by the agent, if any (Pi and OpenCode report one). Never computed by traces.host.                                      |
| `estimated_cost_usd` | Cost estimated by traces.host from the token counts and the model's API list price. See [Cost estimates](#cost-estimates).              |

For token counts and `cost_usd`, `null` always means "the agent did not report this", never zero. Totals treat `null` as unknown: a total is `null` only when no message reported the field. `estimated_cost_usd` is `null` when there were no token counts or no price for the model.

### Cost estimates

traces.host sets `estimated_cost_usd` on every assistant message, every subagent and the trace total when it processes an upload. It never changes `cost_usd`.

- **Prices** come from a bundled list generated from [LiteLLM](https://github.com/BerriAI/litellm) and [models.dev](https://models.dev) (both MIT-licensed). It covers more than 300 providers: first-party APIs, Bedrock, Vertex AI, Azure, OpenRouter, Fireworks, Together, Groq, DeepInfra and many more.
- **Model ids** match in any common spelling: `claude-sonnet-4-5-20250929`, `anthropic/claude-sonnet-4.5` (OpenRouter), `openrouter/…` and `fireworks_ai/…` route prefixes, `us.anthropic.claude-sonnet-4-5-20250929-v1:0` (Bedrock), `claude-sonnet-4-5@20250929` (Vertex), `accounts/fireworks/models/…`, `models/gemini-2.5-pro`. A provider named in the id is preferred, otherwise the model vendor's own price. OpenRouter `:free` variants cost $0.
- **Math** (USD): `input × input price + cache_read × cache-read price + cache_write × cache-write price + output × output price`. Reasoning tokens are already part of output. A missing cache price falls back to the input price. Long-context tiers (for example above 200k prompt tokens) apply per message, based on `input + cache_read + cache_write`.
- **Usage no message carries** (side calls the agent only counted in the session total) is priced with the trace's most used model.
- **Unknown models**: messages whose model has no price get `null`. The trace total then covers only the priced messages; the site lists the models it left out.
- **Limits**: estimates use standard list prices. They do not reflect subscriptions, negotiated discounts, batch/flex/priority tiers, or price changes since the session. All cache writes are priced at the 5-minute rate, because the format keeps one `cache_write_tokens` count.

When the price list is refreshed, stored traces are re-estimated in the background, which writes a new revision.

## Stats

| Field         | Meaning                                                                     |
| ------------- | --------------------------------------------------------------------------- |
| `messages`    | Number of messages, subagents included.                                     |
| `turns`       | Top-level user messages that contain text (subagent prompts are not turns). |
| `tool_calls`  | Number of `tool_call` parts, subagents included.                            |
| `duration_ms` | Time from the first to the last message, if known.                          |
| `languages`   | Languages inferred from file paths in tool arguments, most frequent first.  |
| `tool_kinds`  | Count of tool calls per normalized kind.                                    |

## Messages

Every message has a `role`, a `content` array and an optional `t`: the offset in milliseconds from the start of the session (absolute timestamps are not kept). There is no `system` role: vendor system prompts are dropped, and user-authored context the agent injected (for example `CLAUDE.md`) stays as the user content it was.

| Role        | Extra fields                                                                                   | Allowed content parts                     |
| ----------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `user`      | —                                                                                              | `text`, `image`                           |
| `assistant` | `model` (string \| null), `usage` (Usage \| null)                                              | `text`, `reasoning`, `tool_call`, `image` |
| `tool`      | `tool_call_id`, `name`, `is_error`                                                             | `text`, `image`                           |
| `event`     | `event`: `compaction` \| `model_change` \| `interrupted` \| `mode_change` \| `error` \| `info` | `text`, `compaction`                      |

A `tool` message answers the `tool_call` part with the same id (`tool_call_id`).

### Content parts

| Part         | Fields                             | Notes                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`       | `text`                             | Plain text or Markdown as the agent produced it.                                                                                                                                                                                                                                        |
| `reasoning`  | `form`: `raw` \| `summary`, `text` | `raw` is provider chain-of-thought text (only Pi and OpenCode keep it); `summary` is summarized thinking (Claude Code, Codex, Gemini CLI). Encrypted or signed reasoning and empty blocks are dropped.                                                                                  |
| `tool_call`  | `id`, `name`, `kind`, `arguments`  | `name` is the agent's own tool name; `kind` is one of `shell`, `read`, `write`, `edit`, `search`, `web`, `subagent`, `todo`, `ask_user`, `mcp`, `other`. `arguments` is the parsed JSON input, or `{ "input": "<raw text>" }` for tools that take free text (e.g. Codex `apply_patch`). |
| `image`      | `omitted: true`, `mime`            | Image bytes are never uploaded (screenshots leak personal information).                                                                                                                                                                                                                 |
| `compaction` | `text`                             | The summary an agent wrote when it compacted its context.                                                                                                                                                                                                                               |

## Subagents

| Field                   | Meaning                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `id`                    | Id within the trace.                                               |
| `parent_tool_call_id`   | The `tool_call` that spawned it, or `null` if the link is unknown. |
| `agent_type`            | Agent type when the agent records one (e.g. `explore`).            |
| `models`, `usage`       | Same meaning as at the top level, for this subagent only.          |
| `messages`, `subagents` | Its own conversation and nested subagents.                         |

## Redaction

| Field              | Meaning                                                                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redactor_version` | Version of the redactor that produced the uploaded trace.                                                                                                                                                                                                                                         |
| `counts`           | Number of replacements per category: `secret`, `file_content`, `email`, `phone`, `ip`, `mac`, `credit_card`, `ssn`, `iban`, `geo`, `address`, `person`, `org`, `location`, `path`, `username`, `hostname`, `git_remote`, `git_sha`, `url_secret`, `identity`, `custom`, `high_entropy`, `manual`. |
| `passes`           | Every redaction pass applied, e.g. the CLI pass and `manual` (redactions made on the review page).                                                                                                                                                                                                                              |
| `risk_flags`       | Optional. Notes from the CLI redactor about what deserves a closer look: `code`, `severity` (`info`, `warn`, `high`) and `message`. Older CLIs omit it.
| `shapes`           | Optional. Format-only description of each redacted value, keyed by placeholder, e.g. `{ "[REDACTED_PHONE_1]": { "kind": "phone", "cc": "1", "mask": "+d (ddd) ddd-dddd" } }`. Every field is an enum, a bounded number, a layout mask or a public provider prefix; never content of the original. |
| `surrogates`       | Only in downloads/exports with synthetic replacements: `{ "version": "surrogates@1", "map": { "[REDACTED_EMAIL_1]": "priya.natarajan@example.com", … } }`. See [Synthetic replacements](REDACTION.md#synthetic-replacements). |

Redacted values are replaced inline by typed placeholders matching `\[REDACTED_[A-Z0-9_]+(?:: [^\]\n]{1,80})?\]`, for example `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_1]`, `[REDACTED_PERSON_2]` or `[REDACTED_FILE_CONTENT: .env]`. The same original value always gets the same placeholder within one trace, so conversations stay coherent. Original values are never stored. See [Redaction](REDACTION.md).

Stored traces always contain placeholders. Downloads and exports replace them with synthetic values by default (`replacements=surrogates`); request `replacements=placeholders` to get the trace as reviewed.

## Normalization rules

- **Final branch only.** Agents that store conversation trees (Claude Code, Pi) are exported along the final active branch; abandoned branches are dropped.
- **Streaming merged.** Streamed fragments of one model response become one assistant message, and usage is counted once per response.
- **Tool results truncated.** Tool output longer than 64 KB (UTF-8) is cut and ends with `…[truncated N bytes]`.
- **Internal records dropped.** API request logs, file-history snapshots, UI state and harness instructions are never read into the trace.
- **Paths generalized.** The project root becomes `/workspace/project` (unless the uploader opts out), other home paths become `~/…`.
- **Identifiers re-keyed.** Session, request and message ids are not kept; commit SHAs are replaced by consistent fake SHAs.
- **Times reduced.** `started_at` keeps the day only; message times are offsets from the start.

## Other download formats

`openai-chat` (per trace, or per line in exports) converts the canonical trace into Chat Completions-style records:

```json
{ "id": "t_…", "source": { … }, "models": ["…"], "license": "CC0-1.0",
  "messages": [
    { "role": "user", "content": "…" },
    { "role": "assistant", "content": null, "reasoning_content": "…",
      "tool_calls": [{ "id": "c1", "type": "function", "function": { "name": "Bash", "arguments": "{\"command\":\"…\"}" } }] },
    { "role": "tool", "tool_call_id": "c1", "content": "…" }
  ] }
```

Reasoning is kept as `reasoning_content` unless you ask for the no-reasoning variant. With synthetic replacements, the record also carries `surrogates` (`{ version, map }`). Compaction events become a user note (`[Context compacted. Summary of earlier conversation:]`); other events are dropped. Images become `[image omitted]`. Subagent conversations are not inlined.
