/**
 * Server-rendered pages. No scripts: filters are a GET form, status changes are POST forms with
 * a CSRF token. Every interpolated value goes through `esc`.
 */
import type { ExceptionInfo } from "@traces-host/core-server/errors";
import type { Session } from "./auth.js";
import type { EventRow, IssueRow, IssueStatus } from "./db/schema.js";
import { esc } from "./http.js";
import type { IssueFilter } from "./store.js";

export const STYLESHEET = `
:root { color-scheme: light dark; --fg: #1c1b1a; --muted: #6b6762; --bg: #fff; --line: #e4e1dc;
  --card: #faf9f7; --accent: #b4441c; --ok: #2f7a3e; }
@media (prefers-color-scheme: dark) { :root { --fg: #ece9e4; --muted: #a29d96; --bg: #0e0d0c;
  --line: #2b2926; --card: #171614; --accent: #f08a5d; --ok: #7cc48a; } }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; color: var(--fg);
  background: var(--bg); }
header { display: flex; align-items: center; gap: 12px; padding: 12px 20px;
  border-bottom: 1px solid var(--line); }
header .brand { font-weight: 600; color: var(--fg); text-decoration: none; }
header .spacer { flex: 1; }
header img { width: 24px; height: 24px; border-radius: 50%; }
main { max-width: 1100px; margin: 0 auto; padding: 20px; }
a { color: var(--accent); }
h1 { font-size: 20px; margin: 0 0 4px; word-break: break-word; }
h2 { font-size: 15px; margin: 24px 0 8px; }
.muted { color: var(--muted); }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line);
  vertical-align: top; }
th { font-weight: 500; color: var(--muted); font-size: 12px; }
td.num { text-align: right; white-space: nowrap; }
.title { font-weight: 500; word-break: break-word; }
form.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; margin-bottom: 16px; }
label { display: grid; gap: 2px; font-size: 12px; color: var(--muted); }
select, button { font: inherit; padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px;
  background: var(--card); color: var(--fg); }
button { cursor: pointer; }
form.inline { display: inline; }
.badge { display: inline-block; padding: 0 6px; border-radius: 999px; font-size: 12px;
  border: 1px solid var(--line); }
.badge.unresolved { color: var(--accent); border-color: var(--accent); }
.badge.resolved { color: var(--ok); border-color: var(--ok); }
pre { background: var(--card); border: 1px solid var(--line); border-radius: 6px; padding: 10px;
  overflow-x: auto; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: pre-wrap; word-break: break-word; }
.frame.app { font-weight: 600; }
.actions { display: flex; gap: 8px; margin: 12px 0; }
.pager { display: flex; gap: 12px; margin-top: 12px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 16px; }
`;

function time(d: Date | null | undefined): string {
  if (!d) return "—";
  return `<time datetime="${esc(d.toISOString())}">${esc(d.toISOString().replace("T", " ").slice(0, 19))} UTC</time>`;
}

export function layout(
  title: string,
  body: string,
  session: Session | null,
  csrf?: string,
): string {
  const user = session
    ? `${session.avatarUrl ? `<img src="${esc(session.avatarUrl)}" alt="">` : ""}
       <span>${esc(session.username ?? session.uid)}</span>
       <form class="inline" method="post" action="/logout">
         <input type="hidden" name="_csrf" value="${esc(csrf ?? "")}">
         <button type="submit">Sign out</button>
       </form>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · traces.host errors</title>
<link rel="stylesheet" href="/static/app.css">
</head>
<body>
<header><a class="brand" href="/">traces.host errors</a><span class="spacer"></span>${user}</header>
<main>${body}</main>
</body>
</html>`;
}

export function messagePage(
  title: string,
  message: string,
  action?: { href: string; label: string },
): string {
  return layout(
    title,
    `<div class="card"><h1>${esc(title)}</h1><p>${esc(message)}</p>${
      action ? `<p><a href="${esc(action.href)}">${esc(action.label)}</a></p>` : ""
    }</div>`,
    null,
  );
}

