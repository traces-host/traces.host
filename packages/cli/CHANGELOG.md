# Changelog: @traces-host/cli

User-visible changes to the `traces` CLI. Feature PRs add a line under **Unreleased**; the
release PR moves it into a dated version section (see [AGENTS.md](../../AGENTS.md#5-versions-and-releases)).

## Unreleased

## 0.4.0 - 2026-12-03

- `THIRD_PARTY_NOTICES.md` lists every workspace package bundled into the CLI (`sdk` and
  `cli-protocol` were missing).
- A rejected login now says to run `traces login` again, or, when `TRACES_TOKEN` is set, to
  replace that key (`traces login` can't override it). API keys from `traces login` now expire
  (90 days unless the server says otherwise).
- Published from GitHub Actions with npm provenance (trusted publishing), so npm shows which commit and
  workflow built each release.
- **Breaking for scripts:** `upload --publish --yes` now requires the name-detection model, or `--no-ner` to publish without it. Publishing a trace redacted without name detection (models not downloaded, download declined, NER unavailable or failed) is refused before anything is uploaded; drafts still upload. New `--download-ner` downloads missing models without a prompt, also under `--yes`, and interactive `--publish` runs ask again even after an earlier decline. The picker disables Publish with the reason, and `traces rpc` answers such an upload with the new `nerRequired` error.
- A trace redacted without name detection is flagged `ner_not_run` (high) instead of `ner_disabled` (info), which now means you turned NER off on purpose. `ner_failed` is high.
- Session files larger than `TRACES_MAX_SESSION_MB` (default and maximum about 512 MB, the most Node.js can hold as one string) fail with a clear error instead of crashing; compressed Codex rollouts are read up to the limit with a warning.
- Re-uploading a session after changing `deny`, `allow`, `keep_project_name`, `ner` or `strength` (or after a redactor or identity change) uploads it again instead of skipping it as unchanged. Every session uploaded by an earlier CLI uploads once more the next time you upload it.
- `--api` and `TRACES_API_URL` accept plain `http://` only for `localhost`, `*.localhost`, `127.0.0.0/8` and `[::1]`, so your token is never sent unencrypted; set `TRACES_ALLOW_INSECURE_HTTP=1` to override.
- Redaction (`redact@0.3.0`): object keys in tool arguments are redacted and checked like
  values, and integer arguments of 7+ digits are checked for card numbers (and, when the
  argument's name says so, phone and Social Security numbers).
- Redaction: text shaped like a placeholder (`[REDACTED_X: …]`) no longer hides what's inside
  it; only placeholders the redactor created are skipped.
- Redaction: the check before upload also blocks when your identity details (home directory,
  project folder, username, emails, name, git owners, deny-list terms) or anyone's home path
  survive anywhere in the trace, using a plain-text search independent of the detectors.
- Redaction: names in git output (`Author:` lines, `Co-authored-by:` and other trailers,
  `git blame`, `git shortlog`, `user.name=`) are redacted.
- Redaction: the agent version recorded in a trace is kept only when it looks like a version
  number (and is scanned); image media types only as `type/subtype`.
- Redaction: model ids lose their account parts (fine-tune org and suffix, Bedrock ARN
  account, cloud project) and are scanned in full; MCP server names in tool names are redacted
  unless the server is a public one (`github`, `playwright`, `linear`, …).
- Redaction: every folder a session ran in is rewritten, not only the first: a worktree
  outside the project becomes `/workspace/project-2` and so on. The first folder under `/srv`,
  `/opt`, `/data`, `/mnt`, `/media`, `/Volumes` and `/var/www` is redacted unless it names
  software or a convention (`/opt/homebrew`, `/var/www/html`).
- Redaction: bare hexadecimal API keys (32 or 48+ characters after `=`, `:`, `Bearer` or a
  quote) are redacted unless the line names a hash or an id.
- Redaction: names of people in tool output are redacted: values under name-like JSON keys
  (`name`, `author`, `assignee`, `customer`, `first_name`, …) and name-like columns of `psql`,
  MySQL, Markdown, CSV and TSV tables, when the value looks like a person's name; such a name is
  then redacted everywhere in the trace. Name detection (NER) also reads prose in tool output
  with whatever is left of its budget.
- Redaction: a private MCP server's name is redacted everywhere in the trace (arguments, tool
  output, replies), not only in tool names, with the same placeholder.
- Redaction: Windows home folders are redacted in their WSL (`/mnt/c/Users/<name>`) and Git
  Bash (`/c/Users/<name>`) forms and with spaces in the folder name (`C:\Users\Jane Doe`), and
  the check before upload blocks on them. Under WSL, the Windows user name the session reached
  is redacted everywhere too.
- Redaction: a title made from the first prompt is made again from the redacted prompt, and a
  title set by the agent or with `--title` is redacted before it's shortened, so a secret or an
  email cut off at the title's length can't survive. Titles are shortened at a word boundary.
- **Breaking for scripts:** long sessions, with more than about 2 MB of prompts, replies,
  reasoning and code comments (more than name detection scans; `ner_budget_exceeded`, now high
  severity), are no longer published by `upload --publish` (or `--publish --yes`) unless you
  pass the new `--allow-partial-ner`. Drafts still upload. `traces rpc` reports it as
  `nerRequired` with `nerStatus: "partial"`, `prepare` returns `ner.partial` and accepts
  `allowPartialNer`.
- `upload --publish` with several sessions no longer stops at the first session that needs name
  detection: that session is reported as `refused` and the others upload (exit status 1).
- Gemini CLI: every directory added to the workspace is redacted as one of your folders, not only
  the first. Claude Code: subagent transcripts and saved tool outputs respect
  `TRACES_MAX_SESSION_MB` (an oversized saved output keeps its preview, with a warning).
- `traces list` (and the picker) no longer read a Claude Code or Pi session above
  `TRACES_MAX_SESSION_MB` in full to summarize it: the row shows the size error instead. A Claude
  Code subagent metadata file above the limit is skipped with a warning. OpenCode's older JSON
  storage files and Gemini CLI's `.project_root` file respect the limit too.
- Redaction: a Windows home folder with a space in its name is redacted whole where nothing
  follows the name, as in a PowerShell or `cmd` prompt (`PS C:\Users\Jane Doe>`), Git Bash's
  `pwd` output, or a sentence (`C:\Users\Jane Doe, and …`). Cygwin (`/cygdrive/c/Users/<name>`)
  and WSL network paths (`\\wsl$\<distro>\home\<name>`, `\\wsl.localhost\…`) are home folders too.
- Redaction: many more public MCP servers keep their names (`ref`, `context`, `browser`,
  `magic`, `shadcn`, `serena`, `xcodebuild`, `mermaid`, `semgrep`, `snyk`, `unity`, `blender`,
  `posthog`, …), and a private server named with a plain word is redacted in the tool name only,
  no longer everywhere in the trace ("the context window" stays). A private server's name is
  also redacted spelled with spaces or run together (`Megabank Internal`, `MegabankInternal`).
- Redaction: names under keys that only hold a person (`full_name`, `cardholder_name`,
  `first_name`, `FIRSTNAME`, …) are redacted in capitals or lowercase too, and in YAML
  (`author: …`), TOML (`authors = […]`), Python keyword arguments (`name="…"`) and SQL `INSERT`
  rows. A first and last name read together, and a surname, are redacted everywhere else in
  the trace in any case, order ("Last, First") or line break. Common phrases under a `name` key
  (`Hello World`, `San Francisco`, `Material Icons`) are no longer taken for people.
- Titles: a title's last word that doesn't fit is dropped whole, however long, never cut.

## 0.3.0

- `traces rpc`: the CLI over JSON-RPC on stdin/stdout, for other programs (Traces Code uses it).
- The CLI's core moved into the bundled `@traces-host/sdk` package.
- Redaction strength (`standard` or `strong`) replaces the NER model setting.

## 0.2.2 and earlier

Not recorded here; see the git history of `packages/cli`.
