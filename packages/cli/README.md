# traces

`traces` finds your local coding-agent sessions (Claude Code, Codex CLI, Pi, OpenCode, Gemini
CLI and Traces Code), converts them to the standard `traces.host/v1` format, **redacts them on your
machine** and uploads them to [traces.host](https://traces.host) as private drafts.

```sh
npx @traces-host/cli          # open the picker
npx @traces-host/cli login    # log in through the browser
```

Or install it globally: `npm install -g @traces-host/cli`, then run `traces`.
Requires Node.js 22 or newer.

## Commands

| Command                                                                                                  | What it does                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `traces`                                                                                                 | Interactive picker → redaction review → upload.                                                                                   |
| `traces upload <session…> [--publish] [--yes] [--title <t>] [--agent <a>] [--collection <owner/name>] [--no-ner] [--strength low\|high] [--json] [--force]` | Non-interactive upload. Without sessions it opens the picker. `--collection` adds the traces to a collection you own or contribute to. |
| `traces login [--no-browser]`                                                                            | Log in with a one-time code approved in the browser (works over SSH).                                                             |
| `traces logout`                                                                                          | Revoke and delete the stored login.                                                                                               |
| `traces whoami`                                                                                          | Show the logged-in account.                                                                                                       |
| `traces list [--agent <a>] [--json] [--limit <n>]`                                                       | List local sessions, newest first.                                                                                                |
| `traces preview <session> [--out <file>] [--no-ner] [--strength low\|high] [--surrogates]`               | Print the exact redacted JSON that would be uploaded. No network, no login. Exit code 2 if the trace would be blocked. `--surrogates` shows the training-ready form (synthetic values instead of placeholders). |
| `traces config [get\|set\|add\|remove\|edit\|path]`                                                      | Redaction settings in `~/.config/traces/redact.toml`.                                                                             |
| `traces doctor`                                                                                          | Detected agents and session counts, paths, NER model status (both models), CLI/redactor versions vs. the server, Claude Code retention warning. |
| `traces pull <owner/name-url-or-id> [--format canonical\|openai-chat] [--replacements surrogates\|placeholders] [--out <file>]` | Download a collection as a zip dataset. Redacted values are realistic synthetic values unless `--replacements placeholders`. |
| `traces rpc`                                                                                             | Machine interface for editors and agents: JSON-RPC 2.0 over stdio, one message per line. Traces Code uses it for `/traces upload` and `/traces publish`. Nothing uploads until the calling program confirms the disclaimer. |

A session can be named by its id, a unique id prefix (4+ characters), `agent:id`, or the path
to its session file. Global flags: `--api <url>` (or `TRACES_API_URL`, default
`https://traces.host`) and `--debug`. Plain `http://` servers are accepted only on this machine
(`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`) unless `TRACES_ALLOW_INSECURE_HTTP=1`.

### Installing without the GPU download

Name detection runs on `onnxruntime-node` (an optional dependency). On Linux x64 its install
script downloads CUDA libraries from NuGet that `traces` doesn't need; skip them with
`ONNXRUNTIME_NODE_INSTALL=skip npm install -g @traces-host/cli`. The CPU runtime is bundled, so
name detection still works. If the runtime can't install at all, `traces doctor` reports
`onnxruntime unavailable`: drafts still upload, and publishing needs name detection or an explicit
`--no-ner`.

### Picker keys

`↑↓`/`j k` move · `PgUp/PgDn` page · `space` select · `a` select all visible · `/` fuzzy filter ·
`tab` cycle agent · `p` preview redacted content · `enter` continue · `q`/`esc` quit.
In the review screen: `v` page through the redacted content (placeholders highlighted),
`x` exclude a trace, `enter` continue.

### CI

Create an API key at <https://traces.host/settings/tokens> and set `TRACES_TOKEN`. It takes
precedence over any stored login:

```sh
TRACES_TOKEN=… npx @traces-host/cli upload 0199ab12 --yes
```

## Privacy model

- **Raw sessions never leave your machine.** Only the redacted canonical JSON is uploaded
  (gzipped, straight to storage through a presigned URL).
- Redaction runs locally: identity hints (OS user, home directory, hostname, full name, git
  identities and remotes, your GitHub username), sensitive-file suppression (`.env`, keys,
  credentials…), ~500 secret rules ported from betterleaks, entropy detection, PII rules,
  path and infrastructure rewriting (the project root becomes `/workspace/project`), metadata
  scrubbing and optional local NER, with models downloaded once after asking. The redaction
  strength picks the models:
  - `low` (default): bert-base-NER, ~110 MB, person/organization/location names.
  - `high`: bert-base-NER plus openai/privacy-filter (~950 MB more, slower, can use about 4 GB
    of memory), which also finds emails, phone numbers, addresses, account numbers, private
    URLs, dates and secrets. Both models must be downloaded; otherwise the run has no NER.

  Choose with `strength` in `redact.toml` or `--strength low|high`; skip with `--no-ner` or
  `ner = false`. **Publishing needs NER:** a trace redacted without it (models missing, download
  declined, NER unavailable or failed) uploads only as a private draft. `upload --publish`
  refuses it; pass `--download-ner` to fetch the models without a prompt (also under `--yes`),
  or `--no-ner` to publish without name detection on purpose.
- A verification pass re-scans the output. If anything high-confidence survives, the trace is
  **blocked** and never uploaded.
- **This is the only redaction pass.** The server stores the trace as uploaded and does not
  re-scan it. You review every redaction on the website before publishing.
- Identity hints are used only locally and are never uploaded. Your login is stored in the OS
  keychain (or `~/.config/traces/credentials.json` with mode 0600 when no keychain is
  available).

### `redact.toml`

```toml
deny = ["Acme Corp", "project-falcon"]   # always redact these
allow = ["my-public-oss-name"]           # never redact these
ner = true                               # local name detection
strength = "low"                         # or "high" (both NER models, ~1.06 GB, ~4 GB RAM)
keep_project_name = false                # true keeps the project folder name
```

Files: config `~/.config/traces`, state `~/.local/state/traces` (which sessions were
uploaded), cache `~/.cache/traces` (session summaries, NER model). `XDG_*_HOME` is respected.

## Use at your own risk

Automated redaction can miss things. **You are responsible for what you upload and
publish.** Uploads start as private drafts unless you use `--publish`; review them on the
website before publishing. Publishing requires accepting the current traces.host Terms of
Service and Disclaimer (the CLI asks first; `--yes` accepts them).
Published traces are released under **CC0-1.0** (public domain) and may be copied, used and
redistributed by anyone, including for AI training. Copies that others have already
downloaded cannot be recalled.

Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default). Raise it in
`~/.claude/settings.json` if you want to keep older sessions available.

## License

MIT. See [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
