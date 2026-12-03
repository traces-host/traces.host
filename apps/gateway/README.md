# @traces-host/gateway

The agent-only inference gateway for Traces Code (design: [docs/plans/AGENT_PLAN.md](../../docs/plans/AGENT_PLAN.md)
§3–§4). The agent always speaks Anthropic Messages; the gateway passes that through to Anthropic
upstreams and translates to and from Chat Completions for OpenAI-compatible ones. Admins
configure providers, keys, models, routes and limits in the web admin panel; the gateway reads
them from Postgres through `createInferenceRuntimeService` in core-server.

| Route              | Auth   | What it does                                                    |
| ------------------ | ------ | --------------------------------------------------------------- |
| `GET /healthz`     | none   | `{"ok":true}` for Railway's healthcheck                         |
| `GET /tc/1/catalog`| signed | enabled models, prices and the default model                    |
| `POST /tc/1/infer` | signed | Anthropic Messages in, Anthropic SSE (or JSON) out              |
| `GET /tc/1/usage`  | signed | the caller's 5-hour and weekly windows                          |

Everything else is a bare 404 with no CORS headers.

## Request path (`/tc/1/infer`)

1. Token (`AGENT_TOKEN_SECRET`), client version (`MIN_AGENT_VERSION`, 426 below it; prerelease
   tags ignored, as on web), session header. Then, before the body is read: the per-user request
   rate (`GATEWAY_USER_REQUESTS_PER_MINUTE`, unlimited when unset; 429 with `Retry-After`) and a
   concurrency slot (released on any failure before dispatch). Then the body (32 MB cap, 60 s
   deadline, 408 past it) and the HMAC signature over method, path, session and body. Node's
   `requestTimeout` (120 s) bounds receiving the whole request; responses aren't limited by it.
2. Model enabled with non-zero input and output prices, inference enabled with both default
   limits and a global cap set (otherwise it counts as switched off), user not banned or
   blocked, then each spend window. Each admitted request reserves its worst case (estimated
   input plus `max_tokens` of output) until its usage is written; a window refuses when spent
   plus the user's other reservations and spooled rows reach the limit, and credit skips the
   windows only while it covers all of those plus this request. Reservations are per replica.
   Errors use the Anthropic envelope plus `tc.code`.
3. Route: the session's pin if still usable, else the best-priority tier, weighted by a seed
   from the session key, with keys assigned round-robin. 429/529 bench a key (Retry-After or
   30 s); 401, or a 403 whose body is an authentication or permission error, marks it invalid;
   any other 403 and 5xx/network/timeout bench it for 10 s; 402 benches it for 5 min; a 404
   that says the model is unknown benches the route for 5 min (any other 404 goes back to the
   agent, scrubbed). Then another key on the same provider, then the next route, at most 4
   attempts, all before the first byte. The agent never sees the upstream model id: it is
   rewritten in `message_start`, and upstream error messages are scrubbed.
4. Stream to the client while reading usage from the stream; on completion, error or client
   abort, record one `inference_usage` row and charge both windows. The row carries a request id
   (written once, however often it's retried); a failed write is retried after 0.5, 2 and 8 s,
   then kept in an in-memory spool (10k rows) written every 5 s and at shutdown. Past 1,000
   spooled rows the gateway pauses inference (`inference_disabled`) until they're written. Timeouts: 120 s for upstream
   headers, 5 min of silence between chunks. The upstream is always asked to stream: for a
   client `stream:false` request the gateway reads the same stream to the end and answers with
   the assembled `message` JSON (`src/translate/assemble.ts`), so aborts and timeouts bill the
   same way as for a stream.

In memory, per process: the runtime snapshot (15 s, single-flight, stale copy kept if a reload
fails), user limit state (30 s, dropped after each of that user's requests), in-flight counts,
decrypted keys (keyed by id and sealed value), cooldowns, a 50k-entry affinity LRU (database
written only when a pin changes, `updated_at` touched at most every 10 minutes), and batched
`last_used_at` stamps (every 60 s and on shutdown), per-user request buckets, and each user's
`/tc/1/usage` answer (15 s, dropped when that user records usage).

**Privacy:** request and response bodies, prompts and decrypted keys are never logged or stored.
Logs carry user id, token id, model, provider, key id, status, durations and token counts. No
upstream response header reaches the client.

## Layout

- `src/gateway.ts`: the WHATWG handler `(Request, ctx) => Promise<Response>` with injected
  runtime, clock, fetch, config and logger. Tests call it directly.
- `src/node.ts`: the `node:http` adapter (streams both ways, aborts on disconnect).
- `src/translate/`: pure Anthropic ⇄ Chat Completions translators and the Anthropic usage reader.
- `src/routing.ts`, `src/caches.ts`, `src/relay.ts`, `src/upstream.ts`, `src/auth.ts`.

## Build, run, test

```sh
pnpm --filter @traces-host/gateway build   # tsdown → dist/index.js (workspace packages bundled)
pnpm --filter @traces-host/gateway start   # node dist/index.js
pnpm --filter @traces-host/gateway test    # vitest, in memory (PGlite + fake upstream fetch)
```

`pino` stays external and is a gateway dependency, as in the worker.

## Environment

See [`.env.example`](.env.example). `DATABASE_URL`, `AGENT_TOKEN_SECRET` (≥ 32 bytes, same as
web) and `SECRETS_ENCRYPTION_KEY` (same as web and the worker) are required; `MIN_AGENT_VERSION`
(default `0.0.0`), `GATEWAY_USER_REQUESTS_PER_MINUTE` (default unlimited), `PORT` (default
`8080`) and `LOG_LEVEL` are optional. No bucket variables.

## Railway

Declared in [`.railway/railway.ts`](../../.railway/railway.ts); setup in
[docs/DEPLOY.md](../../docs/DEPLOY.md#inference-gateway). Healthcheck `/healthz`. SIGTERM stops
accepting, gives in-flight streams 60 s (`drainingSeconds` is 75), records their usage and
flushes key stamps.
