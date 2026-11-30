# REST API

Base URL: `https://traces.host/api/v1`. Requests and responses are JSON. Request and response shapes are defined with zod in `packages/api-contract`, which the website, the CLI and these docs share.

## Authentication

Send a bearer token in the `Authorization` header:

```sh
curl -H "Authorization: Bearer $TRACES_TOKEN" https://traces.host/api/v1/me
```

The API accepts three kinds of credentials, all issued by Clerk:

| Credential | Where it comes from |
|---|---|
| Session token | The website's own session cookie (browser requests from traces.host only; cross-site requests are rejected). |
| OAuth access token | `traces login` through Clerk's OAuth device flow. |
| API key | Created at [Settings → CLI & API tokens](/settings/tokens), or minted by the traces.host device page during `traces login`. Use it for CI and scripts. |

Public endpoints (search, published traces, public collections) work without a token. Banned accounts get `403`.

## Errors

Every error has the same shape and an HTTP status that matches the code:

```json
{ "error": { "code": "not_found", "message": "Trace not found", "details": {} } }
```

| Code | Status | Meaning |
|---|---|---|
| `bad_request` | 400 | Invalid JSON, query or body (`details` lists the zod issues). |
| `unauthorized` | 401 | Missing or invalid credentials. |
| `forbidden` | 403 | Not allowed (banned, not the owner, quarantined, blocked). |
| `not_found` | 404 | Doesn't exist, or you can't see it (private things never reveal they exist). |
| `conflict` | 409 | Wrong state (e.g. editing while processing), or a concurrent change. |
| `payload_too_large` | 413 | Upload larger than `maxUploadBytes`. |
| `upgrade_required` | 426 | Your CLI or redactor is older than the server accepts. |
| `rate_limited` | 429 | Too many requests; see `Retry-After`. |
| `internal` | 500 | Our fault. |

### Client versions

Clients may send `X-Traces-Client: cli/<version> redact/<version>`. Below `minCliVersion` or `minRedactorVersion` (see `GET /cli/config`) every endpoint except `/cli/config` answers `426 upgrade_required`. Requests without the header are not version-checked.

## Rate limits

