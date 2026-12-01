# traces CLI

`@traces-host/cli` (binary `traces`) finds your local coding-agent sessions, redacts them on your machine and uploads them to traces.host as private drafts. It needs Node.js 22 or newer.

```sh
npx @traces-host/cli login     # sign in with GitHub in the browser
npx @traces-host/cli           # pick sessions in the terminal and upload them
```

Install it globally if you use it often: `npm i -g @traces-host/cli`, then run `traces`.

## Supported agents

| Agent       | Where sessions are read from                                   |
| ----------- | -------------------------------------------------------------- |
| Claude Code | `$CLAUDE_CONFIG_DIR` or `~/.claude/projects/`                  |
| Codex       | `$CODEX_HOME` or `~/.codex/sessions/` and `archived_sessions/` |
| Pi          | `$PI_CODING_AGENT_DIR` or `~/.pi/agent/sessions/`              |
| OpenCode    | `$OPENCODE_DB` or `~/.local/share/opencode/opencode.db`        |
| Gemini CLI  | `~/.gemini/tmp/<project>/chats/`                               |
| Traces Code | `$XDG_DATA_HOME/traces-code/` or `~/.local/share/traces-code/` |

Files are only read. Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default); `traces doctor` tells you how to keep them longer.

Traces Code, the traces.host coding agent, doesn't upload anything itself: upload its sessions here like any other agent's. A session and all its subagents upload as one trace, and a session that is still running uploads as of its last finished step. `/traces` in Traces Code prints the `traces upload <session>` command for the session you are in. Publishing Traces Code traces earns inference credit.

## Commands

