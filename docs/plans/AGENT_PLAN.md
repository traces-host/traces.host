# Traces Code: free-inference coding agent (OpenCode fork)

> Status: **REVISION 2 IMPLEMENTED (2026-11-30), not deployed.** Revision 1 (auto-sync with local NER in the agent) was built and tested in memory. Revision 2 replaces auto-sync with credit for published Traces Code traces; it is built and tested in memory (migrations `0007_inference`, `0008_credit` not yet applied to a real Postgres; the binary not built or run).
>
> **Revision 2 decisions (owner, 2026-11-30):**
> - **No auto-sync.** The agent never uploads, redacts or runs NER. Users upload Traces Code sessions with the `traces` CLI like any other agent (`traces upload`), with the CLI's normal redaction, NER and review. Since 2026-12-01, `/traces upload` and `/traces publish` inside Traces Code start the user's installed CLI (`traces rpc`) on explicit request and ask for every consent in forms; the CLI still does the redaction and the upload (see [SDK_PLAN.md](SDK_PLAN.md)). The agent-only NER work (embedded WASM, `redact-ner/bundled`, sha256 pins, `redact` `riskFlags`) is reverted.
> - **Kept server features:** pending updates for re-uploads of published traces, encrypted memory of website redactions re-applied to later uploads, and owner-set titles kept (§5.2).
> - **Credit (§9):** publishing a Traces Code trace earns credit: two admin rates, USD per 1M **input** tokens and USD per 1M **output** tokens, whose amounts add up (uncached input, output including reasoning; cache read/write excluded; subagents included). Only Traces Code traces earn, and only on tokens the gateway verifiably served for that session. Credit is spent **before** the 5-hour and weekly limits. It expires 30 days after it is granted. Unpublishing takes back 5% of what the session earned, every time; deleting takes back 50%; moderator removal takes back 100%. Clawbacks larger than the remaining credit become debt, repaid from future credit, and cleared if it stays unchanged for 15 days. Credit abuse patterns raise flags on the admin dashboard (§10), and the privacy policy says so.
> - **No web search.** The `websearch` tool is not registered (patch 0001), so the model never sees it, even if a plugin adds a search provider. `webfetch` (fetching a URL from the user's machine) stays.
> - **Legal:** the Terms, Privacy notice and Disclaimer describe Traces Code, the gateway, credit and credit-abuse flags. This is a material change, so `TERMS_VERSION` is bumped from `2026-11-30` (main) to `2026-11-30.2`: every user accepts again before their next publish. `LEGAL_LAST_UPDATED` stays `2026-11-30`, the day the pages changed.
>
> **Still true from revision 1:**
> - **Credential path:** the stored traces.host key reaches the SDK as `Authorization: Bearer`. The `http.request` hook always replaces it with the gateway token and signature. If signing fails, the request is never sent.
> - **Isolation:** the fork's background service uses its own ports, 0xC0E0/0xC0E1 (Windows 0x70E0/0x70E1), so it runs next to OpenCode. The README in `apps/agent` lists the remaining (non-startup) opencode.ai touchpoints.
> - **Gateway, single replica:** the concurrency cap and key cooldowns live in memory per replica. That is fine for one replica; with several, the effective cap scales with the replica count.
> - **Status surfaces:** a server plugin can't write a persistent status line, so status shows as TUI toasts plus the on-demand `/traces` command. Sign-in goes through the TUI's connect flow ("Sign in with traces.host").

## 0. What we're building

**Traces Code** (`traces-code`) is a fork of OpenCode V2 that:

1. Uses only the traces.host inference gateway. Inference is free to the user and paid for by traces.host.
2. Never uploads anything itself. Users upload Traces Code sessions with the `traces` CLI like any other agent's (`traces upload`, or the picker): the CLI reads them from the agent's local database, redacts them locally with its normal engine, NER and review, and uploads a **private draft**. A root session and all its subagents are one trace.
3. Earns its users **credit** when they publish Traces Code traces (§9). The CLI uploads each session under the same key the agent signs that session's inference with, so the server can match a published trace to the tokens the gateway served for it.

Admins configure, in the admin panel:

- **Providers**: OpenAI-compatible or Anthropic-compatible upstreams, each with **many API keys**.
- **Models**: the public catalog, with USD prices per 1M tokens for input, output, cache read and cache write.
- **Routes**: several providers can serve one model.
- **Default usage limits**: a **5-hour** and a **weekly** USD budget, plus per-user overrides.

### Locked-in decisions

| Area | Decision |
|---|---|
| Upstream | `anomalyco/opencode` V2 (`dev` branch), pinned to a commit. V1 is maintenance-only. |
| Fork form | A **patch set inside this monorepo** (`apps/agent`). It holds an upstream pin, an overlay of new files and a few small patches. A script materializes the tree. Upstream moves at 300–700 commits/week, so changes are kept small and mechanical (§6). |
| Agent id | `traces-code`, added to `AGENT_IDS` in `@traces-host/format`. |
| Gateway | New Railway service `apps/gateway` (plain `node:http`, streaming). It is separate from Next.js because it holds long streams and has a different scaling profile. |
| Wire format | The agent always talks **Anthropic Messages** to the gateway. The gateway passes it straight through to Anthropic upstreams and translates to and from Chat Completions for OpenAI-compatible upstreams. That is one translation pair instead of a matrix. |
| Agent-only API | Undocumented `/tc/1/*` routes, short-lived tokens, per-request HMAC signatures, a client-version gate, no CORS and no standard OpenAI or Anthropic paths (§3). This deters casual reuse of the credentials in other agents. It cannot stop a determined user, since the client is open source. |
| Key choice | Round-robin across a provider's healthy keys when a session first needs a key, then **sticky per (session, model)**. Failover re-pins (§4.3). |
| Limits | USD. **5h** and **weekly** windows begin at first use and reset when they elapse (fixed windows that start on first use). Cost = upstream-reported usage × admin price for the model. |
| Upload | Optional and manual: the user uploads a session with the `traces` CLI when they choose to, like any other agent's. Every upload is a **private draft** unless the CLI is told to publish; publishing stays a deliberate action. The agent itself never uploads, redacts or runs NER. |
| Published trace, more turns | A new upload becomes a **pending revision**. The public version stays as it is until the owner reviews and publishes the update (§5.2). |
| Privacy | The gateway **never stores prompt or response content**. It keeps usage metadata only: tokens, cost, model, provider, key id, a hashed session key. Sessions stay on the user's machine until they upload one with the CLI, which redacts it locally first. Manual web redactions are re-applied to later revisions (encrypted at rest). |

---

## 1. Architecture

```
┌──────────────── user machine ───────────────────────────────┐
│ traces-code (OpenCode V2 fork, Bun binary)                  │
│  TracesPlugin (built-in, guarded):                          │
│   - integration "traces": device login → traces.host key    │
│   - provider "traces": catalog from gateway, Anthropic wire │
│   - http.request hook: token + HMAC signature headers,      │
│       signed with the root session's key                    │
│   - /traces, usage and credit toasts                        │
│  sessions → <XDG data>/traces-code/opencode.db (SQLite)     │
│                                                             │
│ traces CLI (`traces upload`, on demand):                    │
│   read the db → convert → redact (+NER) → review → upload   │
└───────────┬───────────────────────────────┬─────────────────┘
            │ /tc/1/* (signed)              │ /api/v1/* (Bearer traces key)
┌───────────▼──────────────┐   ┌────────────▼────────────────────────────┐
│ apps/gateway (Railway)   │   │ apps/web (Next.js)                      │
│  verify token+sig        │   │  POST /api/v1/agent/token (mint)        │
│  limits (5h/week USD)    │   │  uploads (existing) + agent changes     │
│  route model→provider→key│   │  admin "Inference" tab, /settings/usage │
│  stream + translate      │   └────────────┬────────────────────────────┘
│  record usage            │                │
└───────────┬──────────────┘                │
            └──────────── Postgres (core-server) ── Bucket ──┘
```

Shared packages:

- `packages/agent-protocol` (new, runtime-agnostic and WebCrypto-only): header names, the token format (mint and verify), request signing, catalog/usage/error shapes, and path constants. It is used by web, the gateway and the agent.
- `packages/agent-core` (new, Node/Bun, no Effect): device login and the auth client, the gateway client (token, catalog, usage and credit, request signing) and the root-session resolver that subagent requests are signed with. It is tested in Node with vitest and bundled into the fork's overlay as one ESM file that imports nothing but Node built-ins.
- `packages/parsers`: the CLI's `traces-code` adapter reads the agent's SQLite database (`session_v2`, `session_message`, `session_part`) and converts a root session with its subagents to `traces.host/v1`. The tables it relies on are pinned in `fixtures/traces-code/schema.sql`, and `apps/agent/scripts/check.mjs` fails when upstream changes them.
- `packages/core-server`: inference tables and services, upload changes, and the secret box.

---

## 2. Data model (`packages/core-server/src/db/schema.ts`, migrations `0007_inference.sql` and `0008_credit.sql`; credit tables in §9.1)

Money is stored as **integer micro-USD** (`bigint`). Prices are stored as USD per 1M tokens (`double precision`). The cost of a request in micro-USD is `Σ tokens × price_per_M`, rounded to an integer.

| Table | Columns (main) |
|---|---|
| `inference_settings` (singleton `id = 1`) | `enabled` (global kill switch, default false), `default_limit_5h_micros`, `default_limit_week_micros` (null = unlimited), `max_concurrent_requests` (per user, default 4), the four credit settings (§9.1), `updated_at`, `updated_by` |
| `inference_user_limits` | `user_id` PK, `limit_5h_micros`, `limit_week_micros` (null = use default), `blocked` (no inference), `note`, `updated_at`, `updated_by` |
| `inference_providers` | `id` (`ip_…`), `name`, `format` (`anthropic` \| `openai`), `base_url`, `headers` jsonb (non-secret extras), `enabled`, `rr_cursor` bigint, timestamps |
| `inference_provider_keys` | `id` (`ik_…`), `provider_id`, `label`, `secret` (secret-box ciphertext), `last4`, `enabled`, `status` (`active` \| `invalid`), `last_error`, `last_used_at`, `created_at` |
| `inference_models` | `id` (public slug), `name`, `description`, `enabled`, `is_default`, `sort_order`, `context_window`, `max_output_tokens`, `reasoning`, `vision`, `price_input`, `price_output`, `price_cache_read`, `price_cache_write`, timestamps |
| `inference_model_routes` | PK (`model_id`, `provider_id`), `upstream_model`, `priority` (lower = preferred), `weight`, `enabled` |
| `inference_session_affinity` | PK (`session_key`, `model_id`), `user_id`, `provider_id`, `key_id`, `updated_at`. The `session_key` is a sha256 hash, never a raw id. |
| `inference_usage_windows` | PK (`user_id`, `kind` ∈ `5h`,`week`), `started_at`, `spent_micros` |
| `inference_usage` | `id` bigserial, `user_id`, `model_id`, `provider_id`, `key_id`, `session_key`, token columns, `cost_micros`, `credit_micros` (the part paid from credit, `0 ≤ credit ≤ cost`), `status` (`ok` \| `error` \| `aborted`), `http_status`, `duration_ms`, `created_at`. Kept for **90 days** (worker cleanup). |
| `trace_manual_redactions` | `trace_id` PK, `secret` (secret-box ciphertext of a JSON string array), `updated_at` |
| `traces` (+2 columns) | `pending_revision` int null, `title_source` (`derived` \| `user`, default `derived`) |

**Secret box** (`core-server/src/util/secret-box.ts`): AES-256-GCM, key from `SECRETS_ENCRYPTION_KEY` (32 bytes, base64). The format is `sb1:<iv b64url>:<ciphertext+tag b64url>`. Provider keys and manual redaction strings use it. Plaintext secrets are never logged. The admin UI only shows `last4`.

---

## 3. Agent-only protocol (`packages/agent-protocol`)

The protocol is not documented publicly. Its constants live in code only.

**Login.** The agent uses the existing traces.host device flow (`/api/v1/cli/device/start|poll`), which mints a revocable traces.host API key named "Traces Code". The key is stored in OpenCode's credential store under integration `traces`.

**Gateway token.** The agent calls `POST /api/v1/agent/token` on web with its traces key and gets back:

```json
{ "token": "tc1.<payload>.<mac>", "signingSecret": "<b64url>", "expiresAt": "…", "gatewayUrl": "https://…" }
```

- The payload is `{v:1, sub:userId, iat, exp, jti}`. The mac is `HMAC-SHA256(AGENT_TOKEN_SECRET, "tc1."+payload)`. TTL is **1 hour**.
- The signing secret is `HMAC-SHA256(AGENT_TOKEN_SECRET, "sig."+token)`, so the gateway can derive it statelessly.
- The gateway verifies the token without calling Clerk or the database. A banned or blocked user is caught by the limits lookup, which is cached for 30 s.

**Every gateway request carries these headers:**

| Header | Value |
|---|---|
| `authorization` | `Bearer tc1.…` |
| `x-tc-client` | `traces-code/<version>` (the gateway rejects versions below `MIN_AGENT_VERSION` with 426) |
| `x-tc-session` | `sha256hex("traces-code:" + opencodeSessionID)`. This is the same hash as the trace's `sourceKeyHash`. |
| `x-tc-ts` | unix seconds; it must be within ±300 s of the server clock |
| `x-tc-sig` | `b64url(HMAC-SHA256(signingSecret, "tc1\n"+ts+"\n"+METHOD+"\n"+pathAndQuery+"\n"+session+"\n"+sha256hex(body)))` |

**Routes:**

- `GET /tc/1/catalog` returns the enabled models: id, name, description, context window, max output, `reasoning`, `vision`, prices (for display), and the default model.
- `POST /tc/1/infer` takes an Anthropic Messages body with `model` set to a catalog id and `stream: true`, and returns an Anthropic SSE stream. Errors use the Anthropic error envelope `{type:"error", error:{type, message}}` plus `tc` details (`code`, `window`, `resetsAt`), so the agent shows a readable message.
- `GET /tc/1/usage` returns both windows (`limitUsd`, `spentUsd`, `resetsAt`) and whether inference is enabled.
- `GET /healthz` is unauthenticated and used by Railway.

Every other path returns a bare 404, and no CORS headers are sent.

**Error codes** (`tc.code`):

| Code | Status |
|---|---|
| `unauthorized` | 401 |
| `bad_signature` | 401 |
| `client_outdated` | 426 |
| `inference_disabled` | 503 |
| `blocked` | 403 |
| `limit_reached` | 429, with `window` and `resetsAt` |
| `too_many_concurrent` | 429 |
| `model_not_found` | 404 |
| `no_capacity` | 503 |
| `upstream_error` | 502 |
| `bad_request` | 400 |

---

## 4. Gateway (`apps/gateway`)

### 4.1 Request path for `/tc/1/infer`

1. Read the body, capped at 32 MB. Verify the token and signature, then check the client version.
2. Load the runtime snapshot, cached in memory for 15 s: settings, models, routes, providers, key metadata. Return `model_not_found` if the model is missing or disabled.
3. Run the limits check, with each user's state cached for 30 s and dropped after every request that user makes:
   - the user is blocked → `blocked`
   - inference is globally off → `inference_disabled`
   - in-flight requests are at or above `max_concurrent_requests` → `too_many_concurrent`
   - for each window whose `spent ≥ limit` (and has not expired) → `limit_reached`
4. Pick a route and key (§4.3), then send the request upstream:
   - `anthropic` upstream: body passed through with `model` replaced by `upstream_model`; headers `x-api-key` and `anthropic-version`.
   - `openai` upstream: Anthropic is translated to Chat Completions (§4.4), with `stream_options.include_usage = true`, and the response stream is translated back to Anthropic SSE.
5. Stream to the client while parsing usage out of the stream.
6. When the stream ends (completed, error or client abort), compute the cost, atomically add it to both windows (starting a window if none is active), and insert an `inference_usage` row. Usage the upstream reported before an abort is still charged.

### 4.2 Limits

- The effective limit is the user override, falling back to the admin default; null means unlimited.
- A window starts at the first request made while no window of that kind is active, and runs for 5 h or 7 d.
- **Credit first (§9):** the user state carries the spendable credit balance. While it is above 0 the window pre-check is skipped, so a user whose windows are spent is still admitted. A blocked or banned user is refused regardless of credit.
- The pre-check rejects a request only when the budget is already spent. One request can push a window past its limit (or spend more than the remaining credit), and the concurrency cap bounds that overshoot.
- Recording is one transaction: the request's cost comes out of unexpired credit lots first (soonest-expiring first, rows locked `FOR UPDATE`), `inference_usage.credit_micros` records that part, and only the remainder (`charged`) goes to the windows. A request paid entirely from credit (or free) never opens a window.
- The window update is a single SQL upsert: `spent = CASE WHEN started_at + interval <= now THEN charged ELSE spent + charged END`. `started_at` is reset the same way.
- The same transaction upserts `inference_session_totals` for `ok` and `aborted` requests that carry `x-tc-session`: the verified token totals earning reads (§9).

### 4.3 Routing and key stickiness

- **Provider choice** for (session, model): if an affinity row exists and its route, provider and key are still usable, use it. Otherwise:
  1. Collect the enabled routes whose provider is enabled and has at least one usable key.
  2. Take the lowest `priority` tier.
  3. Pick by weighted choice, seeded by the session key so retries stay stable.
- **Key choice** for a new pin: the provider's usable keys sorted by id, picked by `rr_cursor` (`UPDATE … SET rr_cursor = rr_cursor + 1 RETURNING`) modulo the key count. That is round-robin across sessions. The pin is stored in `inference_session_affinity` and cached in an in-memory LRU. The database is written only when the pin changes, plus a `updated_at` touch at most every 10 minutes.
- **Failover** happens only before the first byte goes to the client.
  - 429 or 529: put the key on cooldown in memory (`Retry-After`, or 30 s).
  - 401 or 403: mark the key `invalid` in the database and write an audit entry (actor = system).
  - 5xx, connection error or timeout: cooldown of 10 s.
  - Then try another key on the same provider, then the next route. At most 4 attempts.
  - The route and key that succeed are re-pinned.
- Affinity rows idle for more than 7 days are pruned by the worker.

### 4.4 Anthropic ⇄ Chat Completions translation

**Request**

- `system` → a system message.
- Messages:
  - `text` → text content.
  - `image` → `image_url` data URL.
  - `tool_use` → assistant `tool_calls`.
  - `tool_result` → a `tool` role message.
  - `thinking` blocks are dropped from replayed history, except `reasoning_content` for upstreams that echo it.
- `tools` → `function` tools. `tool_choice` is mapped. `max_tokens` → `max_completion_tokens`. `temperature` and `top_p` are copied. `stop_sequences` → `stop`.
- `thinking.budget_tokens` → `reasoning_effort` (≤4k low, ≤16k medium, otherwise high), applied only when the model has `reasoning`.
- `cache_control` is stripped.

**Stream**

- `delta.content` → `text_delta`.
- `delta.reasoning_content` or `delta.reasoning` → `thinking_delta`.
- `delta.tool_calls` → a `tool_use` block plus `input_json_delta`.
- `finish_reason` → `stop_reason` (`stop` → `end_turn`, `length` → `max_tokens`, `tool_calls` → `tool_use`).
- Final `usage` → `message_delta.usage`. Input tokens are `prompt_tokens - cached_tokens`; cache read is `cached_tokens`; cache write is 0.

---

## 5. traces.host server changes

### 5.1 Traces Code traces

- `AGENT_IDS` and `LOCAL_AGENT_IDS` gain `traces-code`, and the web UI and the CLI get a label and badge for it.
- Uploads come from the `traces` CLI, so they use the CLI's upload endpoint, rate limits and version gate like every other agent's. There is no agent-specific upload path or bucket.
- The CLI's `sourceKeyHash` for a Traces Code trace is `sha256("traces-code:" + rootSessionId)`, which is `sessionKey(rootSessionId)` in `agent-protocol`, the `x-tc-session` value the agent signs every request of that session (subagents included) with. Credit (§9) joins on it.
- `parseClientHeader` recognizes `traces-code/<ver>`, which the agent sends on its own API calls (token mint, `/me`). Version gating uses `MIN_AGENT_VERSION` for it.

### 5.2 Re-uploads

- **Draft or processing:** the existing behavior stays: a new revision replaces the draft.
- **Published, upload without `publish: true`:** the new revision is stored as `pending_revision`.
  - The blob and the `trace_revisions` row are written.
  - The live trace's columns, search index and exports are **not** touched.
  - The owner sees "Update waiting for review", can open the pending revision on the review page, and can **Publish update** or **Discard update**.
  - Publishing the update applies the pending revision the same way processing applies an upload, and supersedes the old one.
  - A further pending upload replaces the previous pending one.
  - The CLI's `--publish` keeps going live immediately.
- **Title:** while `title_source = 'derived'`, each processed upload refreshes the title. Owner edits set `title_source = 'user'`, and after that uploads never change the title.
- **Manual redactions:** when an owner redacts strings on the web, the strings are merged into `trace_manual_redactions` (encrypted).
  - Every later upload of that trace, live or pending, has them re-applied in processing before it is stored.
  - Manual redaction of a trace with a pending revision applies to both revisions.

### 5.3 New web endpoints and pages

- `POST /api/v1/agent/token` (`requireUser`) mints the gateway token (§3). It sends `503` when `AGENT_TOKEN_SECRET` or `GATEWAY_URL` is not configured.
- `/settings/usage`: the user's two windows (spent, limit, reset time) and recent usage by model. The page shows no content, because none is stored.
- The admin **Inference** tab has these sections:
  - **Settings**: enabled, default 5h and weekly limits, concurrency.
  - **Models**: create/edit, prices, capabilities, default, routes.
  - **Providers**: create/edit, add/disable/delete keys showing `last4` only, re-activate invalid keys.
  - **Limits**: per-user overrides and blocks, looked up by username.
  - **Usage**: totals for the last 24 h and 7 d by model, provider and top users.

  Every mutation writes `audit_log`.

---

## 6. The fork (`apps/agent`)

### 6.1 Layout

```
apps/agent/
  upstream.json            { repo, ref (commit sha), version }
  overlay/                 files copied verbatim into the upstream tree
    packages/core/src/plugin/traces/*.ts   Effect glue (TracesPlugin)
  patches/*.patch          small upstream edits (registration, branding, defaults)
  scripts/prepare.mjs      clone/fetch upstream@ref → .upstream/, apply patches, copy overlay,
                           bundle @traces-host/agent-core → overlay vendor file
  scripts/check.mjs        upstream typecheck of the touched packages (needs bun), session-schema guard
  scripts/session-schema.mjs   pins upstream's session tables for the CLI's traces-code adapter
  scripts/update-upstream.mjs  bump ref, re-apply, report conflicts
  README.md
```

`.upstream/` is gitignored. Release builds run upstream's own `packages/cli/script/build.ts` on the prepared tree, with our channel and name defines.

### 6.2 Upstream patches (keep them tiny)

- **`plugin/internal.ts`**:
  - Remove `ModelsDevPlugin`, `ProviderPlugins`, `DynamicProviderPlugin`, `ConfigProviderPlugin`, `WebSearchPlugins`, the `websearch` tool (`WebSearchTool.Plugin`), and the OpenCode Console provider.
  - Add `TracesPlugin` and put it in `guarded`.
- **Branding**: app name `traces-code` (`util/global.ts`), so config, data, cache and state live in their own XDG directories and the OpenCode database is never touched.
  - CLI name define.
  - A different default background-server port, so it does not collide with a running OpenCode.
  - The update channel is pointed at our releases, or autoupdate is disabled until those exist.
  - The models.dev fetch is disabled by default.
  - Visible names and logo text change.
- No telemetry is added. Upstream has none except opt-in OTLP.

### 6.3 TracesPlugin behavior

- **Login:** on first run with no credential, the TUI's connect flow offers "Sign in with traces.host". This is a device code shown with a URL; the user approves in the browser. An API key works too.
- **Provider `traces`:**
  - Models come from `/tc/1/catalog`.
  - The catalog is cached in plugin storage and refreshed in the background every 10 minutes and after each sign-in, so startup never blocks.
  - The default model is the catalog default.
- **Signing:** the `http.request` hook runs for provider `traces` only. It rewrites the URL to `/tc/1/infer`, adds the token and signature headers, and refreshes the token 5 minutes before expiry.
  - Every request is signed with its **root** session: a subagent's requests carry its root's id, found by walking `parentID` (cached per process). The gateway's usage for a whole session tree therefore shares one hashed session key, the key the CLI uploads that tree under (§5.1).
- **Usage and credit:** after a root session's turn ends (`session.execution.{succeeded,failed,interrupted}`), the plugin checks usage, at most once a minute, and shows a toast when a window passes 80% or 100%, when turns were paid from credit ("Using credit ($X left)", at most once per session an hour), and when credit runs out.
- **Uploads:** none. Sessions stay in the agent's local database until the user uploads one with the CLI.

### 6.4 User-facing surfaces

- TUI toasts:
  - Usage warnings at 80% and 100% of a window, including when it resets.
  - "Using credit ($X left)" and "Credit used up, now on your normal limits."
  - Inference switched off or back on by an admin.
- `/traces`: the signed-in account, the 5-hour and weekly windows, the credit balance with its next expiry and any debt, and the command to upload the current session (`traces upload <root session id>`).
- Sign-in and sign-out go through the TUI's connect flow.

---

## 7. Testing (in memory only)

| Area | Tests |
|---|---|
| `agent-protocol` | token round-trip, expiry, tampering, signature vectors |
| `agent-core` | device login and auth client; gateway client against a fake server (token reuse and refresh, catalog, usage and credit parsing, signing); root-session resolution (depth, caching, cycles, unreadable parents) |
| `parsers` | the `traces-code` converter against synthetic export fixtures (golden canonical output); the adapter against a SQLite database built from the pinned upstream schema (root with subagents, tool calls, reasoning, usage, revert, compaction, part storage shapes, unsettled messages, a live WAL database) |
| `cli` | a Traces Code session uploads under `sessionKey(rootSessionId)` |
| `core-server` (PGlite) | inference admin CRUD and audit; window math (start, accumulate, expiry, concurrency); affinity and round-robin; usage pruning; pending revisions; title source; manual redaction re-apply |
| `gateway` | routing, stickiness and failover with a fake upstream `fetch`; Anthropic passthrough usage parsing; Chat Completions translation (request and stream) golden tests; auth failures; limit errors |
| `web` | route handler tests in the existing style |
| fork | upstream `bun` typecheck of the overlay, and the session-schema guard. **Building or running the binary is out of scope** unless the owner asks. |

## 8. Environment variables

| Var | Service | Purpose |
|---|---|---|
| `SECRETS_ENCRYPTION_KEY` | web, worker, gateway | 32-byte base64 secret-box key |
| `AGENT_TOKEN_SECRET` | web, gateway | ≥ 32 bytes; mints and verifies gateway tokens |
| `GATEWAY_URL` | web | returned to agents at token mint |
| `MIN_AGENT_VERSION` | web, gateway | 426 for older agents |
| `DATABASE_URL`, `PORT`, `LOG_LEVEL` | gateway | standard |
| `TRACES_API_URL` | agent | points a development build at another traces.host deployment, as for the `traces` CLI |

---

## 9. Credit for published Traces Code traces (revision 2)

Constants live in `packages/core-server/src/services/credit.ts` (`CREDIT_RULES`) and are documented here; admin-tunable values live in `inference_settings`. Money is integer micro-USD: grants round **down**, clawback shares round **half up** (basis points, BigInt math, so large totals stay exact), and no balance, lot or debt ever goes negative.

| Rule | Value |
|---|---|
| Earn rates | `inference_settings.credit_input_micros_per_mtok` and `credit_output_micros_per_mtok` (micro-USD per 1M counted input / output tokens; the admin enters USD per 1M). The two amounts add up; a null or 0 rate means that token type earns nothing, and earning is off when both are null or 0 |
| Caps (admin, null = none) | `credit_max_per_trace_micros` (total a session can earn), `credit_max_per_week_micros` (Σ `earn` events of the user in the rolling last 7 days; admin grants don't count), `credit_max_balance_micros` (spendable balance after a grant; limits the new lot only, never debt repayment) |
| Counted tokens | `min(claimed, verified)` **per token type**: `counted_input = min(claimed input, verified input)`, `counted_output = min(claimed output, verified output)`, so claimed tokens can't move to the better-paid type. Claimed = the live revision's `input_tokens` / `output_tokens` (uncached input; output includes reasoning; cache excluded; subagents included, since the trace's usage sums them). Verified = `input_tokens` / `output_tokens` of the gateway's `inference_session_totals` row for (trace owner, trace `source_key_hash`) |
| Who earns | Only traces with `agent = 'traces-code'`, owned by the user the gateway served. No verified totals (other agents, other users' sessions, totals whose last request is 180+ days old, even before cleanup prunes them) → nothing |
| When | Whenever a revision becomes live **while the trace is published**: `publish` (draft → published), `publishPendingRevision` on a published trace, and processing an upload that goes live as published (`publish: true`). Same transaction as the status change, after the trace row is locked. Paid immediately, no hold period. Restoring a quarantined trace does not earn |
| Amount | `gross = floor((input_rate × counted_input + output_rate × counted_output) / 1e6)` (one floor of the sum); `owed = max(0, min(gross, per-trace cap) − earned)`, where `earned` = Σ `earn` events for user + source key (before clawbacks). Then `grant = min(owed, weekly room)`. Updates earn only new tokens; republishing the same tokens earns nothing; delete + re-upload never earns twice (events are keyed by source key and outlive the trace) |
| Debt first | `repay = min(grant, debt)`; `lot = min(grant − repay, balance room)`. `earn.amount_micros = repay + lot` (only what was actually granted counts as earned). A part that a weekly or balance cap held back stays owed and can be earned by a later live revision |
| Expiry | Each lot expires 30 days after it is granted (admin grants: 1–365 days, default 30) |
| Spending | Credit is spent **before** the windows. Admission: allowed if the user isn't blocked or banned and has spendable credit or room in both windows. Recording: the request's cost comes out of unexpired, unrevoked lots, soonest-expiring first (then by id); the remainder is charged to the 5h and weekly windows exactly as before. `inference_usage.credit_micros` records the credit part. Spending is not an event |
| Unpublish (owner) | Takes back 5% of the session's earned total, **every time**. Republishing doesn't restore it. An admin unpublishing someone else's trace takes nothing |
| Delete (owner) | Takes back 50% of the earned total. An admin deleting someone else's trace takes nothing. The owner deleting a trace a moderator removed is recorded as a delete (the ceiling leaves 0) |
| Moderator removal | Takes back everything not yet taken back (100% in total) |
| Clawback ceiling | A session's clawbacks never exceed its earned total. Once the ceiling is reached a clawback is still recorded (amount 0) so repeat counts stay right; a session that never earned records nothing |
| Taking back | From the user's unexpired lots (any session), soonest-expiring first; whatever the balance can't cover is added to debt (`to_debt_micros`) |
| Debt | Repaid from future earned credit (admin grants don't repay it). Any change restarts its clock (`changed_at`). If it stays unchanged for 15 days it is cleared to 0: reads treat it as 0 at once; the hourly cleanup (or the next credit mutation for that user, whichever comes first) records the `debt_forgiven` event and flags. Debt never touches the 5h or weekly limits and never blocks inference |
| Gateway totals retention | `inference_session_totals` rows are deleted 180 days after the session's last request (hourly cleanup) |
| Expiry records | The hourly cleanup records one `expire` event per lot that expired with credit left and zeroes its `remaining_micros` (reads already ignore expired lots) |
| Ban | No effect on credit (a banned user can't use inference; admins can revoke credit) |
| Account deletion | Everything cascades |
| Concurrency | Every credit mutation (earn, clawback, admin action, cleanup) first locks the user's `inference_credit_debts` row (created on first use), so concurrent publishes, clawbacks and grants for one user serialize and can't double-grant. Spending only locks lot rows, in the same order clawbacks use, so it never waits on that lock. Lock order everywhere: trace → user credit row → lots |

### 9.1 Tables (migrations `0008_credit.sql`, `0009_credit_split_rates.sql`)

| Table | Columns (main) |
|---|---|
| `inference_settings` (+5) | `credit_input_micros_per_mtok`, `credit_output_micros_per_mtok`, `credit_max_per_trace_micros`, `credit_max_per_week_micros`, `credit_max_balance_micros` (all bigint null, check ≥ 0). `0009` replaced the single `credit_micros_per_mtok` with the input/output pair, copying its value into both |
| `inference_usage` (+1) | `credit_micros` bigint not null default 0 (check `0 ≤ credit_micros ≤ cost_micros`) |
| `inference_session_totals` | PK (`user_id` cascade, `session_key`), `input_tokens`, `output_tokens` (bigint), `request_count`, `first_at`, `last_at`; index `last_at`. Upserted in the same transaction that records each `ok` or `aborted` request with an `x-tc-session` |
| `inference_credit_lots` | `id` (`cl_…`), `user_id` (cascade), `source` (`earned` \| `admin`), `trace_id` (no FK, kept after delete; null for admin), `source_key_hash` (null for admin), `amount_micros` (> 0), `remaining_micros` (0…amount), `created_at`, `expires_at`, `revoked_at`; index (`user_id`, `expires_at`) |
| `inference_credit_events` | `id` bigserial, `user_id` (cascade), `kind` (`earn`, `debt_repaid`, `clawback_unpublish`, `clawback_delete`, `clawback_moderation`, `expire`, `debt_forgiven`, `admin_grant`, `admin_revoke`, `admin_debt_cleared`), `trace_id`, `source_key_hash`, `lot_id` (the lot an `earn`/`admin_grant` created or an `expire`/`admin_revoke` emptied), `tokens` (counted input + output tokens for `earn`), `input_tokens` / `output_tokens` (the counted split for `earn`; null on events from before `0009`), `amount_micros` (the event's total), `from_credit_micros`, `to_debt_micros`, `actor_id` (admin, set null), `note` (admin note, `admin_*` only; owners don't see it), `created_at`; indexes (`user_id`, `created_at`) and (`user_id`, `source_key_hash`, `kind`). The history `/settings/usage` and the admin screens show; per-session earned and clawed-back totals are sums over it. An earn that repays debt writes `earn` (total) and `debt_repaid` (the repayment) |
| `inference_credit_debts` | `user_id` PK (cascade), `debt_micros` (≥ 0), `changed_at`. Doubles as the per-user credit lock |
| `inference_credit_flags` | §10 |

### 9.2 Surfaces

- **Protocol:** `UsageResponse.credit = { balanceUsd, debtUsd, nextExpiry: { usd, at } | null }` (`nextExpiry` is the soonest-expiring lot's remaining credit; `debtUsd` is the effective debt).
- **Agent:** `/traces` shows the balance, debt and next expiry. Toasts: "Using credit ($X left)" when a turn was paid from credit, "Credit used up, now on your normal limits", and the existing 80% / 100% window toasts.
- **Web, owner:** `/settings/usage` shows balance, debt (without a forgiveness date: the 15-day rule is not advertised in the UI), lots with expiry and status, and the event history. The publish dialog of a Traces Code trace shows "Publishing earns about $X of Traces Code credit" (`credit.estimatePublish`, the same math as the earn hook, computed on the server). The unpublish and delete confirmations show what will be taken back when it is more than 0 (`credit.estimateClawback`; unpublish asks for confirmation only then). Publishing an update estimates with the pending revision's own token counts, both on the review page (`/drafts/[id]/pending`) and in the "Publish update" dialog on the trace page. The trace page reads the pending revision's content for that only when the owner views their own published Traces Code trace with an update waiting. Estimates are computed in the page loaders (`ownerCreditEstimates`), not through an API route.
- **Web, admin (Inference tab):** credit settings; per user (looked up by username, `?creditUser=`): balance, effective and stored debt with its last change, lots, events, flags, grant credit (admin lot), revoke one lot or all, clear debt; the flags queue (§10) and an open-flag count badge. Every mutation writes `audit_log` (`inference.settings.update`, `inference.credit.grant`, `inference.credit.revoke`, `inference.credit.clear_debt`, `inference.credit_flag.review`, `inference.credit_flag.dismiss`).

---

## 10. Credit flags (revision 2)

Flags record credit behavior for admins to review. They never act on their own: admins decide (block inference, revoke credit, clear or keep debt). Flags are raised in the same transaction as the event that causes them.

| Kind | Severity | Raised when | `trace_id` · `amount_micros` · `details` |
|---|---|---|---|
| `delete_after_credit` | warn | The owner deletes a trace whose session earned credit (also a removed trace) | the trace · earned total · `earnedMicros`, `clawbackMicros` |
| `spent_then_clawed` | warn | A clawback can't be covered by the balance and creates or increases debt | the trace · amount added to debt · `clawbackMicros`, `toDebtMicros`, `debtMicros` |
| `debt_forgiven` | high | Debt is cleared after 15 unchanged days | null · amount forgiven · `forgivenMicros`, `unchangedDays` |
| `repeat_unpublish` | warn | The same session (across delete and re-upload) is unpublished after earning credit 2+ times (`reason: "same_trace"`, flag on the trace), or the user unpublishes credited traces 3+ times within 30 days (`reason: "many_unpublishes"`, user-level flag) | the trace or null · the clawback · `reason`, `unpublishes`, `earnedMicros` or `windowDays` |
| `repeat_debt_forgiven` | high | A second `debt_forgiven` within 90 days | null · amount forgiven · `forgivenMicros`, `forgivenCount`, `windowDays` |

At most one **open** flag per (user, kind, trace) at a time (partial unique index on `coalesce(trace_id, '')` where `status = 'open'`); repeats bump `count` and `last_seen_at`, add to `amount_micros`, replace `details` with the latest occurrence's and append the event id to `details.eventIds` (last 20). After a review, the next occurrence opens a new flag. Thresholds are constants in `CREDIT_RULES.flags`.

`inference_credit_flags`: `id` (`cf_…`), `user_id` (cascade), `kind`, `severity` (`info` \| `warn` \| `high`), `trace_id` (no FK), `amount_micros`, `details` jsonb (amounts, counts, event ids; never content), `count`, `first_seen_at`, `last_seen_at`, `status` (`open` \| `reviewed` \| `dismissed`), `reviewed_at`, `reviewed_by` (set null), `review_note`. Only open flags can be reviewed or dismissed; reviews are audited. The admin dashboard shows the open count as a badge, a filterable queue (kind, severity, status) and each user's flag history next to their credit.
