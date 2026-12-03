# Plans archive

Implementation plans, kept as written for the history and the reasoning behind decisions. They
are not maintained: where a plan and the code disagree, the code, the package READMEs and the
docs one level up are the reference. Code comments still cite sections of these plans (for
example `docs/plans/AGENT_PLAN.md §3`) for the design rationale.

Nothing here is published on the site; only the pages listed in `apps/web/src/lib/docs.ts` are.

| Plan | What it planned |
|---|---|
| [PLAN.md](PLAN.md) | traces.host itself: format, CLI, redaction, web, API, worker, deploy |
| [AGENT_PLAN.md](AGENT_PLAN.md) | Traces Code (the OpenCode fork), the inference gateway, usage limits and credit |
| [SDK_PLAN.md](SDK_PLAN.md) | `@traces-host/sdk`, `traces rpc`, and uploading/publishing from Traces Code |
| [BETA_READINESS_PLAN.md](BETA_READINESS_PLAN.md) | Fixes from the 2026-12-02 production audit, phased for the beta |
| [PRODUCTION_READINESS_PLAN.md](PRODUCTION_READINESS_PLAN.md) | Follow-up audit after Phase 1: new leak paths, inference billing gaps, private contact, release and version gates |

New plans go in this directory.
