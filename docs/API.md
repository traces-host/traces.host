# REST API

The REST API is what the website and the `traces` CLI use, and you can use it too: to search and download traces, manage your own traces and collections, and build dataset exports.

- **Base URL:** `https://traces.host/api/v1`
- **Format:** JSON requests and responses. Request and response shapes are defined with zod in `packages/api-contract`, shared by the website, the CLI and these docs.
- **Trace format:** trace content follows [traces.host/v1](FORMAT.md). The JSON Schema is at [`/schema/v1.json`](/schema/v1.json), with CORS enabled.

## Quick start

Public data needs no account. Search published traces:

```sh
curl 'https://traces.host/api/v1/traces?q=flaky+test&agent=claude-code&limit=5'
```

Download one as gzipped JSON:

```sh
curl -L -o trace.json.gz 'https://traces.host/api/v1/traces/t_8f2kq0x1Lm4Q/download'
```

For anything tied to your account, create an API key at [Settings → CLI & API tokens](/settings/tokens) and send it as a bearer token:

```sh
export TRACES_TOKEN=<your-api-key>
curl -H "Authorization: Bearer $TRACES_TOKEN" https://traces.host/api/v1/me
```

## Authentication

Send credentials in the `Authorization` header as `Bearer <token>`. The API accepts three kinds, all issued through traces.host's sign-in provider, Clerk:

| Credential | Where it comes from |
| --- | --- |
| API key | Created at [Settings → CLI & API tokens](/settings/tokens), with an expiry of 30, 90 or 365 days, or none. `traces login` also creates one when the server uses the traces.host device page; it expires after 90 days unless the server sets another lifetime. Use these for scripts and CI. |
| OAuth access token | `traces login`, when the server uses Clerk's OAuth device flow. |
| Session token | The website's own sign-in cookie. |

Requests authenticated with the website's cookie are only accepted from traces.host itself: a `POST`, `PUT`, `PATCH` or `DELETE` from another site is rejected with `403`. Bearer tokens aren't affected.

API keys and OAuth tokens always act as an ordinary user, even for an admin's account: moderation and access to removed, quarantined or other people's private content need a signed-in browser session on traces.host.

Endpoints marked **public** work without credentials. Endpoints marked **optional** work without them but show more when you're signed in (your own drafts, private collections you can see, your votes).

Banned accounts get `403` (`details.reason: "banned"`) from endpoints that require sign-in, and are treated as signed out everywhere else.

## Errors

Every error has the same shape, with an HTTP status that matches its code:

```json
{ "error": { "code": "not_found", "message": "Trace not found" } }
```