| Command                    | What it does                                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `traces` / `traces upload` | Opens the session picker. Select sessions, review redactions and risk flags, confirm, upload.                                                                                                                                                                           |
| `traces upload <session…>` | Non-interactive upload of session ids, unique id prefixes or file paths. `--publish` publishes immediately (CC0; needs the current Terms accepted, see [Disclaimer and Terms](#disclaimer-and-terms)), `--yes` accepts the disclaimer, the confirmations and, with `--publish`, the Terms, `--title` sets a title (single session), `--force` re-uploads unchanged sessions, `--collection owner/name` adds the uploads to a collection you own or contribute to (unchanged sessions are added without re-uploading), `--json` prints results as JSON. |
| `traces login`             | Signs in through the browser with a one-time code. `--no-browser` prints the URL instead.                                                                                                                                                                               |
| `traces logout`            | Revokes and deletes the stored login.                                                                                                                                                                                                                                   |
| `traces whoami`            | Shows the signed-in account.                                                                                                                                                                                                                                            |
| `traces list`              | Lists local sessions (`--agent`, `--limit`, `--json`).                                                                                                                                                                                                                  |
| `traces preview <session>` | Prints the exact redacted JSON that would be uploaded. Works offline and without logging in. `-o file` writes it to a file. `--surrogates` shows the training-ready form instead (placeholders replaced by synthetic values, as in downloads and exports).               |
| `traces config …`          | Shows or edits redaction settings: `get`, `set`, `add`, `remove`, `edit`, `path`.                                                                                                                                                                                       |
| `traces doctor`            | Checks detected agents, paths, both NER models and server compatibility.                                                                                                                                                                                                |
| `traces pull <collection>` | Builds and downloads a collection export (zip). The collection is `owner/name`, a collection URL or an id. `--format canonical\|openai-chat`, `--replacements surrogates\|placeholders` (default `surrogates`: redacted values become realistic synthetic values, see [Redaction](REDACTION.md#synthetic-replacements)), `-o file`. |

Global options: `--api <url>` (or `TRACES_API_URL`) to point at another server, `--no-ner` to skip the local name detector, `--ner-model small|large` to pick the NER model for this run, `--debug`.

## Picker keys

`↑`/`↓` move, `space` toggles, `a` selects everything visible, `/` filters, `tab` cycles the agent filter, `p` previews, `enter` continues, `q` quits. The state column shows `new`, `uploaded`, `changed since upload` or `active now`.

On the upload options screen, `tab` switches between draft and publish and `c` cycles the collection to upload into: none, then each collection you own or contribute to. Choosing publish asks you to accept the Terms first if you haven't accepted the current version (see below). `traces upload --collection owner/name` opens the picker with that collection already chosen (it needs a login, and fails before redaction starts if you can't upload into it). Uploads into a collection stay drafts unless you publish them.

## Disclaimer and Terms

Before your first upload the CLI shows a short disclaimer: redaction runs only on your machine and can miss things, you are responsible for what you upload and publish, and uploads start as private drafts unless you use `--publish` (or choose publish in the picker). Published traces are released under CC0-1.0. Accept it with `y`, or pass `--yes` in scripts.

Publishing also requires accepting the current traces.host [Terms of Service](/terms) and [Disclaimer](/disclaimer) and having read the [Privacy notice](/privacy). Before it publishes anything (`traces upload --publish`, or publish on the picker's upload options screen), the CLI checks whether you accepted the current version:

- In a terminal, it links the three documents and asks `Accept the Terms and continue?`. If you answer no, nothing is uploaded; run without `--publish` to upload private drafts.
- With `--yes`, it accepts them for you and says so; `--yes` counts as answering the prompt.
- Without a terminal and without `--yes`, it stops before uploading. Run it in a terminal, pass `--yes`, or accept the Terms at [Settings → Account](/settings/account).

When the Terms change you are asked again the next time you publish. Draft uploads don't need the Terms check. Servers that don't version their Terms skip it.

## Signing in

`traces login` prints a code and opens the browser. Approve the request while signed in to traces.host with GitHub and the CLI finishes on its own. Depending on the server configuration this is Clerk's OAuth device flow or the traces.host device page at `/cli/device`; either way you see the same steps.

Credentials are stored in the OS keychain, falling back to `~/.config/traces/credentials.json` (mode 0600).

### CI and scripts

Create an API key at [Settings → CLI & API tokens](/settings/tokens) and set it as `TRACES_TOKEN`:

```sh
TRACES_TOKEN=<your-api-key> npx @traces-host/cli upload --yes ./session.jsonl
```

## Redaction settings

`~/.config/traces/redact.toml`:

```toml
deny = ["Acme Corp", "project-falcon"]   # always redacted (company, client, product names)
allow = ["my-public-oss-name"]           # never redacted
ner = true                               # local name/organization detector
ner_model = "small"                      # "small" or "large" (see below)
keep_project_name = false                # true keeps your project folder name instead of /workspace/project
```

Change it with `traces config set ner_model large`, `traces config set ner false`, `traces config add deny "Acme Corp"`, or `traces config edit`. See [Redaction](REDACTION.md) for what is detected.

### NER models

Redaction runs only on your machine; the server does not scan uploads again. The NER model is the part that finds names and other personal data in prose, and you can choose its size:

| `ner_model`         | Model                 | Download | Finds                                                                                              |
| ------------------- | --------------------- | -------- | -------------------------------------------------------------------------------------------------- |
| `small` (default)   | bert-base-NER         | ~110 MB  | person, organization and location names                                                            |
| `large`             | openai/privacy-filter | ~950 MB  | names, emails, phone numbers, addresses, account numbers, private URLs, dates and secrets          |

The large model is slower and can use about 4 GB of memory while redacting. Each model is downloaded once, after asking, to `~/.cache/traces/models` and checksum-verified. If you decline a download it isn't offered again until you run `traces config set ner true`, choose that model with `traces config set ner_model …`, or pass `--ner-model` explicitly. Non-interactive runs (`--yes`, `--json`) never download; they use the model only if it is already cached.

## Updating the same trace

The CLI remembers which sessions it uploaded (`~/.local/state/traces/uploads.json`). Uploading a session again after it changed updates the same trace as a new revision instead of creating a duplicate:

- A draft is simply replaced by the new version.
- For a published trace, the new version waits for your review: the published version stays as it is until you open the trace on traces.host and choose **Publish update** (or **Discard update**). The drafts page lists every update that is waiting. With `--publish` the new version goes live right away.
- The title follows the session until you edit it on traces.host; after that, uploads keep your title.
- Strings you redacted by hand on traces.host are redacted again from every later upload of that trace, so you don't have to redo them.

## Version checks

Every request carries `X-Traces-Client: cli/<version> redact/<version>`. If your CLI or redactor is older than the server accepts, commands fail with "please upgrade" (HTTP 426). Run `npx @traces-host/cli@latest`.
