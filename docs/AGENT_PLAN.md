# Traces Code: free-inference coding agent (OpenCode fork)

> Status: **IMPLEMENTED (2026-11-30), not deployed.** Everything is built and tested in memory. The fork typechecks against upstream, but the `traces-code` binary has not been built or run.
> Decisions below come from the owner's answers plus defaults chosen for user friendliness, privacy and resource use.
>
> **Deviations and open items found while building:**
> - **Status surfaces (§6.4):**
>   - A server plugin can't write a persistent status line, so status shows as TUI toasts (`TuiEvent.ToastShow`) plus an on-demand `/traces` command (`status`, `sync`, `ner on|off`). Usage warnings at 80% and 100% arrive as toasts after turns.
>   - There are no `traces-code login|usage|sync` CLI subcommands. Sign-in goes through the TUI's connect flow ("Sign in with traces.host").
> - **NER consent:** a server plugin has no interactive prompt, so the model is downloaded only after `/traces ner on`, with `TRACES_CODE_NER_DOWNLOAD=1`, or if the traces CLI has already cached it (shared cache). A one-time toast explains how to opt in.
> - **NER inside the compiled binary is not solved yet.**
>   - redact-ner falls back from `onnxruntime-node` to `onnxruntime-web` (WASM).
>   - But a `bun build --compile` binary has no `node_modules`, so neither runtime package is present, and the agent uploads with the `ner_disabled` flag. Rules, entropy, PII and path redaction still run.
>   - Fix before release: either download a pinned, integrity-checked `onnxruntime-web` into the model cache next to the model, or ship release builds with the runtime alongside the binary.
>   - onnxruntime-web has only been exercised under Node, not Bun.
> - **Credential path:** the stored traces.host key reaches the SDK as `Authorization: Bearer`. The `http.request` hook always replaces it with the gateway token and signature. If signing fails, the request is never sent.
> - **Isolation:** the fork's background service uses its own ports, 0xC0E0/0xC0E1 (Windows 0x70E0/0x70E1), so it runs next to OpenCode. The README in `apps/agent` lists the remaining (non-startup) opencode.ai touchpoints.
> - **Gateway, single replica:** the concurrency cap and key cooldowns live in memory per replica. That is fine for one replica; with several, the effective cap scales with the replica count.

## 0. What we're building

**Traces Code** (`traces-code`) is a fork of OpenCode V2 that:

1. Uses only the traces.host inference gateway. Inference is free to the user and paid for by traces.host.
2. Syncs every session to traces.host as a **private draft** at the end of every turn. The first turn creates the draft and later turns update the same trace.
3. Redacts each upload **locally** before it leaves the machine, with the same engine and NER model choice as the `traces` CLI.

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
| Upload | Required for every session (there is no bring-your-own-key provider in the fork). Every upload is a **private draft**. Publishing stays a manual action on the website. |
| Published trace, more turns | A new upload becomes a **pending revision**. The public version stays as it is until the owner reviews and publishes the update (§5.2). |
| Privacy | The gateway **never stores prompt or response content**. It keeps usage metadata only: tokens, cost, model, provider, key id, a hashed session key. Redaction happens before upload. Manual web redactions are re-applied to later revisions (encrypted at rest). |

---

## 1. Architecture

