# Security policy

## Reporting a vulnerability

Report security problems in traces.host privately, through GitHub's private vulnerability
reporting:

**<https://github.com/traces-host/traces.host/security/advisories/new>**

(or **Security → Report a vulnerability** on the repository page). Only the maintainers can see
what you send there.

**Never open a public issue, pull request or discussion about a vulnerability.** Issues are public,
and so is everything in them.

When you look for or test a vulnerability:

- stop as soon as you have found one, and don't access, keep, change or delete other people's data;
- don't degrade the service for others (no load or denial-of-service testing, no spam);
- don't use secrets or personal data you find in published traces; report the trace instead (see
  below).

Please include what you found, where (URL, endpoint, package and version), how to reproduce it, and
what you think an attacker could do with it.

## Scope

- The website and REST API at traces.host (`apps/web`), the background worker (`apps/worker`), the
  inference gateway for Traces Code (`apps/gateway`) and the error tracker (`apps/errors`).
- The npm packages `@traces-host/cli` (the `traces` command, including its redaction engine) and
  `@traces-host/code` (Traces Code).
- Redaction failures count: a secret or a kind of personal data that the CLI's redaction should
  catch but doesn't is a vulnerability. Report it here with a made-up example, never the real
  value.

Out of scope: third-party services we use (GitHub, Clerk, Railway, Hugging Face, model providers),
which have their own programs; reports from automated scanners without a demonstrated impact; and
missing best-practice headers without a concrete attack.

## What to expect

traces.host is run by one person, not a security team, so there is no fixed response time. We
reply on the advisory itself and keep the discussion there, privately, while we look into it. If we
publish the advisory once a fix is out, we can credit you in it if you'd like. There is no bug
bounty.

## Not a vulnerability: leaked data in a published trace

If a published trace contains your personal data or a secret, use the **Report** button on that
trace (in its **More** menu) and choose "Personal information leak" or "Secret / credential leak".
You don't need an account. Leak reports go to the top of the moderators' queue. Don't paste the
leaked value into the report.

Other questions and requests that aren't private go to the
[issue tracker](https://github.com/traces-host/traces.host/issues).
