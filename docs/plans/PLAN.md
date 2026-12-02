# traces.host Implementation Plan

> Status: **IMPLEMENTED (2026-11-28).** All phases are built and tested in memory. Not yet provisioned on Railway or published to npm.
> Deviations from this plan: `next build`/`next dev` use **webpack** (`--webpack`) because Turbopack in Next 16.4.6 can't resolve the packages' `.js`→`.ts` imports. The CLI login uses Clerk's OAuth discovery document (`/.well-known/oauth-authorization-server`) and falls back to fixed endpoint paths. The device-code fallback mints the Clerk API key at first poll, so the secret is never stored.
> Items marked **[DECISION]** are defaults I chose. Veto or change any of them.
> Items marked **[OPEN]** need your answer before implementation starts.

---

## 0. What we're building

traces.host is a public library of high-quality coding-agent traces:

1. A **CLI** (`traces`) logs in through the browser, finds local sessions from Claude Code, Codex, Pi, OpenCode and Gemini CLI, and shows them in a **TUI picker**. It converts each selected session into a **standard format**, **redacts it locally** and uploads it.
2. Uploads become **private drafts**. The owner reviews the redacted trace on the website (every redaction highlighted, with a manual-redact tool) and clicks **Publish**. `--publish` skips the review.
3. Published traces are public under the user's profile. They are **CC0**, searchable, downloadable, can be voted on, and can be added to **public or private collections**. Collections export as **zip datasets**.
4. **Votes feed reputation.** Reputation affects ranking, and search and export can filter by author reputation and trace quality. The goal is to keep low-quality traces out of training sets.

### Locked-in decisions (from your answers)

| Area | Choice |
|---|---|
| Hosting | Railway: Next.js service + worker service + Railway Postgres + Railway Bucket (S3-compatible) |
| Language | TypeScript monorepo (pnpm + Turborepo). The CLI, server and worker share the parsers, format and redaction packages. |
| Auth | Clerk, **GitHub sign-in only**. The CLI logs in through a browser-approved device-code flow and gets a revocable traces.host API token. |
| License | **CC0-1.0** for every published trace (accepted at publish time) |
| Publish flow | Upload → private draft → review on web → Publish (`--publish` skips review) |
| Agents (v1) | Claude Code, Codex CLI, Pi, OpenCode, Gemini CLI |
| Redaction | Rules + entropy + local NER. Runs **only in the CLI**, on the user's machine; the server does not re-scan uploads. Nothing is sent to third parties. |

---

## 1. Current state

- The repo has one commit: `README.md`, `assets/icon.svg`. No code.
- Local session formats were checked on this machine (2026-11-28, structure only, no content read):
  - **Claude Code**: `~/.claude/projects/<slugified-cwd>/<sessionId>.jsonl`, with subagents in `<sessionId>/subagents/agent-*.jsonl` (`isSidechain: true`). The format has grown far past `user`/`assistant`. Other record types seen: `api-request`, `api-request-blob`, `api-request-shape`, `attachment` (many subtypes), `data-flow-records`, `custom-title`, `mode`, `cost-state`, `queue-operation`, `pr-link`, `system`, and more. Assistant records carry `message.model`, `message.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, …), `cwd`, `gitBranch`, `version`, `parentUuid`. Content blocks: `text`, `thinking`, `tool_use`, `tool_result`.
  - **Codex**: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.zst` (**zstd-compressed**, older ones may be plain `.jsonl`). Record types: `session_meta` (includes `base_instructions`, `cli_version`, `cwd`, `model_provider`), `turn_context` (`model`, `effort`, `cwd`, sandbox policy), `response_item` (`message`, `reasoning` with `encrypted_content` + `summary`, `function_call(_output)`, `custom_tool_call(_output)` such as `exec`), `event_msg` (`token_count` with `total_token_usage`/`last_token_usage`, `task_started`, `turn_aborted`, …), `token_usage_record`, `compacted`, `world_state`.
  - **Pi**: `~/.pi/agent/sessions/--<slugified-cwd>--/<iso>_<uuid>.jsonl`. Entry types: `session` (cwd, version), `message` (`id`/`parentId` tree; assistant has `provider`, `model`, `api`, `usage{input,output,cacheRead,cacheWrite,reasoning,totalTokens,cost}`; content `text`/`thinking`/`toolCall`), `model_change`, `thinking_level_change`, plus compaction/branch entries in other versions.
  - **OpenCode**: now **SQLite** at `~/.local/share/opencode/opencode.db` (WAL mode). Tables `session` (with token and cost columns, `parent_id` for subagents, `model`, `directory`), `message` (`data` JSON: role, modelID, providerID, tokens{input,output,reasoning,cache{read,write}}, cost), `part` (`data` JSON types: `text`, `reasoning`, `tool` {tool, callID, state{status,input,output}}, `step-start`, `step-finish`, `patch`, `file`, `compaction`).
  - **Gemini CLI**: `~/.gemini/tmp/<project>/chats/session-<iso>-<id>.jsonl`. JSONL made of a header (`sessionId`, `projectHash`, `startTime`, `kind`), `$set` patch records and message records.
- These formats **change often** (Claude Code especially). The parser design below assumes that: version detection, unknown records skipped and reported rather than treated as fatal, and fixture-based regression tests.

---

## 2. Architecture

```
                ┌──────────────────────── user machine ────────────────────────┐
                │  traces CLI (Node ≥ 22, ESM, published to npm)               │
                │   discover → parse (adapters) → canonical v1 → redact        │
                │   → TUI review → gzip → presigned PUT                        │
                └───────────────┬──────────────────────────────────────────────┘
                                │ HTTPS (Bearer th_… token)
┌───────────────────────────────▼───────────────────── Railway ─────────────────┐
│  web (Next.js App Router)              worker (Node)                          │
│   - pages (RSC), Clerk                  - pg-boss queues:                     │
│   - /api/v1 REST (CLI + web)              trace.process, export.build,        │
│   - server actions (web forms)            reputation.recompute, cleanup,      │
│                                           github.refresh                      │
│            │            │                       │            │                │
│      Postgres (Drizzle, FTS, pg_trgm, pg-boss)  Bucket (S3 API): blobs, zips   │
└───────────────────────────────────────────────────────────────────────────────┘
```

