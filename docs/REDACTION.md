# Redaction

Coding-agent sessions are full of things that must not be published: API keys, tokens, passwords, emails, names, home directories, internal hostnames, client names. traces.host redacts them **only on your machine, before upload**, and then shows you every redaction for review before anything becomes public. The server never redacts or re-scans what you upload.

> **Use at your own risk.** Redaction is automated. It is thorough, but it cannot be perfect. You are responsible for reviewing each draft before you publish it. See the [Disclaimer](/disclaimer).

## Where redaction happens

1. **CLI (local).** The full pipeline below runs on the canonical trace in the CLI. The raw session never leaves your machine. `traces preview <session>` prints exactly what would be uploaded.
2. **Verification (local).** The detectors run again on the redacted output. Any remaining high-confidence hit **blocks the upload** and is shown to you (fail closed).
3. **Upload.** The server validates the format and stores the trace exactly as the CLI redacted it, together with the CLI's redaction counts and risk flags. It does not run any detectors, so what the CLI misses stays in the trace until you redact it yourself. Uploads without a client redaction summary (anything not redacted by the traces CLI) are rejected.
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
| Names and PII (NER)      | A local named-entity model, downloaded once after asking, finds names in natural-language text. Pick it with `ner_model` or `--ner-model`: **small** (default, bert-base-NER, about 110 MB) finds person, organization and location names; **large** (openai/privacy-filter, about 950 MB, slower, can use about 4 GB of memory) also finds emails, phone numbers, addresses, account numbers, private URLs, dates and secrets. `--no-ner` or `ner = false` turns it off. |
| Metadata                 | Session, request and message ids are re-keyed; timestamps keep the day only (message times become offsets); git branch names are dropped.                                                                                                                                                                                                                          |

## Placeholders

Redacted values become typed placeholders such as `[REDACTED_EMAIL_1]`, `[REDACTED_SECRET_AWS_ACCESS_KEY_1]`, `[REDACTED_PERSON_2]`, `[REDACTED_HOST_1]` or `[REDACTED_MANUAL_1]`. The same value always gets the same placeholder within one trace (keyed by an HMAC with a per-trace random salt that is thrown away), so a conversation that mentions the same email ten times still reads coherently. Original values are never stored, logged or uploaded.

Alongside each new placeholder the redactor records a **shape**: a description of the value's format only, never its content. For example `+d (ddd) ddd-dddd` with country code `1` for a phone number, `first.last` at a company domain for an email, or "prefix `ghp_`, 40 characters, base62" for a token. Shapes are stored in `redaction.shapes` (see [Format](FORMAT.md#redaction)). They are built only from fixed vocabularies, character counts, layout masks and a public list of provider prefixes, and the server rejects anything else.

## Synthetic replacements

Downloads and dataset exports are **training-ready by default**: every placeholder is replaced by a realistic synthetic value, so the text reads like a real session. The draft page, the trace viewer and the stored trace keep the placeholders, so you always review exactly what was redacted. To get the placeholders in a download or export, choose "placeholders" (`replacements=placeholders` in the API, `traces pull --replacements placeholders`). To see the synthetic form locally before uploading, run `traces preview <session> --surrogates`.

Synthetic values are generated from the placeholder and its shape only. The generator never sees the original, so it cannot leak it. Wherever a reserved or fictional range exists, the values come from it, so they never belong to a real person or account:

| Redacted value                      | Becomes                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email                               | Same local-part style at a reserved domain: `example.com`/`.org`/`.net`, `*.example.com` for company domains                                               |
| Phone                               | Same layout. North America: `NXX-555-01xx`; UK: Ofcom drama numbers; Australia: `5550 xxxx`. Other countries: random digits in the same layout            |
| IP address                          | Documentation ranges `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`                                                                   |
| Card number, SSN, IBAN              | Public test card numbers of the same brand, SSNs that are never issued (`987-65-432x`, `666-…`), IBAN registry examples                                    |
| Name, organization, place, username | Invented from word lists, with the same casing and word count. Your own name, email and username share **one** synthetic persona (`Priya Natarajan`, `priya.natarajan@…`, `pnatarajan`) |
| Hostname, git owner/repo            | Invented names; internal suffixes such as `.internal` or `.corp` are kept                                                                                   |
| Secret, token, private key, JWT     | Same provider prefix (`ghp_`, `sk-ant-api03-`, `AKIA`…), length and alphabet, random characters; PEM blocks keep their type and line count. They authenticate nothing |
| Deny-list term or manual redaction  | An invented, pronounceable word with the same shape (or an email/URL/IP if the selection was one)                                                           |
| Whole redacted file                 | `<contents of .env omitted>`                                                                                                                                |

Within one trace, the same placeholder always becomes the same value. Each value is adapted to where it appears: hyphenated inside paths and identifiers, percent-encoded inside URLs, and on one line inside escaped strings. Values are deterministic per trace id, so an export built twice is identical, and two traces get different values. Each materialized trace lists its replacements (`redaction.surrogates.map` in canonical form, `surrogates.map` in OpenAI chat form), so you can locate, mask or revert them.

Limitations: traces uploaded by an older CLI have no shapes, so their replacements use per-type defaults (still from the ranges above). A first name alone may share the placeholder of the full name and is then rendered as the full synthetic name. Synthetic secrets look like real ones to secret scanners.

## Risk flags

Each trace carries risk flags that explain what deserves a closer look, for example "read .env", "names found by NER", "high entropy near 'token'", or "NER did not run". The CLI computes them and uploads them with the trace. High-severity flags are shown prominently on the draft page and in the CLI review screen.

## Configuring it

`~/.config/traces/redact.toml`:

```toml
deny = ["Acme Corp", "project-falcon", "internal.acme.dev"]
allow = ["my-public-oss-name"]
ner = true
ner_model = "small"   # or "large"
keep_project_name = false
```

Put your employer, clients, product code names and internal domains in `deny`. Use `allow` for public names that should stay (for example your open-source project). See the [CLI guide](CLI.md#redaction-settings).

## Limitations

- **Unusual secrets slip through.** Custom token formats, secrets split across lines or string concatenations, and encoded values (base64, hex dumps) can evade rules and entropy checks.
- **NER is imperfect.** It misses some names (especially unusual or non-Western ones and names inside code) and sometimes redacts ordinary words. It does not understand context. The large model catches more kinds of personal data than the small one, but neither is complete.
- **There is no second pass.** Redaction runs once, in the CLI. If NER is off or could not load, or the CLI is out of date, nothing on the server makes up for it.
- **Code is not a secret.** Proprietary source code, business logic, database schemas and internal APIs are kept unless they match a rule or your `deny` list.
- **Context leaks.** A trace can reveal who you are or what you work on without containing any single sensitive token (for example a distinctive bug in a known product).
- **Truncation is not redaction.** Tool output over 64 KB is truncated, but the first 64 KB is kept and redacted like everything else.
- **Published copies cannot be recalled.** Once someone downloads or exports a published trace, deleting it on traces.host does not delete their copy.

If you find a leak in a published trace — yours or anyone's — use **Report** on the trace (choose "Secret leak" or "PII leak"). Leak reports from trusted users hide the trace immediately while moderators review it.