```
┌──────────────── user machine ───────────────────────────────┐
│ traces-code (OpenCode V2 fork, Bun binary)                  │
│  TracesPlugin (built-in, guarded):                          │
│   - integration "traces": device login → traces.host key    │
│   - provider "traces": catalog from gateway, Anthropic wire │
│   - http.request hook: token + HMAC signature headers       │
│   - session.execution.{succeeded,failed,interrupted} →      │
│       SyncEngine: export → convert → redact → upload        │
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
- `packages/agent-core` (new, Node/Bun, no Effect): converts OpenCode `SessionTransfer` data to `traces.host/v1`, runs the redaction runner (with an NER result cache), and contains the sync engine, uploader, gateway auth client and device login. It is tested in Node with vitest and bundled into the fork's overlay as one ESM file.
- `packages/core-server`: inference tables and services, upload changes, and the secret box.

---

## 2. Data model (`packages/core-server/src/db/schema.ts`, migration `0006_inference.sql`)

Money is stored as **integer micro-USD** (`bigint`). Prices are stored as USD per 1M tokens (`double precision`). The cost of a request in micro-USD is `Σ tokens × price_per_M`, rounded to an integer.

| Table | Columns (main) |
|---|---|
| `inference_settings` (singleton `id = 1`) | `enabled` (global kill switch, default false), `default_limit_5h_micros`, `default_limit_week_micros` (null = unlimited), `max_concurrent_requests` (per user, default 4), `updated_at`, `updated_by` |
| `inference_user_limits` | `user_id` PK, `limit_5h_micros`, `limit_week_micros` (null = use default), `blocked` (no inference), `note`, `updated_at`, `updated_by` |
| `inference_providers` | `id` (`ip_…`), `name`, `format` (`anthropic` \| `openai`), `base_url`, `headers` jsonb (non-secret extras), `enabled`, `rr_cursor` bigint, timestamps |
| `inference_provider_keys` | `id` (`ik_…`), `provider_id`, `label`, `secret` (secret-box ciphertext), `last4`, `enabled`, `status` (`active` \| `invalid`), `last_error`, `last_used_at`, `created_at` |
| `inference_models` | `id` (public slug), `name`, `description`, `enabled`, `is_default`, `sort_order`, `context_window`, `max_output_tokens`, `reasoning`, `vision`, `price_input`, `price_output`, `price_cache_read`, `price_cache_write`, timestamps |
| `inference_model_routes` | PK (`model_id`, `provider_id`), `upstream_model`, `priority` (lower = preferred), `weight`, `enabled` |
| `inference_session_affinity` | PK (`session_key`, `model_id`), `user_id`, `provider_id`, `key_id`, `updated_at`. The `session_key` is a sha256 hash, never a raw id. |
| `inference_usage_windows` | PK (`user_id`, `kind` ∈ `5h`,`week`), `started_at`, `spent_micros` |
| `inference_usage` | `id` bigserial, `user_id`, `model_id`, `provider_id`, `key_id`, `session_key`, token columns, `cost_micros`, `status` (`ok` \| `error` \| `aborted`), `http_status`, `duration_ms`, `created_at`. Kept for **90 days** (worker cleanup). |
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
- The pre-check rejects a request only when the budget is already spent. One request can push a window past its limit, and the concurrency cap bounds that overshoot.
- The update is a single SQL upsert: `spent = CASE WHEN started_at + interval <= now THEN cost ELSE spent + cost END`. `started_at` is reset the same way.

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

### 5.1 Uploads from the agent

- `AGENT_IDS` gains `traces-code`, and the web UI gets a label and badge for it.
- `parseClientHeader` recognizes `traces-code/<ver>`. Version gating uses `MIN_AGENT_VERSION` and `MIN_REDACTOR_VERSION`.
- Rate limits: agent uploads use their own user bucket, `upload-agent:<userId>` (capacity 240, refill 4/min), and a per-IP limit three times the CLI's. The client also throttles (§6.3).
- A 409 "still processing" is expected. The client retries with backoff, and its uploads always carry the latest state.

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
  scripts/check.mjs        upstream typecheck of the touched packages (needs bun)
  scripts/update-upstream.mjs  bump ref, re-apply, report conflicts
  README.md
```

`.upstream/` is gitignored. Release builds run upstream's own `packages/cli/script/build.ts` on the prepared tree, with our channel and name defines.

### 6.2 Upstream patches (keep them tiny)

- **`plugin/internal.ts`**:
  - Remove `ModelsDevPlugin`, `ProviderPlugins`, `DynamicProviderPlugin`, `ConfigProviderPlugin`, `WebSearchPlugins`, and the OpenCode Console provider.
  - Add `TracesPlugin` and put it in `guarded`.
- **Branding**: app name `traces-code` (`util/global.ts`), so config, data, cache and state live in their own XDG directories and the OpenCode database is never touched.
  - CLI name define.
  - A different default background-server port, so it does not collide with a running OpenCode.
  - The update channel is pointed at our releases, or autoupdate is disabled until those exist.
  - The models.dev fetch is disabled by default.
  - Visible names and logo text change.