Principles:
- **Raw sessions never leave the user's machine.** Only redacted canonical v1 JSON is uploaded. The server never stores or sees originals, which also means it cannot un-redact anything.
- **Client-only redaction.** The CLI is the only automatic redaction pass and **fails closed** (its verification pass blocks uploads with surviving high-confidence hits). The server rejects uploads without a client redaction summary and can refuse redactor versions with known bugs (`MIN_REDACTOR_VERSION`), but it does not scan content. Owners review every draft and can redact more on the web.
- **One service layer.** Route handlers (CLI/REST) and server actions (web) both call `apps/web/src/server/services/*`.
- **Postgres does everything at first**: data, full-text search, job queue (pg-boss), rate limits. No Redis, no separate search engine until scale requires one. Search sits behind an interface so it can be swapped later.

---

## 3. Repository layout

```
traces-host/
├─ apps/
│  ├─ web/                    Next.js app (site + REST API)
│  │  ├─ src/app/             routes (see §8)
│  │  ├─ src/server/          services/, db/ (drizzle schema, queries), auth/, storage/, search/, ranking/
│  │  ├─ src/components/      UI (shadcn/ui + Tailwind)
│  │  └─ drizzle/             SQL migrations
│  └─ worker/                 pg-boss consumers (imports services from packages/core-server)
├─ packages/
│  ├─ format/                 canonical schema v1 (zod) → TS types + generated JSON Schema; converters (openai-chat)
│  ├─ parsers/                agent adapters: claude-code, codex, pi, opencode, gemini-cli + discovery
│  ├─ redact/                 redaction engine, rule pack, entropy, identity hints, NER interface
│  ├─ redact-ner/             optional NER backend (transformers.js / onnx), lazy-loaded
│  ├─ api-contract/           zod request/response schemas shared by the CLI and web
│  ├─ core-server/            DB schema, services, storage, ranking. Used by web + worker.
│  ├─ cli/                    `traces` bin: commands + Ink TUI
│  └─ config/                 tsconfig/biome presets
├─ fixtures/                  synthetic agent sessions + expected canonical outputs (no real user data)
├─ docs/                      PLAN.md, FORMAT.md (spec), REDACTION.md, API.md
├─ turbo.json, pnpm-workspace.yaml, biome.json, .github/workflows/ci.yml
```

