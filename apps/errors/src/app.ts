/**
 * The tracker's request handler (docs/plans/BETA_READINESS_PLAN.md I3): ingest, health, sign-in
 * and the admin pages. WHATWG Request → Response, so tests call it directly.
 */
import { IngestBatchSchema, type Logger } from "@traces-host/core-server/errors";
import { sql } from "drizzle-orm";
import { AlertLimiter } from "./alert-limit.js";
import { alertText, postAlert, suppressedText } from "./alerts.js";
import {
  checkCsrf,
  clearSessionCookie,
  csrfToken,
  finishLogin,
  readSession,
  type Session,
  startLogin,
} from "./auth.js";
import type { ErrorsConfig, IngestKey, SignInConfig } from "./config.js";
import type { Database } from "./db/client.js";
import { ISSUE_STATUSES, type IssueStatus } from "./db/schema.js";
import { BodyTooLargeError, css, html, json, notFound, readBodyCapped, redirect } from "./http.js";
import { issueDetailPage, issueListPage, loginPage, messagePage, STYLESHEET } from "./pages.js";
import { TokenBuckets } from "./ratelimit.js";
import { scrubEvent } from "./scrub.js";
import { safeEqual } from "./sign.js";
import {
  countsByRelease,
  deleteOldEvents,
  facets,
  getIssue,
  type IssueFilter,
  listIssues,
  noteAlertSent,
  recentEvents,
  recordEvent,
  setStatus,
} from "./store.js";

export interface AppDeps {
  db: Database;
  config: ErrorsConfig;
  logger: Logger;
  fetch?: typeof fetch;
  now?: () => Date;
}

export interface ErrorsApp {
  handle(request: Request): Promise<Response>;
  /** Waits for background work (alert posts). */
  idle(): Promise<void>;
  /** Events dropped by the token bucket, per service, since start. */
  dropped(): Record<string, number>;
  runRetention(): Promise<{ events: number; issues: number } | null>;
  /**
   * Sends the summary for each alert-cap window that has ended (ingest does too; index.ts calls
   * this on a timer so a summary doesn't wait for the next event). Returns how many it queued.
   */
  sendAlertSummaries(): number;
}