Token buckets per user and per IP address. Defaults per user: 60 uploads/hour, 200 votes/day, 20 reports/day, 10 exports/hour. Per IP the limits are roughly three times higher; CLI device logins are limited to 10 starts per hour per IP. Exceeding a limit returns `429` with `Retry-After` in seconds.

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/me` | required | The signed-in user (`Me`: profile, role, `canVote`, `tosAcceptedAt`). |
| GET | `/cli/config` | — | CLI bootstrap: Clerk Frontend API, OAuth client id, whether the device grant is enabled, minimum versions, `maxUploadBytes`. |
| POST | `/cli/device/start` | — | Fallback device login: returns `deviceCode`, `userCode`, `verificationUri`, `verificationUriComplete`, `interval`, `expiresIn`. |
| POST | `/cli/device/poll` | — | Body `{ deviceCode }` → `{ status: "pending" \| "slow_down" \| "denied" \| "expired" }` or `{ status: "approved", apiKey }` (returned once). |
| POST | `/uploads` | required | Start an upload (`CreateUploadRequest`): returns a presigned `putUrl` and headers for the gzipped canonical JSON. Re-uploading the same session (`sourceKeyHash`) updates the same trace. |
| POST | `/uploads/:id/complete` | required | Mark the PUT complete; the server validates and indexes it (it does not redact: the body must already be redacted by the CLI and carry a `redaction` summary, or processing fails). Returns `{ traceId, status }`. |
| GET | `/traces` | optional | Search (see below). Returns `{ items: TraceCard[], nextCursor, total }`. |
| GET | `/traces/:id` | optional | `TraceDetail`. Drafts are visible only to their owner. `costUsd` is the cost the agent reported; `estimatedCostUsd` is the traces.host list-price estimate, which is partial when `costUnpricedModels` is non-empty. `contentEstimate` is the content-based quality estimate (see [Quality estimates](QUALITY.md)), or `null` before scoring. |
| PATCH | `/traces/:id` | owner | `{ title?, description?, tags?, redactStrings? }`. `redactStrings` replaces every exact occurrence with `[REDACTED_MANUAL_n]` and saves a new revision. |
| DELETE | `/traces/:id` | owner | Delete the trace, all revisions and cached exports containing it. `204`. |
| GET | `/traces/:id/content` | optional | The full canonical trace (decompressed JSON). Supports `ETag` / `If-None-Match`. |
| GET | `/traces/:id/download` | optional | `?format=canonical\|openai-chat&includeReasoning=true\|false&replacements=surrogates\|placeholders`. `replacements` defaults to `surrogates` (placeholders replaced by synthetic values, see [Redaction](REDACTION.md#synthetic-replacements)); `placeholders` returns the trace as reviewed. Redirects (`302`) to a short-lived download URL; with `Accept: application/json` returns `{ url, filename, expiresAt }`. |
| POST | `/traces/:id/publish` | owner | Body `{ "acceptCc0": true }` (required). Publishes a draft under CC0-1.0. |
| POST | `/traces/:id/unpublish` | owner | Back to a private draft. |
| PUT | `/traces/:id/vote` | required | Body `{ "value": 1 \| -1 }` → `{ upvotes, downvotes, quality, myVote }`. Not on your own traces; new accounts must meet the eligibility rules. |
| DELETE | `/traces/:id/vote` | required | Remove your vote. |
| POST | `/traces/:id/report` | required | Body `{ reason, details? }` with reason `pii_leak`, `secret_leak`, `low_quality`, `spam`, `malicious` or `other`. Returns `201 { id, status, quarantined }`. Leak reports from the owner or trusted users quarantine the trace immediately. |
| GET | `/collections` | optional | `?owner=<username>` lists that user's public collections; without it, your own (auth required). |
| POST | `/collections` | required | Body `{ title, description?, visibility }` → `201 CollectionSummary`. |
| GET | `/collections/:id` | optional | `CollectionDetail` with items (private collections: owner only). |
| PATCH | `/collections/:id` | owner | Update title, description or visibility. |
| DELETE | `/collections/:id` | owner | Delete the collection. `204`. |
| POST | `/collections/:id/items` | owner | Body `{ traceId, note? }`. Adding an existing item updates its note. `201`. |
| PUT | `/collections/:id/items` | owner | Body `{ traceIds: [...] }`: listed ids first in that order, the rest keep their order. `204`. |
| DELETE | `/collections/:id/items/:traceId` | owner | Remove an item. `204`. (`DELETE /collections/:id/items` with body `{ traceId }` also works.) |
| POST | `/exports` | required | Body `{ collectionId?, filter?, format, includeReasoning, replacements }` (`replacements`: `surrogates` (default) or `placeholders`). Returns `ExportJob` (which echoes `replacements`): `200` if a cached export is ready, else `202`. |
| GET | `/exports` | required | Your recent exports. |
| GET | `/exports/:id` | optional | Poll an export; `downloadUrl` is set when `status` is `ready`. Exports of private collections are visible only to their creator. |

The JSON Schema of the trace format is served at [`/schema/v1.json`](/schema/v1.json) (CORS enabled).

### Search parameters (`GET /traces`)

| Parameter | Example | Meaning |
|---|---|---|
| `q` | `q=flaky test` | Full-text query over titles, prompts and assistant text. |
| `agent` | `agent=claude-code,codex` | Comma-separated (or repeated) agent ids. |
| `model`, `language`, `tag` | `language=rust,go` | Comma-separated lists. |
| `toolKind` | `toolKind=shell,edit` | Traces that used these tool kinds. |
| `author` | `author=octocat` | Username. |
| `minTokens`, `maxTokens`, `minToolCalls` | `minTokens=10000` | Size filters. |
| `minRep`, `minQuality`, `preset` | `preset=trusted` | Quality filters. `preset` is `all`, `no_negatives` (quality ≥ 0.45, rep ≥ 0) or `trusted` (quality ≥ 0.6, rep ≥ 50). |
| `reasoning` | `reasoning=raw` | `any`, `raw`, `summary` or `none`. |
| `since` | `since=2026-11-01` | Published on or after this day. |
| `includeHidden` | `includeHidden=true` | Include heavily downvoted traces that are hidden by default. |
| `sort` | `sort=top` | `relevance`, `hot` (default), `top`, `new`. |
| `cursor`, `limit` | `limit=50` | Pagination: pass `nextCursor` back as `cursor`; `limit` 1–100 (default 25). |

## Upload flow

1. `GET /cli/config` (versions and limits).
2. `POST /uploads` with `agent`, `sourceKeyHash` (sha256 of `<agent>:<sessionId>`), and the `sha256` and `sizeBytes` of the gzipped canonical JSON.
3. `PUT` the gzipped bytes to `putUrl` with `putHeaders` (straight to object storage).
4. `POST /uploads/:id/complete`, then poll `GET /traces/:id` until `status` leaves `processing`.

The trace lands as a private draft (or published, when `publish: true` was requested and the server found nothing new and high-severity). Review it at `/drafts/:id`.
