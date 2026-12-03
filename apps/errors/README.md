# Error tracker (`@traces-host/errors`)

An in-house error tracker for traces.host ([BETA_READINESS_PLAN.md](../../docs/plans/BETA_READINESS_PLAN.md)
I3): web, the worker and the gateway report unexpected errors to it; it groups them into issues,
alerts a webhook when an issue is new or comes back, and shows them to admins. It runs as its own
Railway service with its own Postgres and domain. Deploying it: [docs/DEPLOY.md](../../docs/DEPLOY.md#error-tracker).

Same shape as `apps/gateway`: plain `node:http`, TypeScript bundled by tsdown, pino, Drizzle,
vitest with PGlite. Pages are server-rendered HTML with no scripts and a strict CSP.

```sh
pnpm --filter @traces-host/errors test
pnpm --filter @traces-host/errors build          # dist/index.js
pnpm --filter @traces-host/errors db:generate    # after editing src/db/schema.ts
DATABASE_URL=… node apps/errors/scripts/migrate.ts
```

## How errors get here

`packages/core-server/src/errors/` holds the reporter every service uses
(`errorReporterFromEnv`). It builds events from errors (message, stack frames, the `cause`
chain), scrubs them with the same rules as the logs (`safeError`: no SQL parameters, no
value-bearing fields, no query strings), batches them (20 per post, or every 2 s), posts with a
5 s timeout, and drops what fails. It never throws and never retries. Without
`ERRORS_INGEST_URL` or a key it does nothing.

- **Worker and gateway:** `createLogger({ onError })` reports every `error` and `fatal` log
  line, plus startup failures. The worker logs retried job failures at `warn` and only the final
  attempt at `error`, so each failed job is reported once; a failing bucket canary
  (`ops.canary`, every 10 minutes) logs `fatal`. Uncaught exceptions and unhandled rejections
  are logged at `fatal` (scrubbed), reported, flushed for up to 5 s, and end the process with
  exit 1 as Node's default would (`installProcessErrorHandlers`). The worker's watchdog flushes
  before it exits too.
- **Web:** `reportError(err, ctx)` in `apps/web/src/server/error-sink.ts` logs with pino and
  reports (through the same logger hook). `route()` reports unexpected 500s with the method,
  path and request id; `src/instrumentation.ts` reports page, RSC, action and proxy errors.
  Next.js also prints those with its own `console.error`, so `register()` wraps
  `console.error` and `console.warn` to log errors in their scrubbed (`safeError`) form.
- **Browsers:** `ErrorForwarder` (root layout) and the error boundaries post uncaught errors to
  `POST /api/errors/client` on traces.host, which forwards them with a separate key as service
  `web-client`. No key reaches the page and the site's CSP doesn't change.

## Ingest

`POST /api/ingest` with `Authorization: Bearer <key>`. `ERRORS_INGEST_KEYS` maps keys to services
(`web:<key>,web-client:<key>,worker:<key>,gateway:<key>`); the key decides the service, never the
body. The body is `{ "events": [...] }` (format: `IngestBatchSchema` in
`packages/core-server/src/errors/wire.ts`), at most 100 events and `ERRORS_INGEST_MAX_BYTES`.
Unknown fields are dropped and every message, stack and tag is scrubbed again.

A per-key token bucket (`ERRORS_INGEST_BURST`, `ERRORS_INGEST_RATE_PER_MIN`) protects the
database: excess events are counted (shown on the issue list) and dropped, not queued. Those two
values and the size cap are technical guards, not business values; the defaults are 300 events,
60 per minute and 256 KB.

## Grouping

Fingerprint = sha256 of the service, the exception type and the top 5 in-app frames (function
and file; no line numbers, build hashes or chunk ids), falling back to the message with numbers,
hex, UUIDs and ids replaced. A new fingerprint creates an issue and alerts. An event on a
resolved issue reopens it and alerts once (a regression). Ignored issues keep counting and never
alert.

Next.js server code is minified in production builds, so function names in web's frames can
change between releases; such an error may then open a new issue after a deploy.

## Alert limits

Every new fingerprint alerts, and anyone can send distinct messages through
`POST /api/errors/client` (service `web-client`). Enough of them would get the tracker
rate-limited by the webhook, and real alerts would be lost. Two owner values limit alerts per
service; issues are still created and counted either way:

- `ERRORS_ALERT_MUTED_SERVICES` (`web-client,…`): these services never alert.
- `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`: a service's first alert opens a one-hour window that
  sends at most this many (new issues and regressions alike). Past the cap, alerts are skipped
  and logged (`warn` for the first, `info` after). When the window ends, one alert says how many
  were skipped and links to the service's issue list. The summary goes out on the next ingest or
  within a minute, whichever is first.

Both unset: every alert goes out. The windows are kept in memory, so a restart starts fresh.

## Webhook text

Titles, culprits and releases come from reporters (some from any browser), so each is sent as
one inline-code span, with backticks and line breaks replaced: Discord and Slack render no
Markdown in it, so a title like `[click](https://…)` can't become a masked link. Mentions are
broken with a zero-width space, `<`, `>` and `&` are escaped for Slack, and the post sets
`allowed_mentions: { parse: [] }`.

## Sign-in

traces.host is the OAuth 2.0 server (authorization code + PKCE S256, one confidential client):

1. `/login` stores `state` and the PKCE verifier in a signed 10-minute cookie and redirects to
   `TRACES_URL/oauth/authorize`.
2. traces.host checks the client id, the exact redirect URI and the admin role
   (`effectiveRole`: `users.role = 'admin'` or `ADMIN_GITHUB_IDS`), and redirects back with a
   60-second HMAC-signed code.
3. `/oauth/callback` checks `state` and exchanges the code server-to-server at
   `TRACES_URL/oauth/token` (client secret, verifier, redirect URI). traces.host re-reads the user,
   re-checks the role, refuses a code it has seen, and returns the user's id, username and avatar.
4. The tracker sets a signed `__Host-errors_session` cookie (`HttpOnly`, `Secure`,
   `SameSite=Lax`) for `ERRORS_SESSION_TTL_HOURS`. When it expires the admin signs in again,
   which re-checks the role.

Status changes are same-origin POST forms with a CSRF token derived from the session.

## Configuration

See [.env.example](.env.example). Only `DATABASE_URL` is needed to start, accept reports and pass
`/healthz`; until the sign-in variables are set, the UI answers 503 and names what is missing.

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` | required | The tracker's own Postgres |
| `ERRORS_INGEST_KEYS` | none (all ingest refused) | `service:key,…`, keys 32+ bytes |
| `ERRORS_ALERT_WEBHOOK_URL` | unset → no alerts | Discord/Slack-style incoming webhook |
| `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR` | unset → no cap | Owner value; [Alert limits](#alert-limits) |
| `ERRORS_ALERT_MUTED_SERVICES` | unset → none | Owner value; comma-separated service names |
| `ERRORS_EVENT_RETENTION_DAYS` | unset → keep everything | Owner value; hourly sweep |
| `ERRORS_SESSION_TTL_HOURS` | unset → sign-in off | Owner value |
| `ERRORS_SESSION_SECRET` | required for sign-in | 32+ bytes |
| `ERRORS_OAUTH_CLIENT_ID` / `_SECRET` | required for sign-in | Same values as web's |
| `ERRORS_PUBLIC_URL`, `TRACES_URL` | required for sign-in | Public origins |
| `ERRORS_INGEST_MAX_BYTES`, `_BURST`, `_RATE_PER_MIN` | 262144, 300, 60 | Technical guards |
