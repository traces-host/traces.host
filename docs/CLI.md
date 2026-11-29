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

Files are only read. Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default); `traces doctor` tells you how to keep them longer.

## Commands

| Command                    | What it does                                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `traces` / `traces upload` | Opens the session picker. Select sessions, review redactions and risk flags, confirm, upload.                                                                                                                                                                           |
| `traces upload <session…>` | Non-interactive upload of session ids, unique id prefixes or file paths. `--publish` publishes immediately (CC0), `--yes` accepts the confirmations, `--title` sets a title (single session), `--force` re-uploads unchanged sessions, `--json` prints results as JSON. |
| `traces login`             | Signs in through the browser with a one-time code. `--no-browser` prints the URL instead.                                                                                                                                                                               |
| `traces logout`            | Revokes and deletes the stored login.                                                                                                                                                                                                                                   |
| `traces whoami`            | Shows the signed-in account.                                                                                                                                                                                                                                            |
| `traces list`              | Lists local sessions (`--agent`, `--limit`, `--json`).                                                                                                                                                                                                                  |
| `traces preview <session>` | Prints the exact redacted JSON that would be uploaded. Works offline and without logging in. `-o file` writes it to a file.                                                                                                                                             |
| `traces config …`          | Shows or edits redaction settings: `get`, `set`, `add`, `remove`, `edit`, `path`.                                                                                                                                                                                       |
| `traces doctor`            | Checks detected agents, paths, the NER model and server compatibility.                                                                                                                                                                                                  |
| `traces pull <collection>` | Builds and downloads a collection export (zip). `--format canonical                                                                                                                                                                                                     | openai-chat`, `-o file`. |

Global options: `--api <url>` (or `TRACES_API_URL`) to point at another server, `--no-ner` to skip the local name detector, `--debug`.

## Picker keys

`↑`/`↓` move, `space` toggles, `a` selects everything visible, `/` filters, `tab` cycles the agent filter, `p` previews, `enter` continues, `q` quits. The state column shows `new`, `uploaded`, `changed since upload` or `active now`.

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
keep_project_name = false                # true keeps your project folder name instead of /workspace/project
```

Change it with `traces config set ner false`, `traces config add deny "Acme Corp"`, or `traces config edit`. See [Redaction](REDACTION.md) for what is detected.

## Updating the same trace

The CLI remembers which sessions it uploaded (`~/.local/state/traces/uploads.json`). Uploading a session again after it changed updates the same draft or published trace as a new revision instead of creating a duplicate.

## Version checks

Every request carries `X-Traces-Client: cli/<version> redact/<version>`. If your CLI or redactor is older than the server accepts, commands fail with "please upgrade" (HTTP 426). Run `npx @traces-host/cli@latest`.