const HEALTH_TIMEOUT_MS = 2_000;
/** Form posts are tiny; anything bigger is not ours. */
const MAX_FORM_BYTES = 8 * 1024;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function createApp(deps: AppDeps): ErrorsApp {
  const { db, config, logger } = deps;
  const doFetch = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => new Date());
  const buckets = new TokenBuckets(config.ingestBurst, config.ingestRatePerMin / 60_000);
  const background = new Set<Promise<unknown>>();
  const alertLimiter = new AlertLimiter({
    maxPerServicePerHour: config.alertMaxPerServicePerHour,
    mutedServices: config.alertMutedServices,
  });

  function track(p: Promise<unknown>): void {
    const q = p.catch((err) => logger.warn({ err }, "background task failed"));
    background.add(q);
    void q.finally(() => background.delete(q));
  }

  function keyFor(request: Request): IngestKey | null {
    const auth = request.headers.get("authorization") ?? "";
    const m = /^Bearer (\S+)$/.exec(auth);
    if (!m?.[1]) return null;
    // Compare against every key, so timing doesn't reveal which (if any) matched.
    let found: IngestKey | null = null;
    for (const k of config.ingestKeys) if (safeEqual(m[1], k.key) && !found) found = k;
    return found;
  }

  async function alert(issueId: number, kind: "new" | "regression", release: string | null) {
    const url = config.alertWebhookUrl;
    if (!url) return;
    const issue = await getIssue(db, issueId);
    if (!issue) return;
    const ok = await postAlert(doFetch, url, alertText(issue, kind, release, config.publicUrl));
    if (ok) await noteAlertSent(db, issueId, kind, now());
    else logger.warn({ issueId, kind }, "alert webhook failed");
  }

  /** Applies the mute list and the hourly cap; queues the alert when it may go out. */
  function maybeAlert(
    service: string,
    issueId: number,
    kind: "new" | "regression",
    release: string | null,
  ): void {
    if (!config.alertWebhookUrl) return;
    const decision = alertLimiter.decide(service, now().getTime());
    if (decision.send) {
      track(alert(issueId, kind, release));
    } else if (decision.reason === "muted") {
      logger.debug({ service, issueId, kind }, "alert skipped: service muted");
    } else if (decision.firstInWindow) {
      logger.warn(
        { service, issueId, kind, cap: config.alertMaxPerServicePerHour },
        "alert cap reached: skipping this service's alerts until its hour ends",
      );
    } else {
      logger.info({ service, issueId, kind }, "alert skipped: cap reached");
    }
  }

  function sendAlertSummaries(): number {
    const url = config.alertWebhookUrl;
    const windows = alertLimiter.takeSummaries(now().getTime());
    if (!url) return 0;
    for (const w of windows) {
      track(
        postAlert(doFetch, url, suppressedText(w, config.publicUrl)).then((ok) => {
          if (!ok) logger.warn({ service: w.service }, "alert webhook failed (cap summary)");
        }),
      );
    }
    return windows.length;
  }

  async function ingest(request: Request): Promise<Response> {
    const key = keyFor(request);
    if (!key) return json({ error: "unauthorized" }, 401);
    let text: string;
    try {
      text = await readBodyCapped(request, config.ingestMaxBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) return json({ error: "payload_too_large" }, 413);
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const parsed = IngestBatchSchema.safeParse(raw);
    if (!parsed.success) {
      return json(
        {
          error: "invalid_batch",
          issues: parsed.error.issues
            .slice(0, 10)
            .map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        400,
      );
    }
    sendAlertSummaries();
    let accepted = 0;
    let dropped = 0;
    for (const event of parsed.data.events) {
      const at = now();
      if (!buckets.take(key.service, at.getTime())) {
        dropped++;
        continue;
      }
      const { issue, outcome } = await recordEvent(db, key.service, scrubEvent(event), at);
      accepted++;
      if (outcome !== "existing" && issue.status !== "ignored") {
        maybeAlert(key.service, issue.id, outcome, event.release ?? null);
      }
    }
    if (dropped > 0)
      logger.warn({ service: key.service, dropped }, "ingest rate limit: events dropped");
    return json({ accepted, dropped }, 202);
  }

  async function health(): Promise<Response> {
    try {
      await withTimeout(db.execute(sql`select 1`), HEALTH_TIMEOUT_MS);
      return json({ ok: true });
    } catch (err) {
      logger.warn({ err }, "healthcheck: database did not answer");
      return json({ ok: false }, 503);
    }
  }

  function signInUnavailable(): Response {
    return html(
      messagePage(
        "Sign-in is not configured",
        `Set ${config.signInProblems.join(", ")} on the errors service (docs/DEPLOY.md, Error tracker).`,
      ),
      503,
    );
  }

  function filterFrom(url: URL): IssueFilter {
    const p = url.searchParams;
    const status = p.get("status");
    const page = Number.parseInt(p.get("page") ?? "1", 10);
    return {
      status:
        status === "all" || ISSUE_STATUSES.includes(status as IssueStatus)
          ? (status as IssueStatus | "all")
          : "unresolved",
      service: p.get("service")?.slice(0, 100) || undefined,
      environment: p.get("environment")?.slice(0, 100) || undefined,
      release: p.get("release")?.slice(0, 100) || undefined,
      sort: p.get("sort") === "count" ? "count" : "last_seen",
      page: Number.isFinite(page) && page > 0 && page < 10_000 ? page : 1,
    };
  }

  async function readForm(request: Request): Promise<URLSearchParams | null> {
    const type = request.headers.get("content-type") ?? "";
    if (!type.startsWith("application/x-www-form-urlencoded")) return null;
    try {
      return new URLSearchParams(await readBodyCapped(request, MAX_FORM_BYTES));
    } catch {
      return null;
    }
  }

  async function ui(
    request: Request,
    url: URL,
    c: SignInConfig,
    session: Session | null,
  ): Promise<Response> {
    const method = request.method;
    const path = url.pathname;

    if (path === "/login" && method === "GET") {
      const { location, cookie } = startLogin(c, now().getTime());
      return redirect(location, [cookie]);
    }
    if (path === "/oauth/callback" && method === "GET") {
      const r = await finishLogin(c, request, url, now().getTime(), doFetch);
      if (!r.ok) {
        return html(
          messagePage("Sign-in failed", r.message, { href: "/login", label: "Try again" }),
          r.status,
          r.cookies,
        );
      }
      logger.info({ uid: r.session.uid }, "admin signed in");
      return redirect("/", r.cookies);
    }

    if (!session) {
      if (method === "GET" && (path === "/" || path.startsWith("/issues/"))) {
        return html(loginPage(), 401);
      }
      return method === "GET" ? notFound() : html(messagePage("Signed out", "Sign in again."), 403);
    }
    const csrf = csrfToken(c, session);

    if (method === "POST") {
      const form = await readForm(request);
      if (!form || !checkCsrf(c, request, session, form)) {
        return html(messagePage("Request refused", "The form expired. Go back and reload."), 403);
      }
      if (path === "/logout") return redirect("/", [clearSessionCookie()]);
      const m = /^\/issues\/(\d{1,15})\/status$/.exec(path);
      const status = form.get("status") as IssueStatus | null;
      if (m && status && ISSUE_STATUSES.includes(status)) {
        const updated = await setStatus(db, Number(m[1]), status, now());
        if (!updated) return notFound();
        logger.info({ issueId: updated.id, status, uid: session.uid }, "issue status changed");
        return redirect(`/issues/${updated.id}`);
      }
      return notFound();
    }

    if (method !== "GET") return notFound();
    if (path === "/") {
      const filter = filterFrom(url);
      const [list, f] = await Promise.all([listIssues(db, filter), facets(db)]);
      return html(
        issueListPage({
          session,
          csrf,
          filter,
          rows: list.rows,
          hasMore: list.hasMore,
          facets: f,
          dropped: buckets.dropped(),
        }),
      );
    }
    const m = /^\/issues\/(\d{1,15})$/.exec(path);
    if (m) {
      const issue = await getIssue(db, Number(m[1]));
      if (!issue) return notFound();
      const [evs, releases] = await Promise.all([
        recentEvents(db, issue.id),
        countsByRelease(db, issue.id),
      ]);
      return html(issueDetailPage({ session, csrf, issue, events: evs, releases }));
    }
    return notFound();
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/healthz" && request.method === "GET") return await health();
      if (path === "/api/ingest") {
        return request.method === "POST" ? await ingest(request) : notFound();
      }
      if (path === "/static/app.css" && request.method === "GET") return css(STYLESHEET);
      if (path === "/favicon.ico" || path === "/robots.txt") {
        return path === "/robots.txt"
          ? new Response("User-agent: *\nDisallow: /\n", {
              headers: { "content-type": "text/plain" },
            })
          : notFound();
      }
      const c = config.signIn;
      if (!c) return signInUnavailable();
      return await ui(request, url, c, readSession(c, request, now().getTime()));
    } catch (err) {
      // The tracker logs its own failures; it never reports to itself.
      logger.error({ err, path, method: request.method }, "request failed");
      return json({ error: "internal_error" }, 500);
    }
  }

  return {
    handle,
    idle: async () => {
      while (background.size > 0) await Promise.all([...background]);
    },
    dropped: () => buckets.dropped(),
    sendAlertSummaries,
    async runRetention() {
      if (config.eventRetentionDays === null) return null;
      return deleteOldEvents(db, config.eventRetentionDays, now());
    },
  };
}
