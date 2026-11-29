# Redaction

Coding-agent sessions are full of things that must not be published: API keys, tokens, passwords, emails, names, home directories, internal hostnames, client names. traces.host redacts them **on your machine, before upload**, runs a second pass on the server, and then shows you every redaction for review before anything becomes public.

> **Use at your own risk.** Redaction is automated. It is thorough, but it cannot be perfect. You are responsible for reviewing each draft before you publish it. See the [Disclaimer](/disclaimer).

## Where redaction happens

1. **CLI (local).** The full pipeline below runs on the canonical trace in the CLI. The raw session never leaves your machine. `traces preview <session>` prints exactly what would be uploaded.
2. **Verification (local).** The detectors run again on the redacted output. Any remaining high-confidence hit **blocks the upload** and is shown to you (fail closed).
3. **Server pass.** After upload, the server re-runs the secret, PII and entropy detectors (and, when enabled on the worker, a larger NER model) and redacts anything new. If it finds new high-severity items (secrets, private keys, credentials in URLs, card numbers, SSNs, IBANs), the trace stays a private draft even if you asked to publish it, and a published trace that you re-uploaded goes back to draft. If a final verification still finds unredacted items, the trace is **blocked**: it is quarantined and cannot be published until a moderator clears it (or you delete it and upload again with an updated CLI).
4. **You.** The draft review page highlights every placeholder, lists the risk flags, and lets you select any text and **Redact selection**. Manual redactions replace every exact occurrence in the trace (messages, tool input and output, subagents) and save a new revision; older revisions are deleted.

## What is detected

| Step                     | What it does                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity hints           | Collected locally and never uploaded: OS username, home directory, hostname, full name, git name/email, git remote owners, your GitHub username, and your `deny` list. Each is matched in every encoding it appears in (case variants, path slugs like `-Users-name-`, JSON-escaped and URL-encoded paths, Windows paths, `~name`).                                |
| Sensitive files          | If a tool reads or prints a sensitive file (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `.aws/credentials`, `.docker/config.json`, kubeconfig, shell history, browser databases, keychains, `credentials.json`, service-account JSON), the whole result becomes `[REDACTED_FILE_CONTENT: <file>]`.                       |
| Secret rules             | A rule pack ported from betterleaks (MIT) plus our own rules: cloud keys, LLM provider keys, GitHub/GitLab tokens, Stripe, Slack, Twilio, SendGrid, npm/PyPI tokens, JWTs, PEM and SSH private keys, database URLs with credentials, `user:pass@` URLs, `Authorization`/`Cookie` headers, presigned URL signatures, `.env`-style `SECRET=…` assignments, and more. |
| Entropy                  | Long random-looking tokens (base64, hex, alphanumeric), with a lower threshold next to words like `token` or `secret`. Known non-secrets (UUIDs, lockfile integrity hashes) are allowed.                                                                                                                                                                           |
| PII                      | Emails, phone numbers, public IP addresses (loopback and private ranges kept), MAC addresses, credit cards (Luhn-checked), SSNs, IBANs, GPS coordinates, street addresses.                                                                                                                                                                                         |
| Paths and infrastructure | Your project root becomes `/workspace/project` (set `keep_project_name = true` to keep it), other home paths become `~/…`, usernames are removed from paths, internal hostnames and domains are replaced, git remote URLs become placeholders, and commit SHAs become consistent fake SHAs.                                                                        |
| Names (NER)              | A local named-entity model (BERT NER, about 108 MB, downloaded once after asking) finds person, organization and location names in natural-language text. `--no-ner` or `ner = false` turns it off.                                                                                                                                                                |
| Metadata                 | Session, request and message ids are re-keyed; timestamps keep the day only (message times become offsets); git branch names are dropped.                                                                                                                                                                                                                          |

## Placeholders

Redacted values become typed placeholders such as `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_1]`, `[REDACTED_PERSON_2]`, `[REDACTED_HOST_1]` or `[REDACTED_MANUAL_1]`. The same value always gets the same placeholder within one trace (keyed by an HMAC with a per-trace random salt that is thrown away), so a conversation that mentions the same email ten times still reads coherently. Original values are never stored, logged or uploaded.

## Risk flags

Each trace carries risk flags that explain what deserves a closer look, for example "read .env", "names found by NER", "high entropy near 'token'", or "server found new secrets". High-severity flags are shown prominently on the draft page and in the CLI review screen.

## Configuring it

`~/.config/traces/redact.toml`:

```toml
deny = ["Acme Corp", "project-falcon", "internal.acme.dev"]
allow = ["my-public-oss-name"]
ner = true
keep_project_name = false
```

Put your employer, clients, product code names and internal domains in `deny`. Use `allow` for public names that should stay (for example your open-source project). See the [CLI guide](CLI.md#redaction-settings).

## Limitations

- **Unusual secrets slip through.** Custom token formats, secrets split across lines or string concatenations, and encoded values (base64, hex dumps) can evade rules and entropy checks.
- **NER is imperfect.** It misses some names (especially unusual or non-Western ones and names inside code) and sometimes redacts ordinary words. It does not understand context.
- **Code is not a secret.** Proprietary source code, business logic, database schemas and internal APIs are kept unless they match a rule or your `deny` list.
- **Context leaks.** A trace can reveal who you are or what you work on without containing any single sensitive token (for example a distinctive bug in a known product).
- **Truncation is not redaction.** Tool output over 64 KB is truncated, but the first 64 KB is kept and redacted like everything else.
- **Published copies cannot be recalled.** Once someone downloads or exports a published trace, deleting it on traces.host does not delete their copy.

If you find a leak in a published trace — yours or anyone's — use **Report** on the trace (choose "Secret leak" or "PII leak"). Leak reports from trusted users hide the trace immediately while moderators review it.