**[DECISION] Tooling (versions checked 2026-11-28):** pnpm workspaces, Turborepo, Biome (lint + format, since Next 16 removed `next lint`), Vitest, tsdown (CLI bundle), Drizzle ORM + drizzle-kit, Tailwind v4 + shadcn/ui.
- **Next.js 16.4.x** (App Router, Turbopack default, React 19.3, **`proxy.ts`** in place of `middleware.ts`, async `params`/`cookies()`/`headers()`, Cache Components on).
- **@clerk/nextjs 7.x** (Core 3), with `clerkMiddleware()` in `proxy.ts`.
- **Ink 8** (ESM-only, React ≥ 19.3, Node ≥ 22).
- Node 24 LTS on servers. **The CLI requires Node ≥ 22** (Ink 8's minimum).

---

## 4. Standard trace format: `traces.host/v1`

The schema lives in `packages/format` (zod is the source of truth, and JSON Schema is generated from it and published at `traces.host/schema/v1.json`). The design goals are a simple shape for training, the same structure for every agent, and nothing agent-specific required to read it.

```jsonc
{
  "schema": "traces.host/v1",
  "id": "t_8fK2mQ9xLp4a",                  // assigned by server; absent in local previews
  "title": "Fix flaky retry logic in HTTP client",
  "source": {
    "agent": "claude-code",                 // claude-code | codex | pi | opencode | gemini-cli
    "agent_version": "2.3.1",
    "parser_version": "parsers@1.0.0"
  },
  "models": ["claude-opus-4-5"],            // every model seen, primary first
  "usage": {                                // summed across the session; null when the agent doesn't report it
    "input_tokens": 182344, "output_tokens": 20411,
    "cache_read_tokens": 1503221, "cache_write_tokens": 90122,
    "reasoning_tokens": null, "cost_usd": null
  },
  "stats": { "messages": 212, "turns": 9, "tool_calls": 96, "duration_ms": 1830000,
             "languages": ["typescript","sql"], "tool_kinds": {"shell":40,"read":30,"edit":20,"search":6} },
  "started_at": "2026-11-20T15:02:11Z",     // [DECISION] day precision only (time-of-day dropped, see §5)
  "tools": [ { "name": "Bash", "kind": "shell" } ],   // tools used; vendor tool schemas not included
  "messages": [
    { "role": "user", "content": [ { "type": "text", "text": "The retry test is flaky…" } ] },
    { "role": "assistant", "model": "claude-opus-4-5",
      "usage": { "input_tokens": 1200, "output_tokens": 340, "cache_read_tokens": 0, "cache_write_tokens": 0 },
      "content": [
        { "type": "reasoning", "form": "summary", "text": "Likely a timer race…" },
        { "type": "text", "text": "Let me look at the client." },
        { "type": "tool_call", "id": "c1", "name": "Bash", "kind": "shell",
          "arguments": { "command": "rg -n retry src/" } }
      ] },
    { "role": "tool", "tool_call_id": "c1", "name": "Bash", "is_error": false,
      "content": [ { "type": "text", "text": "src/http.ts:42: …" } ] },
    { "role": "event", "content": [ { "type": "compaction", "text": "Summary of earlier context…" } ] }
  ],
  "subagents": [
    { "id": "s1", "parent_tool_call_id": "c7", "agent_type": "explore", "models": ["…"], "messages": [ … ] }
  ],
  "redaction": { "redactor_version": "redact@1.0.0", "counts": { "secret": 2, "path": 31, "email": 1, "person": 1 } },
  "license": "CC0-1.0"
}
```

Normalization rules:
- **Roles:** `user`, `assistant`, `tool`, `event` (compaction, model switch, interruption, mode change). There is no `system` role. **[DECISION]** Vendor system prompts (for example Codex `base_instructions`, which is OpenAI's prompt and the same in every trace) are **dropped**. User-authored context the agent injected (CLAUDE.md/AGENTS.md contents) is kept as the user content it was, and it gets redacted like everything else.
- **Content parts:** `text`, `reasoning`, `tool_call`, `image` (always `{type:"image", omitted:true, mime}`; **[DECISION]** image bytes are never uploaded because screenshots leak personal info), `compaction`.
- **Reasoning:** `{type:"reasoning", text, form: "raw" | "summary"}`. Raw chain-of-thought is rare: Claude Code mostly stores *summarized* thinking, Codex stores only summaries next to encrypted content, and Gemini stores thought summaries. Only Pi and OpenCode keep raw provider text. Training users need to know which they're getting, so `form` is explicit and exports can filter on it. Encrypted or signed reasoning (Codex `encrypted_content`, Claude signatures, Pi `redacted`) is **dropped**, and empty reasoning blocks are dropped.
- **Usage semantics:** `input_tokens` = **uncached** input (Anthropic convention), with `cache_read_tokens` / `cache_write_tokens` separate and `reasoning_tokens` counted inside `output_tokens`. Adapters normalize to this (for example Codex subtracts cached tokens). Fields an agent doesn't report are `null`, never `0`.
- **Tool kinds:** each tool keeps its original `name` and also gets a normalized `kind` (`shell`, `read`, `write`, `edit`, `search`, `web`, `subagent`, `todo`, `ask_user`, `mcp`, `other`) so traces can be compared across agents. The mapping tables live in each adapter.
- **Branching:** Claude Code `parentUuid` and Pi `id/parentId` form trees. **[DECISION]** Export the **final active branch** (leaf to root) and drop abandoned branches (they could become an optional `branches` field in v2).
- **Subagents:** nested under `subagents[]` and linked by `parent_tool_call_id`.
- **Internal records** (`api-request*`, `data-flow-records`, `deferred_tools_*`, file-history snapshots, UI state) are dropped.
- **Tool results** larger than **[DECISION] 64 KB** are truncated with a marker (`…[truncated 182,331 bytes]`) to keep traces trainable and limit leak surface.

Export conversions (in `packages/format/convert/*`): **[DECISION]** v1 ships `canonical` (default) and `openai-chat` (`messages[]` with `tool_calls`, reasoning dropped or kept via a flag). More formats (ShareGPT, Anthropic messages) are cheap to add later.

---

## 5. Redaction engine (`packages/redact`)

> This is the highest-risk part of the product. It's still sold as **use at your own risk**, but it should be the most thorough open redactor available.

### Pipeline (runs on the canonical object, so it's the same for every agent)

1. **Identity hints** (collected locally by the CLI, never uploaded): OS username, home directory, hostname/computer name, full name (`id -F` on macOS, GECOS on Linux), `git config user.name/email` (global and per-repo), git remote owner/org names, the user's GitHub username, and a **user denylist** in `~/.config/traces/redact.toml` (company, client and project names, internal domains). Each hint is matched in every encoding it shows up in: plain, case variants, slug forms (`-Users-jmarlow-`), JSON-escaped and URL-encoded paths, Windows `C:\\Users\\jmarlow`, and `~jmarlow`.
2. **Sensitive-file suppression:** if a tool call reads or prints a known sensitive file (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `.aws/credentials`, `.docker/config.json`, kubeconfig, shell history, `*.sqlite` from browsers, keychains, `credentials.json`, `service-account*.json`), the whole result is replaced with `[REDACTED_FILE_CONTENT: .env]`.
3. **Secret rules:** a rule pack ported from **betterleaks** (MIT, 486 rules, the maintained successor to gitleaks), with the license notice kept, plus our own rules. A build script converts the upstream TOML (Go RE2 syntax) into JS `RegExp`, rewriting inline `(?i)` modifiers, and every rule is tested against its upstream examples. **trufflehog is AGPL, so none of its patterns or code get ported.** Coverage includes: cloud keys (AWS, GCP, Azure), LLM keys (Anthropic, OpenAI, Gemini, OpenRouter, Groq, xAI, …), GitHub/GitLab tokens, Stripe, Slack, Twilio, SendGrid, npm/PyPI tokens, JWTs, PEM private-key blocks, SSH keys, DB connection strings with credentials, `user:pass@` in URLs, `Authorization:`/`Cookie:` headers, presigned-URL signatures, `.env`-style `SECRET/TOKEN/PASSWORD/KEY=…` assignments, Clerk/Supabase/Firebase/Railway/Vercel tokens.
4. **Entropy detector:** Shannon entropy on base64/hex/alphanumeric tokens ≥ 20 chars, with a lower threshold near secret-ish keywords. An allowlist covers things that look random but aren't secrets (UUIDs in code, lockfile integrity hashes, CSS hashes) and gets tested against a false-positive corpus.
5. **PII rules:** emails, phone numbers (libphonenumber-js), public IPv4/IPv6 (loopback and RFC1918 kept), MAC addresses, credit cards (Luhn), SSNs, IBANs, GPS coordinates, street-address heuristics.
6. **Paths and infrastructure:** the session's project root becomes **`/workspace/project`** (decided: generalized by default, because folder names reveal clients and products; opt in with `keep_project_name = true`), other home paths become `~/…`, and usernames are stripped from all paths. Hostnames and internal domains are matched from hints plus `*.local`, `*.internal`, `*.corp`. Git remote URLs become `github.com/<owner>/<repo>` placeholders. **[DECISION]** Commit SHAs are replaced with consistent fake SHAs, because real ones can be looked up to find a public repo's author.
7. **NER (local model):** runs on **natural-language text** (user messages, assistant text, reasoning, code comments in tool output, within a size limit). Loaded lazily from `packages/redact-ner`, with weights downloaded once to `~/.cache/traces/models` and checked against a checksum.
   - **CLI:** `Xenova/bert-base-NER` (PER/ORG/LOC, about 108 MB int8), downloaded on first use after asking. `--no-ner` turns it off. **[DECISION]** NER runs `onnxruntime-node` directly (tokenizer from `@huggingface/tokenizers`) instead of transformers.js v4, because v4 needs Node ≥ 26.4 and that would raise the CLI's minimum Node version. If ONNX can't load (unsupported platform), the CLI warns, continues without NER and flags the trace `ner_disabled`.
   - **CLI, high strength (`strength = "high"` / `--strength high`):** runs **`openai/privacy-filter`** (Apache-2.0, ONNX, spans: person, email, phone, address, account number, URL, date, secret; about 950 MB q4 download, can use about 4 GB RAM) **together with** bert-base-NER, merging both models' entities (the redactor resolves overlaps). Needs both models: if either is missing or can't load, the run has no NER instead of falling back to one model. Opt-in because of its size. Low strength (default) runs bert-base-NER alone. Tool output is processed within a byte budget per trace.
   - **Server:** none. The worker no longer loads a model or redacts.
   - ai4privacy models are **excluded** (CC-BY-NC license).
8. **Metadata scrubbing:** session ids, request ids and message UUIDs are re-keyed. Timestamps are reduced to day precision and per-message timestamps become offsets from the start (keeps durations, removes time-of-day). `gitBranch` is dropped. Agent versions are kept.
9. **Verification pass:** the full detector stack runs again on the **output**. Any remaining high-confidence hit **blocks the upload** (fail closed) and is shown to the user.

### Placeholders
Typed and consistent within a trace: `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_1]`, `[REDACTED_PERSON_2]`, `[REDACTED_HOST_1]`. The same original value always gets the same placeholder within one trace (an HMAC with a per-trace random salt that is thrown away), so the conversation stays coherent for training.

### Outputs
- The redacted canonical trace.
- A `RedactionReport`: counts per category plus **spans** (offsets in the *redacted* text) so the CLI and website can highlight every redaction. Original values are **never** included.
- `riskFlags`: for example "read .env", "NER found 3 person names", "high entropy near 'token'". These show up prominently in the TUI and the draft review.

### Local config `~/.config/traces/redact.toml`
`deny = ["Acme Corp", "project-falcon"]`, `allow = ["my-public-oss-name"]`, `ner = true`, `keep_project_name = false`.

### Quality bar (enforced in CI)
- **Recall corpus:** ≥ 500 synthetic planted secrets/PII across every category, embedded in realistic traces. Required: **100% on secrets and file suppression, ≥ 98% on structured PII**, NER measured and tracked.
- **False-positive corpus:** real-looking code (lockfiles, hashes, base64 assets, UUIDs). The FP rate is tracked so over-redaction doesn't quietly ruin training value.
- Each fixed miss becomes a regression test.

---

## 6. Parsers (`packages/parsers`)

The adapter interface:

```ts
interface AgentAdapter {
  agent: AgentId;
  discover(env: DiscoverEnv): AsyncIterable<SessionRef>;   // fast: path, mtime, size, cheap header info
  summarize(ref: SessionRef): Promise<SessionSummary>;      // title (first prompt), counts, model, tokens: drives the TUI
  parse(ref: SessionRef): Promise<ParseResult>;             // → CanonicalTrace (unredacted) + warnings[]
}
```

| Adapter | Source | Key handling (verified against source and local files, 2026-11-28) |
|---|---|---|
| **claude-code** | `$CLAUDE_CONFIG_DIR` or `~/.claude/projects/<slug>/<uuid>.jsonl` + `<uuid>/subagents/agent-<id>.jsonl` + `.meta.json` + `<uuid>/tool-results/` | Active branch = walk `parentUuid` up from **`last-prompt.leafUuid`** (fall back to the newest leaf). Merge streamed lines that share `message.id`. Count **usage once per `message.id`**, because it's repeated on every streamed line and summing naively over-counts. Reasoning tokens come from `usage.output_tokens_details.thinking_tokens`. Drop `<synthetic>` model messages. Compaction = `system/compact_boundary` + the following `isCompactSummary` user line → `compaction` event. Subagents: `.meta.json` gives `agentType`, `model`, and `toolUseId` (= parent `tool_use.id`). Large outputs are pulled in from `tool-results/` (then truncated per §4). **Never read** `api-request*` / `data-flow-records` (they contain the system prompt and request params), `file-history-*`, `atis-latch`, `session-owner`. |
| **codex** | `$CODEX_HOME` or `~/.codex/{sessions,archived_sessions}/**/rollout-*.jsonl[.zst]` | Most files are zstd: decompress with `fzstd` (pure JS). Build the conversation from **`response_item`**, not `event_msg` (event types changed across versions). Model from `turn_context.model`, provider from `session_meta`. Usage per response from `token_usage_record` (fall back to `event_msg.token_count.last_token_usage`). **`input_tokens` includes cached tokens, so subtract `cached_input_tokens`** to match the canonical meaning. `function_call`↔`function_call_output` and `custom_tool_call`↔`custom_tool_call_output` paired by `call_id`. `apply_patch` is a custom tool with the raw patch as input. Reasoning: `summary` only (`encrypted_content` dropped). `developer`-role messages are harness instructions and get dropped. `compacted`/`compaction` items → compaction event. **Subagents are separate rollout files**: link them through `session_meta.source.subagent.thread_spawn.parent_thread_id` and the `collaboration` namespace `spawn_agent` call. Forks (`forked_from_id`) are shown as their own sessions. |
| **pi** | `$PI_CODING_AGENT_DIR` or `~/.pi/agent/sessions/--<slug>--/<ts>_<uuid>.jsonl` (session format v3, repo now `earendil-works/pi`) | Tree via `id/parentId`. Active leaf = last appended entry. Tool results are `role:"toolResult"` linked by `toolCallId`. Usage and cost per assistant message (`reasoning` is a subset of `output`). Side-call `usage` entries count toward session totals but aren't messages. `compaction` and `branch_summary` → events. `context_edit` is applied (replacement text) before export. `thinking.redacted` / signatures dropped. `model_change` → event. |
| **opencode** | `$OPENCODE_DB` or `~/.local/share/opencode/opencode.db` (plus `opencode-<channel>.db`). Legacy `storage/{session,message,part}` JSON from before 2026 is still supported. | Open read-only with `node:sqlite` (WAL-safe, `mode=ro`). **Detect the schema version**: the v1.19 tables `session/message/part` and the upcoming `session_v2/session_message/session_part` (already on `dev`). Tool call + result live in one `tool` part (`callID`, `state.{status,input,output,error}`). Tokens per message (`tokens.{input,output,reasoning,cache.read,cache.write}`). `patch`/`snapshot`/`retry`/`step-*` parts are dropped (step-finish only feeds usage). Subagents: child sessions via `session.parent_id` / tool `state.metadata.sessionId`. |
| **gemini-cli** | `~/.gemini/tmp/<project>/chats/session-*.jsonl` (+ legacy `.json`), subagents in `chats/<parentSessionId>/*.jsonl`, sandbox root `~/.cache/.gemini` | **Must be replayed**: line 1 is metadata. Records with an `id` are upserted. Apply `$set`, `$patch` (`content`, `toolCalls`, `removeIds`, `orderIds`), and `$rewindTo` in order. `gemini` records carry `model`, `tokens{input,output,cached,thoughts,tool,total}` (no cache-write), `thoughts[]` (summaries), and `toolCalls[]` with **embedded results**, which get split into canonical `tool_call` + `tool` messages. `info`/`warning`/`error` records → events or dropped. `/chat save` checkpoints are **out of scope** (no model or token data). |

Each adapter also honors env/config overrides (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_DATA_HOME`, Windows paths), and **unknown record types become warnings, not errors**. Fixtures in `/fixtures/<agent>/` are *synthetic* sessions written to match the real schemas, with golden canonical outputs. Snapshot tests catch format drift.

---

## 7. CLI (`packages/cli`, npm package **`@traces-host/cli`**, bin `traces`)

### Commands
| Command | What it does |
|---|---|
| `traces` / `traces upload` | Opens the TUI (below) |
| `traces login` | OAuth device-code login through Clerk (§9). Tokens stored in the OS keychain (`@napi-rs/keyring`), falling back to `~/.config/traces/credentials.json` with mode 0600. `TRACES_TOKEN` (Clerk API key) for CI. |
| `traces logout`, `traces whoami` | Revokes the OAuth token / shows the account |
| `traces list [--agent] [--json]` | Lists local sessions without the TUI |
| `traces preview <session> [--out file]` | Prints the exact redacted JSON that would be uploaded, with no network calls. Works **without logging in**. |
| `traces upload <session…> [--publish] [--yes] [--title] [--collection owner/name]` | Non-interactive upload, optionally into a collection |
| `traces config` | Edit the denylist/allowlist, NER on/off |
| `traces doctor` | Shows detected agents, paths, session counts, NER model status, CLI vs server redactor version |
| `traces pull <owner/name\|collection-url> [--format]` | Downloads a collection export (for dataset builders) |

### TUI (Ink)
1. **Picker:** sessions from every agent in one list, newest first. Columns: ☐, agent badge, title (first prompt, redacted preview), project (redacted), date, messages, tokens, model, state (`new` / `uploaded` / `changed since upload` / `active now`). Keys: `↑↓` move, `space` toggle, `a` select all visible, `/` fuzzy filter, `tab` cycle agent filter, `p` preview, `enter` continue, `q` quit. Lists stay smooth with thousands of sessions (windowed rendering, lazy `summarize`).
2. **Review:** for each selected trace, redaction counts per category, **risk flags** in red, and an option to page through the redacted content with placeholders highlighted. Any trace that failed verification is **blocked** and the reason is shown.
3. **Confirm and upload:** a one-time disclaimer (use at your own risk, CC0 on publish), a draft/publish toggle and a collection picker (`c` cycles your collections; `--collection` preselects one), then per-trace progress bars. At the end it prints draft links (`traces.host/drafts`).

**Retention warning:** Claude Code deletes transcripts after `cleanupPeriodDays` (default 30), so `traces doctor` and the TUI point this out and explain how to raise the setting.

Local state lives in `~/.local/state/traces/uploads.json`: a hash of `(agent, sessionId)` mapped to `{traceId, contentHash}`. That's how the picker knows a session was already uploaded or has changed. Re-uploading a changed session **updates the same draft or trace** (new revision) instead of creating a duplicate.

The CLI sends `X-Traces-Client: cli/<ver> redact/<ver>`, and the server can reject CLI versions with known redaction bugs (`426` → "please upgrade").

---

## 8. Website (`apps/web`)

| Route | Purpose |
|---|---|
| `/` | Landing: what it is, `npx @traces-host/cli login`, top traces this week, stats |
| `/explore` | Tabs **Traces** and **Collections**. Traces search: query box plus filters (agent, model, language, tool kinds, token range, date, **min author rep**, **min quality**, quality preset), sort (relevance / top / hot / new), result cards (title, author + rep badge, chips, tokens, votes, add-to-collection) |
| `/t/[id]` | Trace viewer: virtualized conversation, collapsible reasoning and tool I/O, Shiki highlighting, styled redaction chips, metadata sidebar, votes, download (canonical / openai-chat), add to collection, report |
| `/u/[username]` | Profile: reputation, traces, public collections, collections they contribute to |
| `/explore/collections` | Public collections: search, tag filter, sort (trending / likes / traces / updated) |
| `/c/[owner]/[name]` | Collection, like a Hugging Face repo: **Card** tab (README + stats sidebar: traces, tokens, agents, models, languages, contributors), **Traces** tab (items; owner and contributors add, remove, reorder (owner), bulk add), **Settings** (owner: details, README, tags, contributors, rename, delete). Header: like, "Upload here" (CLI command), export. Old names and `/c/[id]` links redirect. |
| `/upload` | Upload instructions with a CLI command builder (optionally into one of your collections) |
| `/drafts`, `/drafts/[id]` | Draft review: redactions highlighted, risk flags, **manual redact** (select text → redact), edit title/description/tags, Publish (CC0 checkbox) / Delete |
| `/dashboard/{traces,collections,exports}` | Manage your own content |
| `/settings/{tokens,account}` | Connected CLI sessions (Clerk OAuth grants) + Clerk API keys for CI: create and revoke. Delete account (deletes all traces and collections). |
| `/docs/*` | CLI guide, format spec (FORMAT.md), redaction details, API |
| `/terms`, `/privacy`, `/disclaimer` | Legal: use at your own risk, CC0 grant, takedown/PII process |
| `/admin/{reports,quarantine,users,audit,system}` | Moderation: report queue grouped by trace, quarantine review, user search with ban/unban and vote voiding, audit log, cost recompute |

Security in the UI: trace content is **untrusted**. Markdown is rendered with `react-markdown` without raw HTML, there's a strict CSP, and nothing in trace content uses `dangerouslySetInnerHTML`.

---

## 9. Auth

- **Web:** Clerk (`@clerk/nextjs`), GitHub as the only connection. A Clerk webhook (`user.created/updated/deleted`) syncs into `users`, and `github.refresh` fetches GitHub account age from the public GitHub API to decide vote eligibility.
- **CLI login: OAuth Device Authorization Grant (RFC 8628) through Clerk.** Clerk added this grant to its OAuth applications on 2026-09-08. It's a real OAuth login in the terminal, it works over SSH and on headless machines (no loopback port needed), and Clerk does all the token work.
  1. Register a **public** Clerk OAuth application `traces-cli` with the device grant enabled and scopes `profile email offline_access`.
  2. `traces login` → `POST https://<clerk-frontend-api>/oauth/device_authorization` → shows `user_code` and opens `verification_uri_complete` (falls back to printing the URL).
  3. The user approves on Clerk's consent page (signed in with GitHub). The CLI polls the token endpoint at the given `interval` and gets an access token (1-day lifetime) + refresh token.
  4. Tokens are stored in the OS keychain (`@napi-rs/keyring`), with `~/.config/traces/credentials.json` (0600) as the fallback. The CLI refreshes them on its own.
  5. Route handlers verify with `auth({ acceptsToken: ['session_token', 'oauth_token'] })` behind a single `requireUser()` helper. Use **opaque** tokens so revocation is immediate.
- **CI / non-interactive:** users can create a **Clerk user API key** (GA since 2026-04-17) from `/settings/tokens` and set `TRACES_TOKEN`. The server also accepts `api_key`.
- **Fallback (decided: use it if Clerk's device grant is still beta or support-gated on your plan):** a traces.host-hosted device-code page (same UX) that, once approved, mints a Clerk **user API key** and returns it to the polling CLI. Either way the user sees the same thing. We don't store any tokens ourselves.
- **GitHub identity:** Clerk's `ExternalAccount` gives `providerUserId` (numeric GitHub ID, survives renames) and `username` (requires usernames enabled on the Clerk instance). It has no account-creation date, so `github.refresh` calls `GET https://api.github.com/user/{id}` for `created_at` to decide vote eligibility.
- **Webhooks:** `verifyWebhook(req)` from `@clerk/nextjs/webhooks` with `CLERK_WEBHOOK_SIGNING_SECRET`.

---

## 10. Data model (Postgres via Drizzle)

- `users`: id, clerk_user_id, github_id, github_username, github_created_at, display_name, avatar_url, role (user|admin), reputation (int, cached), banned_at, tos_accepted_at, created_at
- (No token tables. Clerk issues and stores OAuth tokens and API keys. Only the fallback flow would add a short-lived `cli_auth_requests` table.)
- `traces`: id (public nanoid), user_id, status (uploading|processing|draft|published|quarantined|removed), source_key_hash (dedupe/update), revision, title, description, tags[], agent, agent_version, primary_model, models[], input/output/cache_read/cache_write/reasoning tokens, cost_usd, message_count, turn_count, tool_call_count, duration_ms, languages[], tool_kinds jsonb, size_bytes, blob_key, content_sha256, schema_version, redactor_version_client, redactor_version_server, redaction_counts jsonb, risk_flags jsonb, up_w, down_w, upvotes, downvotes, quality (float), hot_score, top_score, download_count, published_at, created_at, updated_at, header_vector tsvector (GIN), plus a trigram index on title
- `trace_search_chunks`: trace_id, ord, kind (prompt|assistant), vector tsvector (GIN)
- `trace_revisions`: trace_id, revision, blob_key, created_at (re-uploads and manual redactions; old blobs deleted once superseded)
- `trace_votes`: (trace_id, user_id) PK, value ±1, weight, created_at
- `collections`: id, owner_id, name (unique per owner, `^[a-z0-9][a-z0-9._-]{0,63}$`), title, description, readme, tags, visibility (public|private), item_count, like_count, download_count, hidden_at, hidden_reason, updated_at
- `collection_items`: (collection_id, trace_id) PK, position, note, added_by, added_at
- `collection_members`: (collection_id, user_id) PK, role (`contributor`), added_at · `collection_likes`: (collection_id, user_id) PK · `collection_redirects`: (owner_id, old_name) PK → collection_id
- `uploads.collection_id`: collection to add the trace to once processed
- `exports`: id, user_id, collection_id?, filter jsonb, format, status, blob_key, trace_count, size_bytes, expires_at
- `reports`: id, trace_id, reporter_id, reason (pii_leak|secret_leak|low_quality|spam|malicious|other), details, status, resolved_by
- `reputation_events`: id, user_id, delta, reason, trace_id?, vote_id?, created_at (an audit ledger, so reputation can always be recomputed)
- `audit_log`: admin actions

Blobs: `traces/<id>/r<rev>.json.gz` and `exports/<id>.zip`. Incoming uploads go to `incoming/<uploadId>.json.gz` and are deleted after processing.

---

## 11. Upload and processing pipeline

1. CLI: `POST /api/v1/uploads {agent, source_key_hash, size, sha256, client versions}` → `{uploadId, presignedPutUrl}`. Size cap **[DECISION] 50 MB compressed / 200 MB decompressed**.
2. CLI: `PUT` the gzipped redacted canonical JSON to the bucket.
3. CLI: `POST /api/v1/uploads/:id/complete` → trace row in `processing`, `trace.process` job enqueued.
4. Worker: stream-gunzip with a decompressed-size guard → zod-validate v1 (a client redaction summary is required) → compute metadata → build `header_vector` + search chunks → write the blob exactly as redacted by the CLI → status `draft` (or `published` if `--publish`). Risk flags come from the CLI's summary.
5. The CLI polls `GET /api/v1/traces/:id` until it's ready and prints the link.

Minimum content gate: at least 1 user message and 1 assistant message. Anything trivially empty is rejected.

---

## 12. Search

Postgres FTS. A single tsvector per trace won't work: Postgres caps a tsvector at **1 MB and 16,383 positions**, and traces run to hundreds of KB. So:
- `traces.header_vector` (A: title/tags/description, B: first user prompt, D: tool names/models) for fast matching on titles and metadata.
- `trace_search_chunks(trace_id, ord, kind, vector)`: user prompts + assistant text/reasoning split into ~8 KB chunks (tool output excluded), GIN-indexed. A trace's match score is its best chunk's rank, and its header rank is boosted.
- Queries use `websearch_to_tsquery`, plus `pg_trgm` for fuzzy titles and identifiers. Filters are indexed columns. Ranking:
- `relevance`: `ts_rank_cd × (0.5 + quality)`
- `top`: `top_score`; `hot`: `hot_score`; `new`: `published_at`

Default listings hide traces with `quality < 0.3` once they have at least 5 weighted votes (a "show hidden" toggle brings them back). The `SearchService` interface keeps the door open for **ParadeDB pg_search** (BM25, has a Railway template, AGPL but run as a separate service) or **pg_textsearch** (PostgreSQL license) once the corpus nears ~1M traces.

---

## 13. Votes, reputation, ranking (`core-server/ranking`, all constants in one tunable module)

- **Vote eligibility:** GitHub account ≥ 30 days old, traces.host account ≥ 72 hours old, not banned, not the trace's author. Rate-limited (for example 200 votes per day).
- **Voter weight:** `w = 1 + min(2, log10(1 + max(0, rep)/10))`, so between 1 and 3.
- **Trace quality (Bayesian, using author reputation as the prior):**
  `p0 = 0.5 + 0.3·tanh(rep_author / 200)` (between 0.2 and 0.8), `k = 4`
  `quality = (U + k·p0) / (U + D + k)`, where U and D are the summed weights of up- and down-votes.
  New traces from high-reputation authors start higher, low-reputation authors start lower, and real votes quickly outweigh the prior. This is how reputation affects how high or low traces show up.
- **Author reputation:** `Σ over published traces of 10·sign(U−D)·log2(1+|U−D|)`. The log keeps one viral trace from dominating. A trace removed by a moderator as spam costs −50. **PII self-reports are never penalized**, because we want leaks reported.
- `top_score = quality · log2(2 + U + D)`; `hot_score = top_score / (age_hours + 2)^0.8`
- **Quality presets for search and export:** *All*, *No negatives* (quality ≥ 0.45, rep ≥ 0), *Trusted* (quality ≥ 0.6, rep ≥ 50), or custom min-rep / min-quality values.
- Votes update trace counters and author reputation in one transaction (and write `reputation_events`). A nightly `reputation.recompute` rebuilds everything from the ledger, and also applies weight changes and voided votes.
- Not in v1, noted for later: vote-ring detection, admin vote voiding (the table supports it).

---

## 14. Collections and exports

- Anyone can create collections, **public or private**. Collections can hold any published trace (including other people's) plus your own drafts (drafts are excluded from exports until published).
- Collections work like Hugging Face repos: addressed as `/c/<owner>/<name>` (renames leave a redirect), with a README card, tags, likes, download counts and a stats sidebar. Public, non-empty collections are listed under **Explore → Collections** (trending = recent likes weighted against age since the last update).
- **Contributors:** the owner adds users by username (effective immediately). Contributors can add published traces and their own drafts, and remove what they added; only the owner edits settings, reorders or deletes. Contributors can leave.
- **Uploading into a collection:** `POST /uploads` takes `collectionId`. Write access is checked when the upload starts and again when processing finishes; the trace is added inside the same transaction. The web "Upload here" button and `/upload` page give the matching `traces upload --collection owner/name` command; the dashboard can bulk-add existing traces.
- Admins can hide a collection (audited as `collection.hide` / `collection.unhide`); hidden collections are visible only to the owner and admins.
- **Zip export** (worker job `export.build`, streamed straight from the bucket into a zip and back to the bucket with a multipart upload, link valid for 24 hours):
  ```
  traces-host-<owner>-<name>-<date>.zip
  ├─ README.md          dataset card with HF-compatible YAML front-matter (license: cc0-1.0, collection tags) and the collection README
  ├─ LICENSE            CC0-1.0 text
  ├─ manifest.json      collection info, filters applied, export time, schema version, counts, sha256 per shard
  ├─ schema.json        traces.host/v1 JSON Schema
  └─ data/train-00000-of-0000N.jsonl   one trace per line, ~100 MB shards
  ```
  The format is selectable (`canonical` | `openai-chat`). The **quality filters** (min rep / min quality / preset) apply at export time, and the manifest records what was excluded. Limits: **[DECISION]** 10,000 traces or 2 GB per export. Exports are cached by (collection content hash, format, filters).
- **Search-result export** works the same way, starting from a filter instead of a collection.
- Single-trace download: `/api/v1/traces/:id/download?format=canonical|openai-chat`.

---

## 15. REST API (`/api/v1`, schemas in `packages/api-contract`)

`GET /me` · `POST /uploads` · `POST /uploads/:id/complete` · `GET /traces` (search + filters) · `GET/PATCH/DELETE /traces/:id` · `POST /traces/:id/{publish,unpublish}` · `GET /traces/:id/download` · `PUT/DELETE /traces/:id/vote` · `POST /traces/:id/report` · `GET/POST /collections` · `GET /collections/{search,resolve}` · `GET/PATCH/DELETE /collections/:id` · `POST/DELETE /collections/:id/items` · `POST /collections/:id/items/bulk` · `PUT/DELETE /collections/:id/like` · `GET/POST /collections/:id/members` · `DELETE /collections/:id/members/:userId` · `GET /me/traces` · `POST /exports` · `GET /exports/:id` · `POST /api/webhooks/clerk`. CLI auth goes through Clerk's OAuth endpoints, so there are no auth routes of our own unless we need the fallback.

Rate limiting is a Postgres token bucket per user and per IP on uploads, votes, reports and exports. Errors follow a consistent `{error:{code,message}}` shape.

---

## 16. Moderation, safety, legal

- **Report button** on every trace. A `pii_leak`/`secret_leak` report from the owner, or from any user with rep ≥ 20, **immediately quarantines** the trace (hidden, pending owner or admin review). Other reasons go to the admin queue.
- Owners can unpublish or delete at any time. Deleting removes the blobs and invalidates cached exports that contain the trace. The terms make clear that **exports people already downloaded can't be recalled**.
- Publishing requires the current Terms version (`TERMS_VERSION` in core-server; bumped only for material changes, which makes everyone accept again), accepted in Settings or by the CLI (`POST /me/terms`). The CC0 grant is confirmed again at each publish.
- Moderator-removed traces keep their content for 90 days (`removedContentRetentionDays`), then cleanup purges it; the row stays as the moderation record and keeps blocking re-uploads. Owners can purge earlier; admins can place a legal hold that stops both.
- A ban hides all of the user's traces. Banned users can still delete their account; the GitHub id is then kept in `banned_github_accounts`, so signing up again creates a banned account until an admin unbans it.
- Admin: quarantine/restore, remove, ban, void votes, audit log.

---

## 17. Infrastructure (Railway)

- Project `traces-host`, environments **staging** and **production**.
- Services: `web` (Next.js standalone build, `node packages/core-server/scripts/migrate.ts` as the pre-deploy command), `worker` (same repo, different start command), `Postgres` (extensions `pg_trgm`, `unaccent`), `Bucket`. Infrastructure as code: [`.railway/railway.ts`](../../.railway/railway.ts), Node pinned in `railpack.json`; setup steps in [DEPLOY.md](../DEPLOY.md).
- Env: Clerk keys + `CLERK_WEBHOOK_SIGNING_SECRET` + OAuth app client id (public, baked into the CLI), `DATABASE_URL`, bucket vars (`BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, `ENDPOINT`), `APP_URL`.
- Railway buckets have **no lifecycle rules and no public access**, so: every download goes through short-lived presigned GET URLs (bucket egress is free), and the `cleanup` job deletes expired exports, orphaned `incoming/` uploads and superseded revisions.
- Run `SELECT * FROM pg_available_extensions` on staging before relying on `pg_trgm`/`unaccent`.
- CI (GitHub Actions): biome, typecheck, vitest for every package, redaction recall/FP gates, and a CLI bundle-size check. The CLI is published to npm from tags with provenance.
- **Per your rules:** I will **ask before** provisioning anything on Railway, touching production, or publishing to npm.

---

## 18. Testing strategy (in-memory only, per your preferences)

- `format`: schema round-trips, JSON Schema generation, converter goldens.
- `parsers`: synthetic fixture sessions per agent (including zstd Codex files and an OpenCode SQLite fixture built in memory) → golden canonical snapshots, plus unknown-record and malformed-line tolerance.
- `redact`: recall/FP corpora with thresholds, property tests (fast-check) for placeholder consistency and "verification pass never finds anything after redaction", hint-encoding variants.
- `core-server`: services and SQL against **PGlite** (in-memory Postgres) and S3 via `aws-sdk-client-mock`. Covers ranking math, vote transactions, search queries, the export zip builder (in-memory streams).
- `web`: route-handler tests (mocked auth, PGlite) for auth, upload, vote, collection and export.
- `cli`: command tests with a mocked API, Ink TUI tests with `ink-testing-library`.
- No browser, Docker, deployed or E2E testing unless you ask.

---

## 19. Phases

| # | Milestone | Deliverable |
|---|---|---|
| | **Start here (decided): offline core first, phases 0–4** | |
| 0 | Scaffold | Monorepo, tooling, CI, empty packages |
| 1 | Format | `packages/format` + FORMAT.md + JSON Schema |
| 2 | Parsers | 5 adapters (incl. zstd, SQLite schema detection, Gemini replay, Codex cross-file subagents) + fixtures + discovery |
| 3 | Redaction | Engine, betterleaks rule port, entropy, hints, bert-NER + privacy-filter backends (both CLI), corpora + CI gates |
| 4 | Offline CLI | `list`, `preview`, `config`, `doctor`, TUI picker/review (useful before the server exists) |
| 5 | Web foundation | Next.js + Clerk + Drizzle schema/migrations + storage + worker skeleton (Railway staging set up **after your approval**) |
| 6 | Auth + upload | Device-code login, tokens, upload pipeline, drafts review + publish |
| 7 | Viewing | Trace viewer, profiles, downloads |
| 8 | Search | FTS, filters, sorting |
| 9 | Reputation | Votes, weights, quality, ranking, presets |
| 10 | Collections + exports | CRUD, zip builder, `traces pull` |
| 11 | Safety + legal | Reports, quarantine, admin, ToS/disclaimer, docs |
| 12 | Launch hardening | Rate limits, abuse checks, npm publish, production deploy (**with approval**) |
