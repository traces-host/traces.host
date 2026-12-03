# Redaction

Coding-agent sessions are full of things that must never be published: API keys, passwords, emails, names, home directories, internal hostnames, client names. traces.host removes them **on your machine, before upload**, and then shows you every redaction so you can check the result before anything becomes public.

> **Use at your own risk.** Redaction is automated. It is thorough, but it can't be perfect. You are responsible for reviewing each draft before you publish it. See the [Disclaimer](/disclaimer).

## Where redaction happens

1. **In the CLI.** The `traces` CLI converts each session to the [trace format](FORMAT.md) and redacts it on your computer. The raw session never leaves your machine. Run `traces preview <session>` to see exactly what would be uploaded.
2. **A second check, still in the CLI.** After redacting, the CLI checks the result again. If anything that looks like a real secret, or any of your identity details, survived, the upload is **blocked** and the CLI shows you what it found. Nothing is sent.
3. **On the server.** The server checks that the upload is a valid trace with a redaction summary, then stores it as the CLI produced it. It runs no detectors of its own, so anything the CLI missed stays until you remove it. The one thing the server does add: text you redacted by hand on an earlier version of the trace is redacted again in every new upload of that session.
4. **By you.** The draft page highlights every placeholder and lists the CLI's risk flags. Select anything that was missed and click **Redact selection**. See [Reviewing and publishing](REVIEWING.md#redacting-what-was-missed).

Nothing is sent to a third party at any step. The name-detection models run locally.

## What is detected

The redactor looks at every string in the trace: prompts, replies, reasoning, tool arguments and tool output, in the main conversation and in subagents. In tool arguments that includes object keys (a path or an email used as a key is redacted like any value) and integers of 7 or more digits (see the card, phone and SSN notes below). All detectors run together, and where two matches overlap, the more specific one wins.

### Your identity

Before redacting, the CLI collects details that identify you, and removes them wherever they appear. These details are only used locally and are never uploaded.

- Your OS username, home directory and computer name.
- Your full name, from the OS account and from git (`user.name`).
- Your email address from git (`user.email`).
- The owners of your git remotes, and your GitHub username.
- Everything in your `deny` list.
- Under WSL (your home is a Linux one), the Windows home folders the session reached through `/mnt/c/Users/<name>/…`: that Windows user is you too, so its name is removed everywhere.

Paths are matched in the forms agents actually write them: different letter cases, JSON-escaped and URL-encoded, Windows and WSL forms, and the folder-name slugs that Claude Code and Pi use (like `-Users-name-project`). Names are matched with spaces, hyphens, underscores or dots, as "Last, First", and as their separate parts.

### Sensitive files and commands

When the agent reads a file that typically holds credentials, the **whole output** is replaced with `[REDACTED_FILE_CONTENT: <file>]`, rather than relying on spotting each secret inside it. The same happens when the agent writes to such a file. The list covers dozens of kinds of file, including:

- environment files (`.env`, `.env.local`, `.envrc`, `.dev.vars`), but not examples like `.env.example`;
- private keys and keystores (`id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.ppk`, `*.kdbx`);
- credentials for package managers, clouds and tools (`.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `.aws/credentials`, `.docker/config.json`, kubeconfig, `gh` and gcloud credentials, Terraform state and `*.tfvars`);
- the auth files of coding agents themselves (Claude Code, Codex, Gemini CLI, OpenCode, Pi);
- shell history, browser profile databases, keychains, password stores, and `/etc/shadow`.

Output of **commands that print secrets** is removed the same way, for example `env`, `printenv`, `history`, `gh auth token`, `gcloud auth print-access-token`, `aws configure get`, `kubectl get secret -o yaml`, `security find-generic-password`, and password-manager CLIs such as `op` and `bw`.

### Secrets

About 530 rules recognize credentials by their format. Most are ported from the open-source [betterleaks](https://github.com/betterleaks/betterleaks) rule pack (MIT), plus rules of our own. They cover:

- cloud keys (AWS, Google Cloud, Azure and others) and LLM provider keys (Anthropic, OpenAI and others);
- GitHub, GitLab, npm and PyPI tokens; Stripe, Slack, Twilio and SendGrid keys; JWTs;
- PEM, SSH, PuTTY and other private key blocks;
- database URLs with passwords, `user:password@` in any URL, and signatures in presigned URLs;
- `Authorization` and `Cookie` headers, and `SECRET=…`-style assignments in `.env` syntax.

Values that only look like secrets are left alone: `true`, `null`, `$VARIABLES`, `${{ secrets.X }}` and other template references, and obvious placeholders like `your-api-key` or `changeme`.

### Random-looking tokens

Secrets without a known format are caught by how random they look (their entropy). A long, mixed string of letters, digits and symbols is redacted. The bar is lower next to words like `token`, `secret` or `password` on the same line. UUIDs, lockfile integrity hashes, Docker image digests, Go module sums, data URIs and asset file hashes are recognized and kept.

Plain hexadecimal strings look less random, so they get their own rule: 32 or 48+ hex characters standing as a value (after `=`, `:`, `Bearer` or an opening quote, as in `?key=…` or `X-Api: …`) are redacted, unless the line just before names a hash or an id (`sha`, `md5`, `hash`, `digest`, `checksum`, `commit`, `etag`, `integrity`, `object`, `uuid`, `guid`, `id`, `requestId`). 40-character hex strings are left to the git SHA rule.

### Personal data

| Detector | Notes |
| --- | --- |
| Emails | Except reserved example domains and bot `noreply` addresses. |
| Phone numbers | Except fictional ranges like 555-01xx. An integer in tool arguments (a JSON number) counts only when its argument's name says phone, mobile, fax and the like: four in ten 10-digit numbers are valid phone numbers. |
| IP addresses | Public addresses only. Private, loopback, link-local and documentation ranges, and well-known public DNS resolvers like 8.8.8.8 and 1.1.1.1, are kept. |
| MAC addresses | |
| Credit card numbers | Checked with the Luhn algorithm and the card brand, also as integers in tool arguments. Public test numbers are kept. |
| US Social Security numbers | As an integer in tool arguments, only when its argument's name says SSN or tax id. |
| IBANs | Checksum-verified. Official example IBANs are kept. |
| GPS coordinates | |
| Street addresses | |
| Names in git output | `Author:` and `Commit:` lines and trailers like `Co-authored-by:` and `Signed-off-by:`, anywhere. In the output of git commands, also `git blame`, `git shortlog` and `user.name=` lines. Bots, `noreply` addresses and Claude co-authors are kept. |
| Names in structured tool output | In tool output and tool arguments: a value under a name-like key in JSON (also JSON-escaped, Python dicts and JS object literals), YAML (`author: …`), TOML and `.env`-style lines (`authors = […]`), Python keyword arguments (`name="…"`) and SQL `INSERT INTO t (cols) VALUES (…)` rows, like `name`, `full_name`, `firstName`, `author`, `assignee`, `customer`, `reporter`, `contact`, `user` or `<something>_name`, and the cells of a name-like column in `psql`, MySQL, Markdown, CSV and TSV tables. The value must look like a person's name: two to four capitalised words (initials and particles like `van` allowed), or one capitalised word under a key such as `first_name`, `last_name` or `author`. Under a key that only ever holds a person (`full_name`, `first_name`, `cardholder_name`, `FIRSTNAME`, …) the words may also be in capitals or lowercase; under other keys such a value needs two words that are each a known name or no common English word. CI job names (`Build And Test`), roles (`Admin`), plans (`Pro Plan`), organisations (`OpenJS Foundation`), common phrases (`Hello World`, `San Francisco`, `Material Icons`), package and technology names are kept. A name of two or more words found this way is also replaced everywhere else in the trace, in any letter case and across line breaks, written as found and as "Last, First", when its key only ever holds a person or none of its words is a common English word that isn't also a name. A first and last name from the same object or row are replaced everywhere as "First Last", "Last, First" and "Last First", and a surname on its own (four letters or more, not a common word) too. Handles (`login`, `username` values like `octocat`) are kept. |

### Paths and infrastructure

- **Your project folder** becomes `/workspace/project`. Set `keep_project_name = true` to keep the folder's name (`/workspace/<name>`).
- **Other folders the session ran in**, such as a git worktree outside the project (`~/.t3/worktrees/<repo>/…`) or a checkout under `/srv`, become `/workspace/project-2`, `/workspace/project-3`… (with `keep_project_name`, `/workspace/<name>`, numbered if two share a name). Claude Code, Codex and Pi record these; folders inside the project or inside another such folder stay part of it.
- **Server and mount folders**: the first folder under `/srv`, `/opt`, `/data`, `/mnt`, `/media`, `/Volumes` and `/var/www` often names a client, company or person (`/srv/clientco/app`), so it's replaced (`/srv/[REDACTED_PATH_1]/app`), unless it names software or a convention (`/opt/homebrew`, `/var/www/html`, `/mnt/c`, `/Volumes/Macintosh HD`, …; the list is `PUBLIC_ROOT_SEGMENTS` in `packages/redact/src/detect/paths.ts`).
- **Home directories**, yours or anyone else's, become `~`: `/Users/<name>`, `/home/<name>`, and Windows homes in every form (`C:\Users\<name>`, WSL `/mnt/c/Users/<name>`, Git Bash `/c/Users/<name>`, Cygwin `/cygdrive/c/Users/<name>`) and WSL homes seen from Windows (`\\wsl$\<distro>\home\<name>`, `\\wsl.localhost\…`), including folder names with spaces (`C:\Users\Jane Doe\…`): up to four words when a separator, a closing quote or a prompt's `>` follows (`PS C:\Users\Jane Doe>`), one more word at the end of a line or before `,;:.`, and capitalised words after a capitalised name in a sentence (`C:\Users\Jane Doe and then …`). `Public`, `Default` and `All Users` are kept.
- **Internal hostnames** under `.local`, `.internal`, `.corp`, `.lan`, `.intranet`, `.home.arpa` and similar private suffixes are replaced. So is the domain of your own email address, if it isn't a public mail provider.
- **Git remotes**: the owner and repository name become `GIT_OWNER` and `GIT_REPO` placeholders, and a private git host is replaced too.
- **Commit SHAs** become consistent fake SHAs of the same length, so a conversation that mentions a commit twice still refers to the same (fake) commit.

### Names (NER)

Rules can't recognize a person's name in a sentence. For that, the CLI runs a named-entity recognition (NER) model on your computer. It reads natural-language text: prompts, replies, reasoning, and comments inside code. Whatever is left of its budget (about 2 MB of text per trace) then goes to prose-like lines in tool output, such as an issue's description or an email body; code, tables, JSON, base64 and long hex or number runs are skipped. How thoroughly it looks is set with `strength`:

| Strength | Models | Size | Finds |
| --- | --- | --- | --- |
| `low` (default) | bert-base-NER | about 110 MB | Names of people, organizations and places |
| `high` | bert-base-NER and openai/privacy-filter | about 1.06 GB | Everything `low` finds, plus emails, phone numbers, street addresses, account numbers, private URLs, dates and secrets |

High strength runs both models and redacts what either one finds. It needs both downloaded, and without them the run goes without NER rather than falling back to the small model. The large model is slower and can use about 4 GB of memory. Turn NER off with `ner = false` or `--no-ner`; you then rely on your identity details and deny list for names. See [Redaction strength](CLI.md#redaction-strength) for downloading and switching.

### Metadata

- Session, request and message ids are not kept. Tool call ids become `call_1`, `call_2`…, and subagent ids `agent_1`, `agent_2`…
- Timestamps keep only the day the session started. Message times become offsets from the start.
- The agent's version is kept only when it looks like a version number (`2.3.1`, `0.46.0-alpha.3`), and an image's media type only in `image/png` form; anything else becomes empty. A kept version is scanned like any other text.
- Model ids lose account parts: a fine-tune `ft:gpt-4o-mini:<org>:<name>:<id>` becomes `ft:gpt-4o-mini`, a Bedrock ARN keeps only the model or profile after the last `/`, and cloud resource names (`projects/<project>/…/models/<model>`, `accounts/<account>/models/<model>`) keep only the model. Fireworks' public `accounts/fireworks/models/…` ids are kept as written. What's left is scanned like any other text, so a model name you chose yourself is redacted only if a detector or your deny list matches it.
- Tool names are only checked against your identity details and deny list, with one exception: in an MCP tool name `mcp__<server>__<tool>`, the server name is replaced (`mcp__[REDACTED_MCP_SERVER_1]__query`) unless it's a public server such as `github`, `playwright`, `context7`, `filesystem`, `linear`, `sentry`, `slack`, `notion`, `ref`, `shadcn`, `serena` or `posthog`, also with an `-mcp` or `mcp-server-` affix (the full list is `PUBLIC_MCP_SERVERS` in `packages/redact/src/detect/names.ts`). claude.ai connectors of those servers (`claude_ai_Slack`) and Claude Code plugin servers whose plugin and server are both public (`plugin_playwright_playwright`) are kept too. A replaced server name is also replaced, with the same placeholder and in any letter case, wherever else it appears in the trace: in arguments, tool output and replies, spelled with `-` or `_`, a claude.ai connector's own name (`Megabank Ledger`), and a plugin's distinctive words (`quillfeather` in `plugin_quillfeather_tools`). It is also replaced spelled with spaces or run together (`Megabank Internal`, `MegabankInternal`). A server name made only of common English, technical, tool or generic words (`notes`, `postgres-local`, `ledger`) is replaced in the tool name only, so "the ledger" in code and prose stays. OpenCode names MCP tools without a prefix, so there the server name can't be told apart and only your identity details and deny list apply; add a private server's name to your deny list.
- The title is redacted like any other text. A title the CLI makes from the first prompt is made again from the redacted prompt, so it never ends in the cut-off half of a secret or an email; a title the agent or you set is redacted in full before it's shortened (to 300 characters, at a word boundary; a last word that doesn't fit is dropped whole, never cut).
- Git branch names are never read into the trace. (A branch name you typed in a prompt is just text, and is redacted only if a detector matches it.)

## Placeholders

Every redacted value is replaced by a typed placeholder:

```text
[REDACTED_EMAIL_1]   [REDACTED_PERSON_2]   [REDACTED_SECRET_AWS_ACCESS_KEY_1]
[REDACTED_HOST_1]    [REDACTED_GIT_OWNER_1]   [REDACTED_MANUAL_1]
[REDACTED_FILE_CONTENT: .env]
```

The name says what kind of value was there. The number tells values of the same kind apart: within one trace, the same value always gets the same placeholder, and different values get different numbers. A conversation that mentions the same email ten times still reads coherently, and you can tell that `[REDACTED_PERSON_1]` and `[REDACTED_PERSON_2]` are two different people.

The mapping from values to placeholders exists only in memory while the CLI redacts. Original values are never stored, logged or uploaded.

Only placeholders the redactor created are skipped when it scans. Text that merely looks like one, such as `[REDACTED_NOTE: /Users/ann/acme]` typed into a prompt or printed by a tool, is scanned like any other text, so whatever it contains is still redacted.

### Shapes

For each placeholder, the redactor also records a **shape**: a description of the value's format, never its content. For example: a phone number with country code 1 laid out as `+d (ddd) ddd-dddd`; an email in `first.last` style at an organization's domain; a token with the prefix `ghp_`, 40 characters long, made of letters and digits.

Shapes are built only from fixed lists of categories, character counts, digit layouts and a public list of provider prefixes. The server rejects an upload whose shapes contain anything else. They're stored in the trace's `redaction.shapes` (see [Trace format](FORMAT.md#redaction)) and used to generate realistic replacements.

## Synthetic replacements

Placeholders are good for reviewing, but they make text read unnaturally, which matters when traces are used for training. So downloads and dataset exports are **training-ready by default**: each placeholder is replaced with a realistic synthetic value of the same shape.

- The draft page, the trace viewer and the stored trace always keep the placeholders, so you review exactly what was redacted.
- To download with placeholders, choose "placeholders" (`replacements=placeholders` in the API, `traces pull --replacements placeholders`).
- To see the synthetic form locally before uploading, run `traces preview <session> --surrogates`.

Synthetic values are generated from the placeholder and its shape only. The generator never sees the original value, so it can't leak it. Where a reserved or fictional range exists, values come from it:

| Redacted value | Becomes |
| --- | --- |
| Email | The same style of address at a reserved domain, such as `example.com`, or `<word>.example.com` for an organization's domain. |
| Phone | The same layout. North American numbers use `555-01xx`, UK numbers use Ofcom's drama ranges, Australian numbers use `5550 xxxx`. Other countries get random digits in the same layout. |
| IP address | The documentation ranges `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` and `2001:db8::/32`. |
| Card number | A public test card number of the same brand. |
| Social Security number | A number that is never issued (`987-65-432x`, or `666-…`). |
| IBAN | An official example IBAN when one exists for the country, otherwise a random number with a valid checksum. |
| Person | A realistic name from common first- and last-name lists, with the same casing and number of words. |
| Organization, place, username | Invented names with the same casing and number of words. |
| You | Your own name, email and username share one synthetic persona (for example `Priya Natarajan`, `priya.natarajan@example.com`, `pnatarajan`), picked per trace. |
| Hostname, git owner or repo | Invented names. Internal suffixes such as `.internal` are kept; public hosts end in `.example.com`. |
| Street address, coordinates, MAC address | A plausible random address, random coordinates, a random locally-administered MAC address. |
| Secret, token, private key | The same provider prefix (`ghp_`, `sk-ant-api03-`, `AKIA`…), length and alphabet, with random characters. JWTs become a fresh, well-formed token; PEM blocks keep their type. None of them authenticate anything. |
| Deny-list term or manual redaction | A value of the same kind if the text was recognizable (an email, a phone number, a token…), otherwise an invented, pronounceable word of the same shape. |
| Whole redacted file | `<contents of .env omitted>` |

Within one trace, the same placeholder always becomes the same value. Values are adapted to where they appear: hyphenated inside identifiers, percent-encoded inside URL query strings, kept on one line inside escaped strings. Generation is deterministic per trace, so building the same export twice gives the same file, while two different traces get different values.

Every downloaded or exported trace lists its replacements, in `redaction.surrogates.map` (canonical format) or `surrogates.map` (OpenAI chat format), so you can find, mask or revert them.

**Limitations.** Traces uploaded by older CLIs have no shapes, so their replacements use a default form for each type. A first name alone may share a placeholder with the full name, and is then rendered as the full synthetic name. Synthetic secrets look real to secret scanners, so expect scanners to flag them.

## Risk flags

Alongside the redacted trace, the CLI uploads risk flags: notes about what deserves a closer look before you publish. You see them in the CLI's review screen and on the draft page. High-severity flags are also shown in a banner.

| Flag | Severity | Raised when |
| --- | --- | --- |
| `read_sensitive_file` | high | Output of a sensitive file or command was removed. |
| `many_secrets` | high | 10 or more secrets were redacted. |
| `private_key` | high | A private key block was redacted. |
| `verification_failed` | high | Something that looks like a secret, one of your identity details, or a home-directory path survived redaction. The upload is blocked. |
| `ner_not_run` | high | NER didn't run (its model isn't downloaded, you declined the download, or it can't run on your computer), so names of people and organizations may remain. The trace can only be uploaded as a draft, and publishing it on the website asks you to confirm you checked it for names. |
| `ner_failed` | high | The NER model failed while redacting. Treated like `ner_not_run`. |
| `ner_budget_exceeded` | high | The trace had more text than NER scans (about 2 MB), so some prompts, replies or comments were checked by rules only. Publishing it from the CLI needs `--allow-partial-ner` (in Traces Code, `/traces publish` asks); drafts upload as usual, and publishing one on the website asks you to confirm you checked it for names. Prose in tool output that doesn't fit isn't counted. |
| `secrets_found` | warn | 1 to 9 secrets were redacted. |
| `high_entropy_near_keyword` | warn | A random-looking value next to a word like "token" was redacted. |
| `ner_persons` | warn | NER found names of people. |
| `identity_hints_missing` | warn | The CLI couldn't collect your identity details, so usernames and paths may be missed. |
| `ner_disabled` | info | You turned NER off (`--no-ner` or `ner = false`), so names of people and organizations may remain. |
| `deny_terms` | info | Terms from your deny list were redacted. |
| `tool_results_truncated` | info | Some tool output was longer than 64 KB and was cut. |

## Configuring it

Your settings live in `~/.config/traces/redact.toml`:

```toml
deny = ["Acme Corp", "project-falcon", "internal.acme.dev"]
allow = ["my-public-oss-name"]
ner = true
strength = "low"   # or "high"
keep_project_name = false
```

**Put your employer, clients, product code names and internal domains in `deny`.** This is the single most useful thing you can do: the redactor can't know that "Falcon" is a secret project, but it will remove it everywhere once it's on the list. Use `allow` for exact values that should stay, such as the name of your open-source project.

Change settings with `traces config`, for example `traces config add deny "Acme Corp"`. See [Redaction settings](CLI.md#redaction-settings).

## Limitations

- **Unusual secrets slip through.** Custom token formats, secrets split across lines or built by string concatenation, and encoded values (base64, hex dumps) can evade the rules and the randomness check.
- **NER is imperfect.** It misses some names, especially unusual ones and names inside code, and sometimes redacts ordinary words. In tool output it reads only prose-like lines, and only with the budget left after prompts, replies and comments; names in structured output rely on the name-like keys and columns above, so a name in an unlabelled field, or a lowercase or all-caps name under a key that can hold other things than people, can remain. A first name on its own is only replaced where it was found.
- **The final check looks for known things only.** Two checks can block an upload. One re-runs the detectors and blocks on high-confidence secrets with known formats, on your identity details and on an MCP server name that isn't public in a tool name. The other is independent of the detectors: it searches every string, argument key and number of the trace, as plain text, for your home directory, project folder (and the other folders the session ran in), username (4+ characters; shorter or very common ones only inside `/Users/<name>` and `/home/<name>`), emails, full name, git owners, GitHub username and deny-list terms, and for any home-directory path like `/home/<name>/`, `C:\Users\<name>` (also before a prompt's `>` or at the end of a line) or `/mnt/c/Users/<name>/` left behind. Names of other people, random-looking tokens and other personal data never block an upload; they rely on the first pass and your review.
- **NER reads about 2 MB of text per trace.** Text beyond that is checked by rules, your identity details and your deny list only. The CLI won't publish such a trace unless you pass `--allow-partial-ner`; review the draft for names first.
- **There is no server-side safety net.** Redaction runs once, in the CLI. If NER is off or failed to load, or your CLI is out of date, nothing on the server makes up for it.
- **The server can't prove a trace was redacted.** traces.host accepts uploads only from the traces CLI, refuses CLIs and redactor versions below its minimum, and checks the redactor version recorded inside each trace. All of that is reported by the client: a modified client can skip redaction entirely and still claim a current version, and the server can't tell.
- **Code is not treated as secret.** Proprietary source code, business logic, database schemas and internal APIs are kept unless they match a rule or your deny list.
- **Context can identify you.** A trace can reveal who you are or what you work on without containing any single sensitive value, for example through a distinctive bug in a known product.
- **Truncation is not redaction.** Tool output longer than 64 KB is cut, but the first 64 KB is kept and redacted like everything else. Tool arguments, such as the content of a large file write, are not truncated.
- **Published copies can't be recalled.** Once someone downloads or exports a published trace, deleting it on traces.host doesn't delete their copy.

If you find a leak in a published trace, yours or anyone else's, use **Report** on the trace and choose "Secret leak" or "PII leak". You don't need an account to report. Leak reports from the trace's owner or established users hide the trace immediately while moderators review it; other leak reports go to the top of the moderators' queue.
