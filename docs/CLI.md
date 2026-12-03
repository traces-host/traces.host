# traces CLI

The `traces` command finds coding-agent sessions on your computer, redacts them locally, and uploads them to traces.host as private drafts. It is published on npm as `@traces-host/cli` and needs **Node.js 22 or newer**.

```sh
npx @traces-host/cli login     # sign in with GitHub in the browser
npx @traces-host/cli           # pick sessions in the terminal and upload them
```

If you use it often, install it once and call it as `traces`:

```sh
npm install -g @traces-host/cli
traces --version
```

The examples below use `traces`. With `npx`, write `npx @traces-host/cli` in its place.

### The name detector's runtime

The CLI runs its name detector (see [Redaction strength](#redaction-strength)) with `onnxruntime-node`, an optional dependency. On Linux x64, its install script also downloads GPU (CUDA) libraries from NuGet, which the CLI doesn't use. To skip that download, for example on a locked-down network or in CI, install with:

```sh
ONNXRUNTIME_NODE_INSTALL=skip npm install -g @traces-host/cli
```

The CPU runtime ships inside the package, so the name detector still works. If the runtime fails to install at all, the CLI still runs, but without name detection: `traces doctor` shows `onnxruntime unavailable`. Drafts can still be uploaded and reviewed; publishing needs name detection, or an explicit `--no-ner`.

New to traces.host? [Getting started](GETTING_STARTED.md) walks through a first upload end to end.

## Supported agents

The CLI reads the session files each agent already writes. It only ever reads them; nothing is changed or deleted.

| Agent | Where sessions are read from | Override |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/` | `CLAUDE_CONFIG_DIR` (sessions are read from its `projects/` folder) |
| Codex | `~/.codex/sessions/` and `~/.codex/archived_sessions/` | `CODEX_HOME` |
| Pi | `~/.pi/agent/sessions/` | `PI_CODING_AGENT_DIR` |
| OpenCode | `~/.local/share/opencode/` (every `opencode*.db`, plus older JSON storage) | `OPENCODE_DB` for one database, or `XDG_DATA_HOME` |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/`, and the sandbox copy under `~/.cache/.gemini/` | `GEMINI_CLI_HOME` |
| Traces Code | `~/.local/share/traces-code/` | `XDG_DATA_HOME` |

These paths are the same on macOS, Linux and Windows.

A few agent-specific notes:

- **OpenCode and Traces Code** store sessions in SQLite, which the CLI reads with Node's built-in `node:sqlite` (Node 22.13 or newer). On older Node versions these two agents are skipped without an error. `traces doctor` shows which agents were found.
- **Claude Code deletes old sessions.** By default it removes transcripts after 30 days (`cleanupPeriodDays`). If you want to share older work, raise the limit in `~/.claude/settings.json`, for example `"cleanupPeriodDays": 365`. `traces doctor` and the picker both warn you when the limit is 30 days or less.
- **Traces Code** never uploads anything by itself. `/traces upload` and `/traces publish` inside it run this CLI, and you can also upload its sessions here like any other agent's. A session and all its subagents upload as one trace, and a session that is still running uploads as of its last finished step. See [Traces Code](TRACES_CODE.md).

## Signing in

```sh
traces login
```

The CLI prints a one-time code and opens your browser. Sign in to traces.host with GitHub, check that the code matches, and approve. The terminal finishes on its own within a few seconds. The CLI tells you how many minutes the code is valid for. Use `traces login --no-browser` on a machine without a browser: it prints the URL for you to open elsewhere.

Your login is stored in the operating system keychain. If no keychain is available, it falls back to `~/.config/traces/credentials.json`, readable only by you. Logins are stored per server, so signing in to a test server with `--api` doesn't replace your traces.host login.

Check who you're signed in as with `traces whoami` (add `--json` for scripts). It shows your username, reputation, whether you can vote, the server, and where the credentials came from.

`traces logout` deletes the stored login. If you signed in through the browser flow, it also revokes the token on the server. If your login is an API key, the CLI deletes it locally and reminds you to revoke the key at [Settings → CLI & API tokens](/settings/tokens).

### CI and scripts

For machines where nobody can approve a browser login, create an API key at [Settings → CLI & API tokens](/settings/tokens) and pass it in `TRACES_TOKEN`. When `TRACES_TOKEN` is set, it takes priority over any stored login.

```sh
export TRACES_TOKEN=<your-api-key>
traces upload --yes ./session.jsonl
```

Keys expire after 30, 90 (the default) or 365 days, or never, as chosen when you create them.

## Uploading with the picker

Running `traces` (or `traces upload` with no sessions) opens an interactive picker in the terminal. It needs a real terminal; in scripts, use [`traces upload <session…>`](#uploading-from-the-command-line) instead.

The picker moves through a few screens:

1. **Pick sessions.** Every session found, newest first. Each row shows its state: `new` (never uploaded), `uploaded`, `changed` (modified since you uploaded it), or `active` (written to in the last two minutes, so probably still running).
2. **Download the name detector** (only the first time). The CLI offers to download the local models that find names in text: one model at low strength, two at high strength. See [Redaction strength](#redaction-strength).
3. **Review.** Each session is redacted, and you see how many values were replaced and any risk flags. Press `v` to read the redacted trace. Press `x` to leave a session out. A session where a likely secret survived redaction is marked `BLOCKED` with what was found, and it is never uploaded.
4. **Upload options.** The first time, you accept the disclaimer. If you aren't signed in, you can sign in here. Then choose **Private draft** or **Publish**, and optionally a collection to upload into.
5. **Upload.** Up to three sessions upload at once. Each finished upload prints a link to its draft or published page.

### Picker keys

| Screen | Keys |
| --- | --- |
| Session list | `↑` `↓` (or `j` `k`) move · `PgUp` `PgDn` page · `g` `G` jump to the top or bottom · `space` select · `a` select everything visible · `/` filter · `tab` cycle the agent filter · `p` preview · `enter` continue · `q` quit |
| Filter | Type to filter by title, project, agent, model or id · `enter` keep the filter · `esc` clear it |
| Review | `↑` `↓` move · `v` read the redacted trace · `x` or `space` exclude · `enter` continue · `esc` back · `q` quit |
| Reading a trace | `↑` `↓` scroll · `space` `b` page · `g` `G` top or bottom · `n` `N` next or previous trace · `q` close |
| Upload options | `tab` or `←` `→` switch between draft and publish · `c` cycle the collection · `enter` upload · `esc` back · `q` quit |

If nothing is selected, `enter` on the session list continues with the session under the cursor.

The picker uploads every selected session, even ones marked `uploaded`. If a session hasn't changed, re-uploading it just refreshes the same trace.

### Choosing a collection

Press `c` on the upload options screen to cycle through the collections you own or contribute to (it appears once you're signed in and have one). Uploads go into the collection as soon as they're processed. They stay drafts, visible only to you, until you publish them.

To open the picker with a collection already chosen:

```sh
traces upload --collection octocat/agent-debugging
```

The collection can be `owner/name`, its URL, or its id. The CLI checks that you can upload into it before redacting anything.

## Uploading from the command line

Pass session ids to upload without the picker:

```sh
traces upload 3f9c2a1e                       # one session, as a private draft
traces upload 3f9c2a1e 8b0d44f2 --yes        # several, no prompts
traces upload ./rollout-2026-11-20.jsonl     # a session file directly
traces upload 3f9c2a1e --publish --yes       # publish straight away
```

### Naming a session

Each argument can be:

- **A session id**, as shown by `traces list`.
- **A unique prefix of an id**, at least 4 characters long.
- **`agent:id`**, when the same id exists for two agents, for example `codex:3f9c2a1e`.
- **A file path**, for a session file somewhere else. Anything containing a `/` or ending in `.json`, `.jsonl`, `.zst` or `.db` is treated as a path.

### Options

| Option | What it does |
| --- | --- |
| `--publish` | Publish immediately under CC0 instead of creating drafts. Needs the current Terms accepted (see [Prompts and confirmations](#prompts-and-confirmations)). |
| `-y`, `--yes` | Answer yes to every prompt: the first-run disclaimer, the publish confirmation and, with `--publish`, the Terms. Required when there's no terminal to ask in. |
| `--title <title>` | Set the trace title. Only with a single session. |
| `--collection <collection>` | Add the uploads to a collection you own or contribute to. |
| `--force` | Upload even if the session hasn't changed since its last upload. |
| `--json` | Print one JSON result per session instead of text. |
| `--agent <agent>` | Only match sessions from this agent when resolving ids. |
| `--no-ner` | Skip the local name detector for this run. This is also how you publish without it. |
| `--download-ner` | Download the name detector if it's missing, without asking, even with `--yes` or `--json`. |
| `--allow-partial-ner` | Publish a trace even though it has more text than the name detector scans (about 2 MB), so part of it was checked by rules only. |
| `--strength <low\|high>` | Use this redaction strength for this run. |

### Unchanged sessions

The CLI remembers what it uploaded. If you upload a session that hasn't changed since last time, it is skipped and reported as `unchanged`, so you can safely re-run the same command. With `--collection`, skipped sessions are still added to the collection. Use `--force` to upload anyway.

A session also counts as changed when it would be redacted differently than last time: a new redactor version, a change to `deny`, `allow`, `keep_project_name`, `ner` or `strength` in `redact.toml` (or `--no-ner`/`--strength`), name detection running when it didn't before (or the reverse), or a change in the identity hints the CLI collects (your name, usernames, git identities, project path). Uploads recorded by CLIs before this check upload once more.

There is one exception: `--publish` uploads a session again if its earlier upload was only a draft, so that it gets published.

### Output and exit codes

Each session gets one line, marked `✓` (uploaded), `=` (unchanged) or `✗` (blocked or failed), with a link to the draft or published page.

With `--json`, the CLI prints an array with one object per session:

```json
[
  {
    "session": "3f9c2a1e",
    "status": "uploaded",
    "traceId": "t_8f2kq0x1Lm4Q",
    "traceStatus": "draft",
    "url": "https://traces.host/drafts/t_8f2kq0x1Lm4Q"
  }
]
```

`status` is `uploaded`, `unchanged`, `blocked` or `failed`. `traceStatus` is the trace's status on the server, usually `draft` or `published`.

| Exit code | Meaning |
| --- | --- |
| `0` | Everything uploaded or was unchanged. |
| `1` | At least one session was blocked or failed, or the command itself failed. |
| `2` | `traces preview` only: the session would be blocked. |
| `130` | Cancelled with Ctrl-C. |

## Previewing what would be uploaded

```sh
traces preview 3f9c2a1e
```

`preview` prints the exact redacted JSON that `upload` would send, without uploading anything. It works offline and without signing in, so it's the best way to see what the redactor does with your sessions. The JSON goes to standard output and a summary (redaction counts, risk flags, blocked values) goes to standard error, so you can pipe the JSON on its own.

| Option | What it does |
| --- | --- |
| `-o`, `--out <file>` | Write the JSON to a file instead (readable only by you). |
| `--surrogates` | Show the training-ready form: placeholders replaced by realistic synthetic values, as in downloads. See [Synthetic replacements](REDACTION.md#synthetic-replacements). |
| `--agent`, `--no-ner`, `--strength` | As for `upload`. |

## Listing sessions

```sh
traces list                   # the 50 most recent sessions
traces list --agent codex     # only Codex sessions
traces list --limit 200 --json
```

Each row shows the agent, the first 8 characters of the session id (enough to pass to `upload` or `preview`), when it was last modified, its message and token counts, the model, its [state](#uploading-with-the-picker), the project and the title. With `--json`, you get the full session id, file path and size as well. If nothing is found, run `traces doctor` to see where the CLI looked.

## Downloading a collection

```sh
traces pull octocat/agent-debugging
```

`pull` builds a dataset export of a collection and downloads it as a zip. The collection can be `owner/name`, a collection URL, or an id. You need to be signed in, and for a private collection you need access to it.

| Option | What it does |
| --- | --- |
| `--format <canonical\|openai-chat>` | The [trace format](FORMAT.md) (`canonical`, the default) or Chat Completions-style records. |
| `--replacements <surrogates\|placeholders>` | `surrogates` (the default) replaces redacted values with synthetic ones. `placeholders` keeps the `[REDACTED_…]` text. |
| `-o`, `--out <file>` | Where to save it. The default is `traces-host-<owner>-<name>-<date>.zip` in the current folder. |

Exports from `pull` always include reasoning. Large collections can take a while to build; the CLI waits up to 15 minutes. What's inside the zip is described in [Collections and datasets](COLLECTIONS.md#whats-in-an-export).

## Updating the same trace

Sessions often keep going after you upload them. Upload the session again and the CLI updates the **same trace** as a new revision, instead of creating a duplicate:

- **A draft** is replaced by the new version.
- **A published trace** keeps its current version public. The new version waits for you on the [Drafts](/drafts) page under "Updates waiting for review", where you can **Publish update** or **Discard update**. With `--publish`, the new version goes live straight away.
- **The title** follows the session until you edit it on traces.host. After that, uploads keep your title.
- **Text you redacted by hand** on traces.host is redacted again in every later upload of that session, so you don't have to redo it.

The CLI keeps track of what it uploaded in `~/.local/state/traces/uploads.json`. If you delete that file, re-uploads still update the same trace, because the server recognizes the session.

## Prompts and confirmations

**The disclaimer.** Before your first upload, the CLI explains that redaction runs only on your machine and can miss things, that you are responsible for what you upload and publish, and that published traces are released under CC0. Accept it with `y`, or pass `--yes`. It's asked once per computer.

**The Terms.** Publishing (with `--publish`, or by choosing Publish in the picker) needs the current [Terms of Service](/terms) and [Disclaimer](/disclaimer) accepted, and the [Privacy notice](/privacy) read. If you haven't accepted the current version:

- In a terminal, the CLI links the three documents and asks `Accept the Terms and continue?`. If you say no, nothing is uploaded.
- With `--yes`, the CLI accepts them for you and says so.
- Without a terminal and without `--yes`, it stops before uploading. Run it in a terminal, pass `--yes`, or accept the Terms at [Settings → Account](/settings/account).

You're asked again whenever the Terms change. Private drafts never need the Terms check.

**The publish confirmation.** `traces upload --publish` asks `Publish N trace(s) publicly under CC0-1.0?` before uploading. `--yes` answers it.

## Redaction settings

Redaction settings live in `~/.config/traces/redact.toml`:

```toml
deny = ["Acme Corp", "project-falcon", "internal.acme.dev"]   # always redacted
allow = ["my-public-oss-name"]                                # never redacted
ner = true                  # run the local name detector
strength = "low"            # "low" or "high", see below
keep_project_name = false   # true keeps your project folder name instead of /workspace/project
```

| Key | Default | Meaning |
| --- | --- | --- |
| `deny` | empty | Words and phrases that are always redacted, wherever they appear. Put your employer, clients, product code names and internal domains here. |
| `allow` | empty | Exact values that are never redacted, such as your open-source project's name. |
| `ner` | `true` | Whether to run the local name detector. |
| `strength` | `"low"` | How thoroughly the name detector looks: `"low"` or `"high"`. |
| `keep_project_name` | `false` | Keep your project folder's name in paths: they become `/workspace/<folder-name>/…` instead of `/workspace/project/…` (other folders the session ran in: `/workspace/<their-name>/…` instead of `/workspace/project-2/…`). |

Each list holds up to 1000 entries of 1 to 200 characters. The file is strict: an unknown key is an error, which `traces doctor` reports.

You don't have to edit the file by hand:

```sh
traces config                          # show the file path and current settings
traces config get deny
traces config add deny "Acme Corp" "project-falcon"
traces config remove deny "project-falcon"
traces config set strength high
traces config set ner false
traces config edit                     # open the file in $VISUAL or $EDITOR
traces config path
```

`set` on `deny` or `allow` replaces the whole list. Values can be comma-separated. `true`/`false`, `yes`/`no` and `on`/`off` all work for `ner` and `keep_project_name`.

[Redaction](REDACTION.md) explains what the redactor detects with and without these settings.

### Redaction strength

The name detector uses machine-learning models (named-entity recognition, NER) to find names of people and other personal data in ordinary text, where fixed rules can't. It runs entirely on your computer. You choose how thoroughly it looks with `strength`:

| `strength` | Models | Download | Finds |
| --- | --- | --- | --- |
| `low` (default) | bert-base-NER | about 110 MB | Names of people, organizations and places |
| `high` | bert-base-NER and openai/privacy-filter | about 1.06 GB | Everything `low` finds, plus emails, phone numbers, street addresses, account numbers, private URLs, dates and secrets |

High strength runs both models over the same text and redacts everything either one finds. The large model (openai/privacy-filter) is slower and can use about 4 GB of memory while redacting.

**High strength needs both models.** If one of them isn't downloaded, or can't run on your computer, the run goes without NER and warns you. It doesn't fall back to the small model alone. Use `--strength low` for a run that only needs the small model.

Models are downloaded once, after asking, into `~/.cache/traces/models`, and checked against a pinned checksum. You're asked once for everything the strength still needs. A model you already have isn't downloaded again. Downloads resume if interrupted.

If you decline a download, the CLI stops asking for that strength. To be asked again, run `traces config set ner true`, set the strength again with `traces config set strength …`, or pass `--strength` on the command line.

Runs that can't ask (with `--yes` or `--json`, or without a terminal) never download a model unless you pass `--download-ner`. They run NER only if every model the strength needs is already downloaded, and otherwise redact without it and warn you. Without NER, names are only caught by your identity details and your deny list.

**Publishing needs NER.** A trace redacted without it (the models aren't downloaded, you declined the download, NER can't run on your computer, or it failed) can only be uploaded as a private draft, which you review on traces.host before publishing. `traces upload --publish` stops before uploading anything and says why. To publish anyway:

- pass `--download-ner` (or run the command in a terminal, which asks again even if you declined before), or
- pass `--no-ner`, or set `ner = false`, to publish without name detection on purpose.

A trace with more text than the name detector scans (about 2 MB, flagged `ner_budget_exceeded`) is held back the same way: the rest of the trace was checked by rules only. Upload it as a draft and review it, or pass `--allow-partial-ner` to publish it anyway. When you publish several sessions at once, a session held back for either reason is reported (`refused` in `--json`) and the others still upload; the command then exits with status 1.

The same rule applies in the picker (Publish is unavailable, with the reason) and in Traces Code (`/traces publish` asks what to do). Publishing a draft that was redacted without NER from the website asks you to confirm you checked it for names.

Older versions of the CLI had a `ner_model` setting instead. `ner_model = "small"` is read as `strength = "low"` and `ner_model = "large"` as `strength = "high"`. The next time the CLI saves the file, it writes `strength`.

## Checking your setup

```sh
traces doctor
```

`doctor` prints everything the CLI knows about your setup:

- **Versions** of the CLI, the redactor and the parsers, and your Node.js version.
- **Agents:** which ones were found, how many sessions each has, and where.
- **Claude Code retention:** a warning if transcripts are deleted after 30 days or less.
- **Paths:** where the config, state, cache and credentials live.
- **Redaction:** whether `redact.toml` is valid, your deny and allow lists, your strength, and which NER models are downloaded and used at that strength.
- **Server:** whether your CLI is new enough for the server, which login flow it uses, and whether you're signed in.

It exits with code 1 if your config is invalid or your CLI is too old, so it can gate a CI job.

## Global options and environment

These options work with every command:

| Option | Meaning |
| --- | --- |
| `--api <url>` | Use another traces.host server. Also `TRACES_API_URL`. The default is `https://traces.host`. Plain `http://` is accepted only for `localhost`, `*.localhost`, `127.0.0.0/8` and `[::1]`, so your token never crosses a network unencrypted. |
| `--debug` | Print debugging information to standard error. |
| `-v`, `--version` | Print the CLI version. |

The CLI also reads these environment variables:

| Variable | Meaning |
| --- | --- |
| `TRACES_TOKEN` | An API key to use instead of the stored login. |
| `TRACES_API_URL` | The server, as `--api`. |
| `TRACES_ALLOW_INSECURE_HTTP` | Set to `1` to allow a plain `http://` server that isn't on this machine. Your token is then sent unencrypted. |
| `TRACES_CONFIG_DIR` | Where `redact.toml` and the fallback credentials file live. Default `~/.config/traces` (or `$XDG_CONFIG_HOME/traces`). |
| `TRACES_STATE_DIR` | Where upload history lives. Default `~/.local/state/traces` (or `$XDG_STATE_HOME/traces`). |
| `TRACES_CACHE_DIR` | Where NER models and cached session summaries live. Default `~/.cache/traces` (or `$XDG_CACHE_HOME/traces`). |
| `TRACES_MAX_SESSION_MB` | The largest session file the CLI will read, in MB. Larger sessions fail with a clear error instead of running out of memory (`traces list` shows the error in place of the title); compressed Codex rollouts are read up to the limit, with a warning. The default, and the maximum, is about 512 MB, the most Node.js can hold as one string. |
| `NO_COLOR`, `FORCE_COLOR` | Turn colored output off or on. |

`XDG_*` variables are only used when they hold an absolute path.

## Version checks

Every request to traces.host carries the CLI and redactor versions. When the server stops accepting your version, usually after a redaction fix, commands fail with:

```text
This version of the traces CLI (0.2.2) is no longer accepted by traces.host.
Upgrade with `npm install -g @traces-host/cli@latest` or run `npx @traces-host/cli@latest`.
```

`npx @traces-host/cli@latest` always runs the newest version.

## Using traces from other tools

`traces rpc` lets another program drive the CLI: it reads JSON-RPC 2.0 requests on stdin and writes responses on stdout, one JSON object per line. Traces Code uses it for `/traces upload` and `/traces publish`. It is a machine interface, not something to type in a terminal.

Through it, a program can check the sign-in and start one, find a session, redact it, show you the redaction report and upload exactly what you reviewed. The rules are the same as in the picker:

- Redaction runs in the CLI, on your computer, with your `redact.toml` and NER models. Only a summary goes back to the calling program: the redacted title, the redaction counts and risk flags, and short redacted previews of anything that blocks the upload. The trace itself never does.
- Nothing uploads until you've accepted the disclaimer, and publishing needs the current Terms. The calling program must ask you; `--yes` doesn't apply.
- NER models download only when the calling program asks for it, after asking you.

`traces rpc` uses the same sign-in, settings, upload history and `--api` as the rest of the CLI. The protocol is defined in [`packages/cli-protocol`](https://github.com/traces-host/traces.host/tree/main/packages/cli-protocol); it needs CLI 0.3.0 or newer.

## Troubleshooting

**"No local sessions found."** Run `traces doctor` to see where the CLI looked. Check that the agent's override variable (see [Supported agents](#supported-agents)) points to the right place. For OpenCode or Traces Code, check that Node.js is 22.13 or newer.

**"… is ambiguous" or "… exists for several agents".** The prefix matches more than one session. Use more characters, or `agent:id`.

**"You're not logged in."** Run `traces login`, or set `TRACES_TOKEN` in CI.

**"Your login is missing, expired or was revoked."** Run `traces login` again. This happens after you revoke a key on the website.

**"BLOCKED: verification found N value(s) that survived redaction."** After redacting, the CLI checks the result again, and something that looks like a real secret was still there. The session was not uploaded. If the value is sensitive, add it to your deny list with `traces config add deny "<value>"` and try again. If you believe the redactor should have caught it, please report it as a redaction bug.

**"The interactive picker needs a terminal."** You ran `traces` from a script or a pipe. Use `traces list` to find sessions and `traces upload <session…> --yes` to upload them.

**"Not publishing …: … name detector … isn't downloaded".** Publishing needs the name detector. Pass `--download-ner`, upload a draft instead, or pass `--no-ner` to publish without it. See [Redaction strength](#redaction-strength).

**"Not publishing …: it has more text than name detection scans".** The session is longer than the name detector reads (about 2 MB of text), so the rest was checked by rules only. Upload it as a draft and check it for names on traces.host, or pass `--allow-partial-ner` to publish it anyway.

**"--publish needs --yes when not running interactively."** There's no terminal to ask for confirmation. Add `--yes` if you really mean to publish.

**"… invalid TOML" or "unknown key(s)".** Your `redact.toml` has a mistake. Fix it with `traces config edit`.

**`traces doctor` says "onnxruntime unavailable".** `onnxruntime-node` didn't install or can't load on this computer, so names aren't detected. Reinstall the CLI (with `ONNXRUNTIME_NODE_INSTALL=skip` if its NuGet download was what failed; see [The name detector's runtime](#the-name-detectors-runtime)), or pass `--no-ner` to publish without name detection.

**"Could not reach traces.host."** Check your network connection, or the `--api` URL if you set one.

**Anything else:** run the command again with `--debug` for details.
