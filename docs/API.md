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
| `forbidden` | 403 | Not allowed (banned, not the owner, quarantined, blocked, legal hold). Publishing without accepting the current Terms returns `details.reason: "terms_required"`. |
| `not_found` | 404 | Doesn't exist, or you can't see it (private things never reveal they exist). |
| `conflict` | 409 | Wrong state (e.g. editing while processing), or a concurrent change. |
| `payload_too_large` | 413 | Upload larger than `maxUploadBytes`. |
| `upgrade_required` | 426 | Your CLI, Traces Code or redactor is older than the server accepts. |
| `rate_limited` | 429 | Too many requests; see `Retry-After`. |
| `internal` | 500 | Our fault. |
| `service_unavailable` | 503 | A feature this server hasn't configured. |

### Client versions

Clients may send `X-Traces-Client: cli/<version> redact/<version>` (the CLI) or `traces-code/<version> redact/<version>` (the Traces Code agent). Below `minCliVersion` or `minRedactorVersion` (see `GET /cli/config`), or below the server's minimum Traces Code version, every endpoint except `/cli/config` answers `426 upgrade_required`; `details` names the minimum versions. Requests without the header are not version-checked.

## Rate limits

Token buckets per user and per IP address. Defaults per user: 60 uploads/hour (Traces Code uploads have their own bucket of 240/hour), 200 votes/day, 20 reports/day, 10 exports/hour, 30 new collections/hour, 200 collection likes/day. Per IP the limits are roughly three times higher; CLI device logins are limited to 10 starts per hour per IP. Exceeding a limit returns `429` with `Retry-After` in seconds.

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/me` | required | The signed-in user (`Me`: profile, role, `canVote`, `tosAcceptedAt`, `tosVersion`, the current `termsVersion` and `termsAccepted`). |
| POST | `/me/terms` | required | Body `{ "version": "<termsVersion>" }`. Accepts the Terms of Service and Disclaimer (and confirms the Privacy notice was read) at the current version, returns `Me`. `409` with `details.reason: "terms_outdated"` if `version` is not current. |
| GET | `/cli/config` | — | CLI bootstrap: Clerk Frontend API, OAuth client id, whether the device grant is enabled, minimum versions, `maxUploadBytes`. |
| POST | `/cli/device/start` | — | Fallback device login: returns `deviceCode`, `userCode`, `verificationUri`, `verificationUriComplete`, `interval`, `expiresIn`. |
| POST | `/cli/device/poll` | — | Body `{ deviceCode }` → `{ status: "pending" \| "slow_down" \| "denied" \| "expired" }` or `{ status: "approved", apiKey }` (returned once). |
| POST | `/uploads` | required | Start an upload (`CreateUploadRequest`): returns a presigned `putUrl` and headers for the gzipped canonical JSON. Re-uploading the same session (`sourceKeyHash`) updates the same trace. Optional `collectionId` (a collection you own or contribute to; otherwise `404`, `409` if full) adds the trace to it once processed; the response echoes `collectionId`, so clients can tell when an older server ignored it. |
| POST | `/uploads/:id/complete` | required | Mark the PUT complete; the server validates and indexes it (it does not redact: the body must already be redacted by the CLI and carry a `redaction` summary, or processing fails). Returns `{ traceId, status }`. |
| GET | `/traces` | optional | Search (see below). Returns `{ items: TraceCard[], nextCursor, total }`. |
| GET | `/traces/:id` | optional | `TraceDetail`. Drafts are visible only to their owner. `pendingRevision` is the number of a re-upload waiting for review (see [Re-uploads](#re-uploads)); it is `null` for everyone but the owner. `costUsd` is the cost the agent reported; `estimatedCostUsd` is the traces.host list-price estimate, which is partial when `costUnpricedModels` is non-empty. |
| PATCH | `/traces/:id` | owner | `{ title?, description?, tags?, redactStrings? }`. `redactStrings` replaces every exact occurrence with `[REDACTED_MANUAL_n]` and saves a new revision (of the pending revision too, if there is one). Changing `title` pins it, so later uploads keep your title. |
| DELETE | `/traces/:id` | owner | Delete the trace, all revisions and cached exports containing it. `204`. For a trace a moderator removed, this purges its content and keeps the removal record; `403` (`legal_hold`) while it is on legal hold. |
| GET | `/traces/:id/content` | optional | The full canonical trace (decompressed JSON). Supports `ETag` / `If-None-Match`. `?revision=pending` (owner only) returns the pending revision instead; `404` if there is none. |
| POST | `/traces/:id/pending/publish` | owner | Make the pending revision the live one (the trace keeps its status) → `TraceDetail`. `409` if nothing is pending or an upload is still processing. |
| DELETE | `/traces/:id/pending` | owner | Discard the pending revision → `TraceDetail`. Succeeds when nothing is pending. `409` while an upload is processing. |
| GET | `/traces/:id/download` | optional | `?format=canonical\|openai-chat&includeReasoning=true\|false&replacements=surrogates\|placeholders`. `replacements` defaults to `surrogates` (placeholders replaced by synthetic values, see [Redaction](REDACTION.md#synthetic-replacements)); `placeholders` returns the trace as reviewed. Redirects (`302`) to a short-lived download URL; with `Accept: application/json` returns `{ url, filename, expiresAt }`. |
| POST | `/traces/:id/publish` | owner | Body `{ "acceptCc0": true }` (required). Publishes a draft under CC0-1.0. Requires the current Terms (`403 terms_required` otherwise; see `POST /me/terms`). |
| POST | `/traces/:id/unpublish` | owner | Back to a private draft. |
| PUT | `/traces/:id/vote` | required | Body `{ "value": 1 \| -1 }` → `{ upvotes, downvotes, quality, myVote }`. Not on your own traces; new accounts must meet the eligibility rules. |
| DELETE | `/traces/:id/vote` | required | Remove your vote. |
| POST | `/traces/:id/report` | required | Body `{ reason, details? }` with reason `pii_leak`, `secret_leak`, `low_quality`, `spam`, `malicious` or `other`. Returns `201 { id, status, quarantined }`. Leak reports from the owner or trusted users quarantine the trace immediately. |
| GET | `/me/traces` | required | Your own traces, drafts included (for pickers). `?status=draft,published&cursor&limit` (max 100) → `{ items: TraceCard[], nextCursor }`. |
| GET | `/collections` | optional | `?owner=<username>` lists that user's public collections; without it, collections you own or contribute to (auth required; each item carries your `role`). |
| POST | `/collections` | required | Body `{ title, name?, description?, visibility, readme?, tags? }` → `201 CollectionSummary`. Without `name` one is derived from the title (`-2`, `-3`… if taken); an explicit `name` that's taken is a `409`. 30 per hour. |
| GET | `/collections/search` | — | Public collections for Explore: `?q&tag&owner&sort=trending\|likes\|traces\|updated&cursor&limit` (max 60) → `{ items: CollectionSummary[], nextCursor }`. Empty and hidden collections are left out. |
| GET | `/collections/resolve` | optional | `?owner=&name=` or `?ref=` (`owner/name`, a `/c/…` URL or an id) → `CollectionSummary`. Follows renames. `400` for an unparsable ref, `404` if missing or not visible to you. |
| GET | `/collections/:id` | optional | `CollectionDetail`: items (with `addedBy`), `readme`, `contributors`, `stats`, `likedByMe`, `role`. Private collections: owner and contributors only. |
| PATCH | `/collections/:id` | owner | Update `title`, `name` (rename: the old `owner/name` keeps redirecting), `description`, `visibility`, `readme` (max 50,000 characters), `tags` (max 10). |
| DELETE | `/collections/:id` | owner | Delete the collection. `204`. |
| POST | `/collections/:id/items` | owner, contributor | Body `{ traceId, note? }`. Adding an existing item updates its note. `201`. Contributors can add published traces and their own drafts. |
| POST | `/collections/:id/items/bulk` | owner, contributor | Body `{ traceIds: [...] }` (max 500) → `{ added, skipped: [{ traceId, reason: already_added\|not_found\|full }], collection }`. |
| PUT | `/collections/:id/items` | owner | Body `{ traceIds: [...] }`: listed ids first in that order, the rest keep their order. `204`. |
| DELETE | `/collections/:id/items/:traceId` | owner, contributor | Remove an item (contributors: only items they added). `204`. (`DELETE /collections/:id/items` with body `{ traceId }` also works.) |
| PUT / DELETE | `/collections/:id/like` | required | Like or unlike → `{ likeCount, likedByMe }`. Not on your own collections. 200 per day. |
| GET | `/collections/:id/members` | optional | Contributors → `{ items: [{ user, role, addedAt }] }`. |
| POST | `/collections/:id/members` | owner | Body `{ username }` → `201 CollectionMember`. Takes effect immediately. |
| DELETE | `/collections/:id/members/:userId` | owner, or the member themselves | Remove a contributor (or leave). `204`. |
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

The trace lands as a private draft, or published when `publish: true` was requested. `POST /uploads` with `publish: true` returns `403 terms_required` unless the current Terms are accepted. Review drafts at `/drafts/:id`.

### Re-uploads

Uploading the same session again (same `sourceKeyHash`) updates the same trace:

- **Draft:** the new version replaces the old one, as before.
- **Published, with `publish: true`:** the new version goes live immediately.
- **Published, without `publish: true`:** the new version is stored as a pending revision and the published one stays unchanged. `GET /traces/:id` shows its number in `pendingRevision`. Review it at `/drafts/:id/pending` or with `GET /traces/:id/content?revision=pending`, then publish or discard it. A later pending upload replaces an earlier one.
- **Titles:** until you edit the title, each upload refreshes it from the session. Once you've edited it, uploads keep your title.
- **Manual redactions:** strings you redact with `redactStrings` are stored encrypted on the server and redacted again from every later upload of the trace, including pending ones. If the server has no encryption key configured, they apply only to the revisions that exist now.