export function loginPage(): string {
  return layout(
    "Sign in",
    `<div class="card"><h1>Error tracker</h1>
     <p class="muted">For traces.host admins. You sign in with your traces.host account.</p>
     <p><a href="/login">Sign in with traces.host</a></p></div>`,
    null,
  );
}

function select(
  name: string,
  label: string,
  current: string | undefined,
  options: string[],
  all = "All",
): string {
  const opts = [`<option value="">${esc(all)}</option>`]
    .concat(
      options.map(
        (o) => `<option value="${esc(o)}"${o === current ? " selected" : ""}>${esc(o)}</option>`,
      ),
    )
    .join("");
  return `<label>${esc(label)}<select name="${esc(name)}">${opts}</select></label>`;
}

function filterQuery(f: IssueFilter, patch: Partial<IssueFilter>): string {
  const merged = { ...f, ...patch };
  const q = new URLSearchParams();
  if (merged.status && merged.status !== "unresolved") q.set("status", merged.status);
  if (merged.service) q.set("service", merged.service);
  if (merged.environment) q.set("environment", merged.environment);
  if (merged.release) q.set("release", merged.release);
  if (merged.sort && merged.sort !== "last_seen") q.set("sort", merged.sort);
  if (merged.page && merged.page > 1) q.set("page", String(merged.page));
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

export function issueListPage(input: {
  session: Session;
  csrf: string;
  filter: IssueFilter;
  rows: IssueRow[];
  hasMore: boolean;
  facets: { services: string[]; environments: string[]; releases: string[] };
  dropped: Record<string, number>;
}): string {
  const { filter: f } = input;
  const status = f.status ?? "unresolved";
  const filters = `<form class="filters" method="get" action="/">
    ${select("status", "Status", status === "unresolved" ? "" : status, ["resolved", "ignored", "all"], "Unresolved")}
    ${select("service", "Service", f.service, input.facets.services)}
    ${select("environment", "Environment", f.environment, input.facets.environments)}
    ${select("release", "Release", f.release, input.facets.releases)}
    ${select("sort", "Sort", f.sort === "count" ? "count" : "", ["count"], "Last seen")}
    <button type="submit">Apply</button>
  </form>`;
  const droppedTotal = Object.values(input.dropped).reduce((a, b) => a + b, 0);
  const dropped =
    droppedTotal > 0
      ? `<p class="muted">Dropped by the ingest rate limit since the tracker started: ${Object.entries(
          input.dropped,
        )
          .map(([s, n]) => `${esc(s)} ${esc(n)}`)
          .join(", ")}</p>`
      : "";
  const rows = input.rows
    .map(
      (r) => `<tr>
      <td><a class="title" href="/issues/${r.id}">${esc(r.title)}</a>
        <div class="muted">${esc(r.service)}${r.culprit ? ` · ${esc(r.culprit)}` : ""}</div></td>
      <td><span class="badge ${esc(r.status)}">${esc(r.status)}</span></td>
      <td class="num">${esc(r.eventCount)}</td>
      <td>${time(r.lastSeen)}<div class="muted">first ${time(r.firstSeen)}</div></td>
      <td>${esc(r.lastRelease ?? "—")}</td>
    </tr>`,
    )
    .join("");
  const table =
    input.rows.length > 0
      ? `<table><thead><tr><th>Issue</th><th>Status</th><th>Events</th><th>Last seen</th><th>Release</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="muted">No issues match.</p>`;
  const page = f.page ?? 1;
  const pager = `<div class="pager">${
    page > 1 ? `<a href="${esc(filterQuery(f, { page: page - 1 }))}">← Newer</a>` : ""
  }${input.hasMore ? `<a href="${esc(filterQuery(f, { page: page + 1 }))}">Older →</a>` : ""}</div>`;
  return layout(
    "Issues",
    `<h1>Issues</h1>${dropped}${filters}${table}${pager}`,
    input.session,
    input.csrf,
  );
}

function exceptionBlock(ex: ExceptionInfo, depth = 0): string {
  const frames = ex.frames
    .map(
      (f) =>
        `<div class="frame${f.inApp ? " app" : ""}">at ${esc(f.function ?? "<anonymous>")} (${esc(f.file ?? "?")}${
          f.line !== undefined
            ? `:${esc(f.line)}${f.column !== undefined ? `:${esc(f.column)}` : ""}`
            : ""
        })</div>`,
    )
    .join("");
  const head = `<strong>${esc(ex.type)}</strong>${ex.code ? ` <span class="muted">(${esc(ex.code)})</span>` : ""}: ${esc(ex.message)}`;
  const body = frames || (ex.stack ? esc(ex.stack) : `<span class="muted">No stack.</span>`);
  return `${depth > 0 ? `<h2>Caused by</h2>` : ""}<pre>${head}\n${body}</pre>${
    ex.cause ? exceptionBlock(ex.cause, depth + 1) : ""
  }`;
}

const STATUS_ACTIONS: Record<IssueStatus, { status: IssueStatus; label: string }[]> = {
  unresolved: [
    { status: "resolved", label: "Resolve" },
    { status: "ignored", label: "Ignore" },
  ],
  resolved: [{ status: "unresolved", label: "Reopen" }],
  ignored: [{ status: "unresolved", label: "Stop ignoring" }],
};

export function issueDetailPage(input: {
  session: Session;
  csrf: string;
  issue: IssueRow;
  events: EventRow[];
  releases: { release: string | null; events: number }[];
}): string {
  const { issue } = input;
  const latest = input.events[0];
  const actions = STATUS_ACTIONS[issue.status]
    .map(
      (a) => `<form class="inline" method="post" action="/issues/${issue.id}/status">
        <input type="hidden" name="_csrf" value="${esc(input.csrf)}">
        <input type="hidden" name="status" value="${esc(a.status)}">
        <button type="submit">${esc(a.label)}</button></form>`,
    )
    .join("");
  const meta = `<p class="muted">${esc(issue.service)} · <span class="badge ${esc(issue.status)}">${esc(issue.status)}</span>
    · ${esc(issue.eventCount)} events · first ${time(issue.firstSeen)} · last ${time(issue.lastSeen)}
    ${issue.lastRelease ? ` · release ${esc(issue.lastRelease)}` : ""}
    ${issue.status === "resolved" ? ` · resolved ${time(issue.resolvedAt)}${issue.resolvedInRelease ? ` in ${esc(issue.resolvedInRelease)}` : ""}` : ""}</p>`;
  const exception = latest?.exception
    ? `<h2>Latest exception</h2>${exceptionBlock(latest.exception)}`
    : latest
      ? `<h2>Latest message</h2><pre>${esc(latest.message)}</pre>`
      : "";
  const context = latest?.context
    ? `<h2>Context</h2><pre>${esc(JSON.stringify(latest.context, null, 2))}</pre>`
    : "";
  const releases = input.releases.length
    ? `<h2>Events by release</h2><table><thead><tr><th>Release</th><th>Events</th></tr></thead><tbody>${input.releases
        .map(
          (r) => `<tr><td>${esc(r.release ?? "—")}</td><td class="num">${esc(r.events)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : "";
  const events = input.events.length
    ? `<h2>Recent events</h2><table><thead><tr><th>Received</th><th>Level</th><th>Environment</th><th>Release</th><th>Request</th><th>Message</th></tr></thead><tbody>${input.events
        .map((e) => {
          const c = e.context;
          const req = c ? [c.method, c.path, c.job, c.reqId].filter(Boolean).join(" ") : "";
          return `<tr><td>${time(e.receivedAt)}</td><td>${esc(e.level)}</td><td>${esc(e.environment ?? "—")}</td><td>${esc(e.release ?? "—")}</td><td>${esc(req || "—")}</td><td>${esc(e.message.slice(0, 300))}</td></tr>`;
        })
        .join("")}</tbody></table>`
    : "";
  return layout(
    issue.title,
    `<p><a href="/">← Issues</a></p><h1>${esc(issue.title)}</h1>${meta}
     ${issue.culprit ? `<p><code>${esc(issue.culprit)}</code></p>` : ""}
     <div class="actions">${actions}</div>${exception}${context}${releases}${events}`,
    input.session,
    input.csrf,
  );
}