Some errors add a `details` object with more information.

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | Invalid JSON, query or body. `details.issues` lists what's wrong (up to 20 `{ path, message }` items). |
| `unauthorized` | 401 | Missing or invalid credentials. |
| `forbidden` | 403 | Not allowed. `details.reason` says why, when there's a specific reason (see below). |
| `not_found` | 404 | Doesn't exist, or you can't see it. Private things never reveal that they exist. |
| `conflict` | 409 | The resource is in the wrong state (for example, still processing), or changed at the same time. |
| `payload_too_large` | 413 | An upload or export is over the size limit, or a JSON request body is too large (64 KB for most endpoints; more where the body allows it, such as trace edits and collection readmes). `details.maxBytes` gives the limit for bodies. |
| `upgrade_required` | 426 | Your CLI, Traces Code or redactor is older than the server accepts. See [Client versions](#client-versions). |
| `rate_limited` | 429 | Too many requests. See [Rate limits](#rate-limits). |
| `internal` | 500 | Something went wrong on our side. |
| `service_unavailable` | 503 | A feature this server hasn't configured. |

The `details.reason` values you can get:

| Reason | Status | When |
| --- | --- | --- |
| `terms_required` | 403 | Publishing without accepting the current Terms. `details.termsVersion` is the version to accept with [`POST /me/terms`](#account). |
| `terms_outdated` | 409 | `POST /me/terms` with a version that is no longer current. |
| `banned` | 403 | The account is banned. |
| `quarantined` | 403 | Publishing a trace that is quarantined. |
| `blocked` | 403 | Publishing a trace that was blocked by an earlier server check. |
| `legal_hold` | 403 | Deleting a removed trace that is on legal hold. |
| `self_vote` | 403 | Voting on your own trace. |
| `github_unknown`, `github_too_new`, `account_too_new` | 403 | Not yet eligible to vote. See [Voting](COLLECTIONS.md#voting-and-quality). |
| `voided` | 403 | A moderator voided your vote on this trace. |

## Conventions

- **Pagination.** List endpoints that paginate return `nextCursor`. Pass it back as `cursor` to get the next page. It's `null` on the last page. Cursors are opaque and only valid with the same query.
- **Lists in query strings.** Parameters that take several values accept a comma-separated list (`agent=claude-code,codex`) or a repeated parameter (`agent=claude-code&agent=codex`).
- **Caching.** Responses are `private, no-store` unless noted. [`GET /traces/:id/content`](#traces) supports `ETag` and `If-None-Match`.
- **CORS.** The API doesn't send CORS headers, so browsers can't call it from other sites. `/schema/*` and `/docs/llms.txt` allow any origin.
- **Request size.** JSON bodies are limited to 1 MB. Trace uploads go straight to storage, not through the API (see [Uploading a trace](#uploading-a-trace)).

## Endpoints

### Account

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/me` | required | The signed-in user. |
| POST | `/me/terms` | required | Accept the current Terms of Service and Disclaimer. |
| GET | `/me/traces` | required | Your own traces, drafts included. |
| GET | `/me/invitations` | required | Your pending invitations to contribute to collections. |
| POST | `/me/invitations/:collectionId` | required | Accept an invitation. |
| DELETE | `/me/invitations/:collectionId` | required | Decline an invitation. |

**`GET /me`** returns `id`, `username`, `displayName`, `avatarUrl`, `reputation`, `role` (your account's role, shown even when the credential can't use admin powers), `canVote`, and the Terms status: `tosAcceptedAt`, `tosVersion` (the version you accepted), `termsVersion` (the current one) and `termsAccepted`.

**`POST /me/terms`** takes `{ "version": "<termsVersion>" }`, using `termsVersion` from `GET /me`. It records that you accept the Terms of Service and Disclaimer and have read the Privacy notice, and returns the updated user. If the Terms changed in the meantime, you get `409 terms_outdated`.

**`GET /me/traces`** takes `status` (a list of statuses, for example `draft,published`; by default everything except removed traces), `cursor`, and `limit` (1 to 100, default 50). It returns `{ items: TraceCard[], nextCursor }`, newest first.

**`GET /me/invitations`** returns `{ items }`, newest first, each with the `collection` (a `CollectionSummary`, private ones included), `invitedBy` (a user, or `null` if that account was deleted) and `invitedAt`. **`POST /me/invitations/:collectionId`** accepts one: you become a contributor, and it returns the `CollectionSummary` with your `role`. Accepting again changes nothing; without a pending invitation it returns `404`. **`DELETE /me/invitations/:collectionId`** declines one and returns `204`, also when there was none; it never removes you from a collection you already contribute to.

### Traces

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/traces` | optional | Search published traces. |
| GET | `/traces/:id` | optional | One trace's details. |
| GET | `/traces/:id/content` | optional | The full trace in [canonical format](FORMAT.md). |
| GET | `/traces/:id/download` | optional | A download link, in a chosen format. |
| PATCH | `/traces/:id` | owner | Edit the title, description and tags, or redact text. |
| POST | `/traces/:id/publish` | owner | Publish a draft. |
| POST | `/traces/:id/unpublish` | owner | Turn a published trace back into a draft. |
| DELETE | `/traces/:id` | owner | Delete a trace for good. |
| POST | `/traces/:id/pending/publish` | owner | Publish a pending update. |
| DELETE | `/traces/:id/pending` | owner | Discard a pending update. |
| PUT | `/traces/:id/vote` | required | Vote on a trace. |
| DELETE | `/traces/:id/vote` | required | Remove your vote. |
| GET | `/traces/:id/report` | none | A form token for reporting without an account. |
| POST | `/traces/:id/report` | optional | Report a trace. |

#### Searching

`GET /traces` returns `{ items: TraceCard[], nextCursor, total }`. Only published traces are searched. `total` is currently always `null`.

| Parameter | Example | Meaning |
| --- | --- | --- |
| `q` | `q=flaky test` | Full-text search over titles, tags, descriptions, prompts, assistant replies and reasoning. Tool output isn't searched. Up to 500 characters. |
| `agent` | `agent=claude-code,codex` | Agents: `claude-code`, `codex`, `pi`, `opencode`, `gemini-cli`, `traces-code`. |
| `model` | `model=claude-sonnet-4-5` | Exact model ids. |
| `language`, `tag` | `language=rust,go` | Programming languages and tags. |
| `toolKind` | `toolKind=shell,edit` | Traces that used these [tool kinds](FORMAT.md#tool-kinds). |
| `author` | `author=octocat` | Author's username. |
| `minTokens`, `maxTokens` | `minTokens=10000` | Total token count. |
| `minToolCalls` | `minToolCalls=5` | Number of tool calls. |
| `minQuality` | `minQuality=0.6` | Minimum quality, 0 to 1. |
| `minRep` | `minRep=50` | Minimum author reputation. |
| `preset` | `preset=trusted` | `all`, `no_negatives` (quality at least 0.45, reputation at least 0) or `trusted` (quality at least 0.6, reputation at least 50). Combined with `minQuality` and `minRep`, the stricter value wins. |
| `reasoning` | `reasoning=raw` | `any`, `raw`, `summary` or `none`. See [reasoning](FORMAT.md#content-parts). |
| `since` | `since=2026-11-01` | Published on or after this day. |
| `includeHidden` | `includeHidden=true` | Include heavily downvoted traces, which are hidden by default. |
| `sort` | `sort=top` | `hot` (default), `top`, `new` or `relevance` (only with `q`; otherwise `hot`). |
| `cursor`, `limit` | `limit=50` | Pagination. `limit` is 1 to 100, default 25. |

Each result has a `snippet` showing where it matched, when you searched with `q`.

#### Reading

**`GET /traces/:id`** returns a `TraceDetail`. Anyone can read published traces. Drafts, and traces that are processing, failed or quarantined, are visible only to their owner. Notable fields:

- `costUsd` is the cost the agent reported. `estimatedCostUsd` is the traces.host [estimate](FORMAT.md#cost-estimates), which only covers some messages when `costUnpricedModels` isn't empty.
- `redactionCounts` and `riskFlags` summarize the redaction.
- `pendingRevision` is the number of an update waiting for review. It's `null` for everyone but the owner.
- `lastError` explains why the last upload failed, if it did.

**`GET /traces/:id/content`** returns the full trace as JSON, with an `ETag`. Send it back in `If-None-Match` to get `304` when nothing changed. Add `?revision=pending` (owner only) to get the update waiting for review instead; `404` if there is none. Returns `409` while the trace is still processing. If the request has `Accept-Encoding: gzip`, the JSON comes gzipped with `Content-Encoding: gzip` (browsers and most HTTP clients decode it for you; with curl, pass `--compressed`).

**`GET /traces/:id/download`** redirects (`302`) to a download link that's valid for 15 minutes. With `Accept: application/json`, it returns `{ url, filename, expiresAt }` instead. Options:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `format` | `canonical` | `canonical` or `openai-chat`. See [Other download formats](FORMAT.md#other-download-formats). |
| `includeReasoning` | `true` | Only affects `openai-chat`. Canonical downloads always include reasoning. |
| `replacements` | `surrogates` | `surrogates` replaces placeholders with synthetic values; `placeholders` returns the trace as reviewed. See [Synthetic replacements](REDACTION.md#synthetic-replacements). |

Files are gzipped JSON: `<id>.json.gz` or `<id>.openai-chat.json.gz`.

Every option except `format=canonical&replacements=placeholders` is a conversion, made the first time someone asks for it and then reused. A very large trace that hasn't been converted yet returns `409` with `details.reason` `too_large`: download it with `format=canonical&replacements=placeholders`, or include it in an [export](#exports).

#### Changing your traces

**`PATCH /traces/:id`** takes any of:

| Field | Limits |
| --- | --- |
| `title` | 1 to 300 characters. Once you change it, later uploads keep your title. |
| `description` | Up to 5,000 characters, or `null`. |
| `tags` | Up to 10, each 1 to 50 characters of lowercase letters, digits and hyphens. |
| `redactStrings` | Up to 100 strings of up to 2,000 characters each. Every exact occurrence in the trace becomes `[REDACTED_MANUAL_n]`. |

It returns the updated `TraceDetail`. Changing the title or redacting saves a new revision, and redacting deletes the older revisions; see [Redacting what was missed](REVIEWING.md#redacting-what-was-missed). If there's a pending update, it's redacted too. Returns `409` while the trace is uploading, processing or failed.

**`POST /traces/:id/publish`** requires the body `{ "acceptCc0": true }`, dedicating the trace to the public domain. If the trace's risk flags include `ner_not_run` or `ner_failed` (name detection didn't run when it was redacted) or `ner_budget_exceeded` (it ran on only part of the trace), the body also needs `"acknowledgeNerNotRun": true`, confirming you checked it for names; without it the response is `400` with `details.reason` `"ner_not_run"` or, when name detection only partly ran, `"ner_budget_exceeded"`. Publishing at upload time (`POST /uploads` with `publish: true`) doesn't check these flags: the CLI refuses such a trace itself unless you opt out (`--no-ner`, `--allow-partial-ner`). It needs the current Terms accepted (`403 terms_required` otherwise) and returns `403 quarantined` for a quarantined trace. Only drafts can be published (`409` otherwise). Publishing an already published trace does nothing.

**`POST /traces/:id/unpublish`** turns a published trace back into a draft.

**`DELETE /traces/:id`** deletes the trace, all its revisions and cached exports that contain it, and returns `204`. For a trace a moderator removed, it deletes the content but keeps the record of the removal. Returns `403 legal_hold` while the trace is on legal hold.

#### Pending updates

When you re-upload a published trace without publishing, the new version waits as a pending update. See [Re-uploads](#re-uploads).

**`POST /traces/:id/pending/publish`** makes the pending update the live version and returns the `TraceDetail`. For a published trace it needs the current Terms, and, when the update was redacted without name detection or with partial name detection, the body `{ "acknowledgeNerNotRun": true }` (as for publishing a draft). Returns `409` if nothing is pending or another upload is still processing.

**`DELETE /traces/:id/pending`** discards the pending update and returns the `TraceDetail`. It succeeds when nothing is pending. Returns `409` while an upload is processing.

#### Voting and reporting

**`PUT /traces/:id/vote`** takes `{ "value": 1 }` or `{ "value": -1 }` and returns `{ upvotes, downvotes, quality, myVote }`. You can only vote on published traces, not your own, and you need to meet the [voting rules](COLLECTIONS.md#voting-and-quality). **`DELETE /traces/:id/vote`** removes your vote and returns the same shape.

**`POST /traces/:id/report`** takes `{ reason, details? }`. `reason` is one of `pii_leak`, `secret_leak`, `low_quality`, `spam`, `malicious` or `other`, and `details` is up to 2,000 characters. It returns `201 { id, status, quarantined }`. A leak report from the trace's owner, or from a user with reputation of 20 or more, quarantines the trace immediately. Reporting the same trace again for the same reason, while the first report is open, returns the existing report.

You can report a published trace without signing in. First call **`GET /traces/:id/report`**, which returns `{ formToken, minDelayMs, maxAgeMs }`, then send the report with `formToken` added to the body between `minDelayMs` (3 seconds) and `maxAgeMs` (2 hours) after that call. A token that is missing, for another trace, too new or too old gets `400` with `details.reason` set to `form_token_invalid`, `form_too_fast` or `form_token_expired`. You may add `contact`, an email address of up to 254 characters where a moderator can reach you; it is deleted when the report is resolved or 90 days after you send it, whichever comes first. Reports without an account are limited to 10 per day per IP address. A report without an account never quarantines the trace: it goes to the moderation queue, where leak reports are reviewed first. Repeating it from the same connection for the same reason while it is open returns the existing report. Signed-in reports ignore `formToken` and `contact`.

### Collections

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/collections` | optional | A user's collections, or your own. |
| POST | `/collections` | required | Create a collection. |
| GET | `/collections/search` | public | Search public collections. |
| GET | `/collections/resolve` | optional | Look a collection up by `owner/name`, URL or id. |
| GET | `/collections/:id` | optional | A collection with its items. |
| PATCH | `/collections/:id` | owner | Change a collection's details or settings. |
| DELETE | `/collections/:id` | owner | Delete a collection. |
| POST | `/collections/:id/items` | owner, contributor | Add a trace. |
| POST | `/collections/:id/items/bulk` | owner, contributor | Add many traces. |
| PUT | `/collections/:id/items` | owner | Reorder items. |
| DELETE | `/collections/:id/items/:traceId` | owner, contributor | Remove an item. |
| PUT, DELETE | `/collections/:id/like` | required | Like or unlike. |
| GET | `/collections/:id/members` | optional | List contributors (and, for the owner, pending invitations). |
| POST | `/collections/:id/members` | owner | Invite a contributor. |
| DELETE | `/collections/:id/members/:userId` | owner, or the member | Remove a contributor or cancel an invitation, or leave. |

**`GET /collections`** with `?owner=<username>` lists that user's collections you can see: public ones, plus private ones you own or contribute to. Without `owner` (sign-in required), it lists collections you own, then those you contribute to, each with your `role`. Returns `{ items: CollectionSummary[] }`.

**`POST /collections`** takes:

| Field | Limits |
| --- | --- |
| `title` | Required, 1 to 120 characters. |
| `name` | Optional URL slug: lowercase letters, digits, `.`, `_` and `-`, up to 64 characters, starting with a letter or digit. Without it, one is made from the title (adding `-2`, `-3`… if taken). An explicit name that's taken returns `409`. |
| `visibility` | `public` (default) or `private`. |
| `description` | Up to 2,000 characters. |
| `readme` | Markdown, up to 50,000 characters. |
| `tags` | Up to 10, each 1 to 50 characters of lowercase letters, digits and hyphens. |

It returns `201` with the `CollectionSummary`. You can create 30 collections an hour. **`PATCH /collections/:id`** takes the same fields, all optional. Renaming keeps the old `owner/name` redirecting to the collection.

**`GET /collections/search`** lists public collections that hold at least one published trace. Parameters: `q` (matches title, name, description, owner or an exact tag), `tag`, `owner`, `sort` (`trending` (default), `likes`, `traces` or `updated`), `cursor`, and `limit` (1 to 60, default 24). Returns `{ items: CollectionSummary[], nextCursor }`.

**`GET /collections/resolve`** takes `?owner=&name=`, or `?ref=` with `owner/name`, a `/c/…` URL or an id. It returns the `CollectionSummary` and follows renames. `400` if the reference can't be parsed, `404` if it doesn't exist or you can't see it.

**`GET /collections/:id`** returns a `CollectionDetail`: the summary plus `readme`, `contributors`, `stats`, `likedByMe`, your `role`, and up to 1,000 `items`, each with the trace, its note, and who added it. Private collections are visible only to the owner and contributors.

**`POST /collections/:id/items`** takes `{ traceId, note? }` (note up to 500 characters) and returns `201`. You can add any published trace and your own drafts. Adding a trace that's already there updates its note. Returns `409` when the collection is full (10,000 items).

**`POST /collections/:id/items/bulk`** takes `{ traceIds: [...] }` (up to 500) and returns `{ added, skipped, collection }`, where each skipped item has a `reason`: `already_added`, `not_found` or `full`.

**`PUT /collections/:id/items`** takes `{ traceIds: [...] }`. The listed traces move to the top in that order; the rest keep their order. Returns `204`.

**`DELETE /collections/:id/items/:traceId`** removes an item and returns `204`. Contributors can only remove items they added.

**`PUT /collections/:id/like`** and **`DELETE /collections/:id/like`** return `{ likeCount, likedByMe }`. You can't like your own collection. 200 likes a day.

**`GET /collections/:id/members`** returns `{ items }`, each with `user`, `role`, `status` and `addedAt`. Everyone sees the contributors (`status: "active"`); the owner also sees people invited who haven't accepted yet (`status: "invited"`).

**`POST /collections/:id/members`** takes `{ username }` and returns `201` with the member. It sends an invitation (`status: "invited"`): the user becomes a contributor only when they accept it with [`POST /me/invitations/:collectionId`](#account). Inviting a current contributor or a pending invitee again changes nothing. **`DELETE /collections/:id/members/:userId`** takes the member's user id (not username) and returns `204`. The owner uses it to remove a contributor or cancel an invitation; a user can use it on themselves to leave, or to decline an invitation.

### Exports

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| POST | `/exports` | required | Start a dataset export. |
| GET | `/exports` | required | Your 50 most recent exports. |
| GET | `/exports/:id` | optional | Check an export and get its download link. |

**`POST /exports`** takes:

| Field | Default | Meaning |
| --- | --- | --- |
| `collectionId` | | Export a collection. |
| `filter` | | Export search results. Takes the [search parameters](#searching) as an object, for example `{ "agent": ["codex"], "preset": "trusted" }`. With a `collectionId`, only the quality settings (`preset`, `minQuality`, `minRep`, `includeHidden`) apply. |
| `format` | `canonical` | `canonical` or `openai-chat`. |
| `includeReasoning` | `true` | Whether to keep reasoning. |
| `replacements` | `surrogates` | `surrogates` or `placeholders`. |

Pass a `collectionId`, a `filter`, or both. The response is an `ExportJob`: `200` if a matching export is already built or being built, otherwise `202` while a new one is built. Returns `400` when there are no published traces to export, and `413` above 10,000 traces or 2 GB.

**`GET /exports/:id`** returns the `ExportJob`. Poll it until `status` is `ready`, then download from `downloadUrl` (valid for up to 24 hours from when the export was built). `excludedCount` and `excludedReasons` say how many traces were left out and why (`not_published`, `quality`, `author_reputation`, `hidden`). Exports of private collections are only visible to the user who started them.

[What's in an export](COLLECTIONS.md#whats-in-an-export) describes the zip file.

### CLI sign-in

These endpoints support `traces login`. You only need them if you're building your own client.

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/cli/config` | public | Settings a client needs before signing in. |
| POST | `/cli/device/start` | public | Start a device sign-in. |
| POST | `/cli/device/poll` | public | Check whether a device sign-in was approved. |

**`GET /cli/config`** returns `clerkFrontendApi`, `oauthClientId`, `deviceGrant` (whether to use Clerk's OAuth device flow), `minCliVersion`, `minRedactorVersion` and `maxUploadBytes`. It's never version-checked, so old clients can always read it.

**`POST /cli/device/start`** returns `201 { deviceCode, userCode, verificationUri, verificationUriComplete, interval, expiresIn }`. Show the user `userCode` and `verificationUri`. The code is valid for 15 minutes. Limited to 10 per hour per IP address.

**`POST /cli/device/poll`** takes `{ deviceCode }` and returns `{ status }`: `pending`, `slow_down` (wait longer between polls), `denied` or `expired`, or `approved` with an `apiKey`. The key is returned only once.

## Uploading a trace

Uploads take four steps, because the trace goes straight to object storage instead of through the API.

1. **Check the server.** `GET /cli/config` for the minimum versions and `maxUploadBytes`.
2. **Start the upload.** `POST /uploads` with:

   | Field | Meaning |
   | --- | --- |
   | `agent` | The agent id, such as `claude-code`. |
   | `sourceKeyHash` | Lowercase hex SHA-256 of `<agent>:<sessionId>`. It identifies the session, so a re-upload updates the same trace. |
   | `sizeBytes` | Size of the gzipped trace, in bytes (up to 50 MB). |
   | `sha256` | Lowercase hex SHA-256 of the gzipped trace. |
   | `publish` | `true` to publish once processed. Needs the current Terms. Default `false`. |
   | `collectionId` | Optional. A collection you own or contribute to, which the trace is added to once processed. |

   It returns `201 { uploadId, traceId, isUpdate, collectionId, putUrl, putHeaders, expiresAt }`.
3. **Send the trace.** `PUT` the gzipped bytes to `putUrl` with exactly the headers in `putHeaders`. The URL is valid for 15 minutes.
4. **Finish.** `POST /uploads/:uploadId/complete`, which returns `{ traceId, status }`. Then poll `GET /traces/:traceId` until processing is done.

Both upload endpoints need the traces CLI's `X-Traces-Client: cli/<version> redact/<version>` header (see [Client versions](#client-versions)); without it they return `426 upgrade_required`.

The trace must already be redacted, in the [traces.host/v1 format](FORMAT.md), with a `redaction` summary and at least one user message and one assistant message. Its `redaction.redactor_version` must be `redact@<version>` at or above the server's minimum redactor version, or processing fails. **The server doesn't redact anything.** If processing fails, `lastError` on the trace says why. A new trace lands as a private draft (or published, with `publish: true`). Review drafts at `/drafts/<traceId>`.

```sh
# Steps 2–4, given trace.json.gz, SESSION_KEY_HASH, CLI_VERSION and REDACTOR_VERSION
SIZE=$(wc -c < trace.json.gz | tr -d ' ')
SHA=$(shasum -a 256 trace.json.gz | cut -d' ' -f1)
CLIENT="X-Traces-Client: cli/$CLI_VERSION redact/$REDACTOR_VERSION"  # what produced the trace
curl -s -X POST https://traces.host/api/v1/uploads \
  -H "Authorization: Bearer $TRACES_TOKEN" -H "$CLIENT" -H 'Content-Type: application/json' \
  -d "{\"agent\":\"claude-code\",\"sourceKeyHash\":\"$SESSION_KEY_HASH\",\"sizeBytes\":$SIZE,\"sha256\":\"$SHA\"}"
# → PUT trace.json.gz to putUrl with putHeaders, then:
curl -s -X POST https://traces.host/api/v1/uploads/$UPLOAD_ID/complete \
  -H "Authorization: Bearer $TRACES_TOKEN" -H "$CLIENT"
```

### Re-uploads

Uploading the same session again (the same `sourceKeyHash`) updates the same trace:

- **A draft** is replaced by the new version.
- **A published trace, with `publish: true`,** goes live with the new version immediately.
- **A published trace, without `publish: true`,** keeps its current version. The new one is stored as a pending update, and `pendingRevision` on `GET /traces/:id` shows its number. Review it at `/drafts/<id>/pending` or with `GET /traces/:id/content?revision=pending`, then publish or discard it. A later pending upload replaces an earlier one.
- **The title** is refreshed from the session on each upload, until you edit it.
- **Manual redactions** made with `redactStrings` are stored encrypted and applied again to every later upload of the trace, including pending ones.

While a re-upload is processing, the trace keeps its current status (`draft` or `published`), so to know when it's done, watch `revision` or `pendingRevision` change. If a re-upload fails, the previous version stays and `lastError` is set.

A trace that a moderator removed can't be uploaded again.

## Client versions

Clients identify themselves with the `X-Traces-Client` header: `cli/<version> redact/<version>` for the traces CLI, `traces-code/<version>` for Traces Code. If the version is below the server's minimum, every API endpoint except `GET /cli/config` returns `426 upgrade_required`, with the minimum versions in `details`. Requests without the header aren't version-checked, except the upload endpoints (`POST /uploads` and `POST /uploads/:uploadId/complete`), which require a `cli/<version> redact/<version>` header and return `426` (with `details.reason: "client_required"`) without one.

## Rate limits

Limits apply per user and per IP address. When you go over one, you get `429` with a `Retry-After` header (in seconds) and `details.retryAfterMs`.

| Action | Per user | Per IP address |
| --- | --- | --- |
| Uploads | 60 per hour | 180 per hour |
| Votes | 200 per day | 600 per day (shared with collection likes) |
| Reports | 20 per day | 60 per day (with or without an account) |
| Reports without an account | | 10 per day |
| Exports built | 10 per hour | 30 per hour |
| New collections | 30 per hour | |
| Collection likes | 200 per day | shared with votes |
| CLI device sign-ins started | | 10 per hour |
| Title changes and redactions (`PATCH /traces/:id`) | 60 per hour | |
| Searches (`GET /traces`) | | 30 per minute |
| Collection searches (`GET /collections/search`) | | 30 per minute |
| Trace content (`GET /traces/:id/content`) | | 120 at once, then 2 per second; each full MiB of stored (compressed) trace sent counts as one more request |
| Download conversions not made yet (`GET /traces/:id/download`) | | 20 per hour |

Limits refill gradually rather than all at once: you can use the whole allowance in a burst, then it comes back a little at a time. The search limits also cover searches made from the Explore pages on the website, which show a notice instead of results when you go over. Searches and trace content are counted by each server separately, so with several servers running the effective limit can be higher. Downloading an export that was already built doesn't count against the export limit.

## Data shapes

The main response objects, in brief. `packages/api-contract` has the full definitions.

**`TraceCard`** (search results and lists): `id`, `title`, `status`, `author` (`id`, `username`, `displayName`, `avatarUrl`, `reputation`), `agent`, `primaryModel`, `models`, `languages`, `tags`, `inputTokens`, `outputTokens`, `totalTokens`, `messageCount`, `toolCallCount`, `turnCount`, `upvotes`, `downvotes`, `quality`, `myVote`, `publishedAt`, `createdAt`, `snippet`.

**`TraceDetail`**: everything in `TraceCard`, plus `description`, `agentVersion`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `costUsd`, `estimatedCostUsd`, `costUnpricedModels`, `durationMs`, `toolKinds`, `sizeBytes`, `redactionCounts`, `riskFlags`, `redactorVersions`, `lastError`, `downloadCount`, `revision`, `isOwner`, `pendingRevision`.

**`CollectionSummary`**: `id`, `name`, `title`, `description`, `visibility`, `owner`, `itemCount`, `publishedCount`, `tags`, `likeCount`, `downloadCount`, `role`, `updatedAt`.

**`ExportJob`**: `id`, `status` (`queued`, `building`, `ready`, `failed` or `expired`), `format`, `replacements`, `collectionId`, `traceCount`, `excludedCount`, `excludedReasons`, `sizeBytes`, `downloadUrl`, `error`, `createdAt`, `expiresAt`.