- No telemetry is added. Upstream has none except opt-in OTLP.

### 6.3 TracesPlugin behavior

- **Login:**
  - On first run with no credential, the TUI's connect flow offers "Sign in to traces.host". This is a device code shown with a URL; the user approves in the browser.
  - The plugin then shows a first-run notice: sessions are uploaded as private drafts after local redaction, and nothing is public until the user publishes.
- **Provider `traces`:**
  - Models come from `/tc/1/catalog`.
  - The catalog is cached in plugin storage with a 10-minute TTL and stale-while-revalidate, so startup never blocks.
  - The default model is the catalog default.
- **Signing:** the `http.request` hook runs for provider `traces` only. It rewrites the URL to `/tc/1/infer`, adds the token and signature headers, and refreshes the token 5 minutes before expiry.
- **Sync engine** (per root session):
  - Trigger: `session.execution.{succeeded,failed,interrupted}` for root sessions; child sessions sync with their root.
  - Debounce 2 s, one sync in flight at a time, at least 15 s between uploads per session. Turns that arrive meanwhile are merged into one upload of the latest state.
  - Each upload exports the root and its descendants through `SessionTransfer.export`, converts them, and redacts them.
    - If the source hash is unchanged since the last upload, nothing is sent.
    - If verification fails, nothing is uploaded and the user is told (§6.4).
  - Retries back off up to 5 minutes and survive restarts: state lives in `<state>/traces-sync.json` (0600). Pending sessions are retried on startup.
  - A 403 because the user deleted the trace marks the session as detached, and syncing stops for it.
- **Redaction:**
  - Uses `@traces-host/redact` with identity hints cached per project and the user's `redact.toml`. The file is shared with the `traces` CLI, so the deny/allow lists match.
  - The NER model follows `ner_model` (`small` by default, `large` opt-in, `ner = false` off), as in the CLI. The first download asks for consent and shows its size.
  - Results are cached per text (sha256 → entities, an LRU of about 32 MB), so each turn only runs NER on new text. This is the main resource saving.
  - Runtime: `onnxruntime-node` when it can be loaded (dev runs, Node builds). Otherwise `onnxruntime-web` (WASM) inside the compiled Bun binary. If neither loads, the upload carries the `ner_disabled` flag, as in the CLI.

### 6.4 User-facing surfaces

- Status lines in the TUI:
  - "Synced draft · traces.host/drafts/…"
  - "Sync blocked: redaction found a possible secret. Review with `traces-code sync status`."
  - Usage warnings at 80% and 100% of a window, including when it resets.
- Commands: `traces-code login | logout | whoami | usage | sync status | sync now`.

---

## 7. Testing (in memory only)

| Area | Tests |
|---|---|
| `agent-protocol` | token round-trip, expiry, tampering, signature vectors |
| `agent-core` | converter against synthetic `SessionTransfer` fixtures (golden canonical output); sync engine with a fake clock and API (debounce, coalescing, 409/429 backoff, unchanged skip, detach); NER cache; uploader against a fake server |
| `core-server` (PGlite) | inference admin CRUD and audit; window math (start, accumulate, expiry, concurrency); affinity and round-robin; usage pruning; pending revisions; title source; manual redaction re-apply; agent rate-limit bucket |
| `gateway` | routing, stickiness and failover with a fake upstream `fetch`; Anthropic passthrough usage parsing; Chat Completions translation (request and stream) golden tests; auth failures; limit errors |
| `web` | route handler tests in the existing style |
| fork | upstream `bun` typecheck of the overlay. **Building or running the binary is out of scope** unless the owner asks. |

## 8. Environment variables

| Var | Service | Purpose |
|---|---|---|
| `SECRETS_ENCRYPTION_KEY` | web, worker, gateway | 32-byte base64 secret-box key |
| `AGENT_TOKEN_SECRET` | web, gateway | ≥ 32 bytes; mints and verifies gateway tokens |
| `GATEWAY_URL` | web | returned to agents at token mint |
| `MIN_AGENT_VERSION` | web, gateway | 426 for older agents |
| `DATABASE_URL`, `PORT`, `LOG_LEVEL` | gateway | standard |
