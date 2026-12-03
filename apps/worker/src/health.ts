/**
 * Worker health (docs/plans/BETA_READINESS_PLAN.md §C15). The worker has no other HTTP surface:
 * this serves `GET /healthz` for Railway's deploy healthcheck and runs a watchdog that exits the
 * process when the worker stays unhealthy, because Railway's healthcheck only gates deploys and
 * never restarts a running service (the restart policy does, once the process exits).
 */
import { createServer, type Server } from "node:http";
import type { Logger } from "@traces-host/core-server";

/** What the health check reads from pg-boss (`PgBoss.getWipData()`). */
export interface WipSource {
  getWipData(): ReadonlyArray<{ name: string; state: string; lastFetchedOn: number | null }>;
}

export interface HealthOptions {
  boss: WipSource;
  /** Runs `select 1`; rejects or hangs when the database is unreachable. */
  ping: () => Promise<unknown>;
  logger: Logger;
  now?: () => number;
  /**
   * Called by the watchdog after its `fatal` line. Defaults to `process.exit`; index.ts passes
   * `exitAfterFlush(reporter)` so that line's error report is posted before the process ends.
   */
  exit?: (code: number) => void | Promise<void>;
  /** The newest consumer fetch must be younger than this (60 s). */
  maxFetchAgeMs?: number;
  /** The `select 1` must answer within this (2 s). */
  pingTimeoutMs?: number;
  /** How often the database is pinged and the watchdog looks (10 s). */
  intervalMs?: number;
  /** Unhealthy for longer than this → log `fatal` and exit 1 (5 min). */
  unhealthyExitMs?: number;
}

export interface HealthStatus {
  ok: boolean;
  /** Why it is unhealthy; empty when ok. */
  reasons: string[];
}

export interface WorkerHealth {
  /** Consumers are registered: health checks may now pass. */
  markStarted(): void;
  /** Shutdown began: `/healthz` answers 503 and the watchdog stops. */
  markStopping(): void;
  status(): HealthStatus;
  /** One ping + watchdog round (the timer calls it; tests call it directly). */
  tick(): Promise<void>;
  /** Starts the ping/watchdog timer. */
  start(): void;
  /** Stops the timer and closes the HTTP server, if any. */
  close(): Promise<void>;
  /** Serves `GET /healthz` on `port`, bound to `::`. Resolves once listening. */
  listen(port: number): Promise<Server>;
}

/** `$PORT` (set by Railway) → a port number; undefined when unset. Throws on a bad value. */
export function parseHealthPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`invalid PORT: ${raw}`);
  return port;
}

export const HEALTH_DEFAULTS = {
  maxFetchAgeMs: 60_000,
  pingTimeoutMs: 2_000,
  intervalMs: 10_000,
  unhealthyExitMs: 5 * 60_000,
} as const;

export function createWorkerHealth(opts: HealthOptions): WorkerHealth {
  const now = opts.now ?? Date.now;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const maxFetchAgeMs = opts.maxFetchAgeMs ?? HEALTH_DEFAULTS.maxFetchAgeMs;
  const pingTimeoutMs = opts.pingTimeoutMs ?? HEALTH_DEFAULTS.pingTimeoutMs;
  const intervalMs = opts.intervalMs ?? HEALTH_DEFAULTS.intervalMs;
  const unhealthyExitMs = opts.unhealthyExitMs ?? HEALTH_DEFAULTS.unhealthyExitMs;

  let phase = "starting" as "starting" | "running" | "stopping";
  const stopping = () => phase === "stopping";
  let db: { ok: boolean; error?: string } = { ok: false, error: "not checked yet" };
  let unhealthySince: number | null = now();
  let timer: NodeJS.Timeout | undefined;
  let server: Server | undefined;
  let exited = false;
  let warned = false;

  let pending: Promise<unknown> | null = null;
  async function pingDb(): Promise<void> {
    // A ping that never settled counts as a failure; don't stack another behind it.
    if (pending) {
      db = { ok: false, error: "previous ping still pending" };
      return;
    }
    let timeout: NodeJS.Timeout | undefined;
    const attempt = opts.ping().finally(() => {
      if (pending === attempt) pending = null;
    });
    pending = attempt;
    try {
      await Promise.race([
        attempt,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error(`no answer in ${pingTimeoutMs} ms`)),
            pingTimeoutMs,
          );
        }),
      ]);
      db = { ok: true };
    } catch (err) {
      db = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timeout);
    }
  }

  function status(): HealthStatus {
    if (phase === "starting") return { ok: false, reasons: ["starting"] };
    if (phase === "stopping") return { ok: false, reasons: ["stopping"] };
    const reasons: string[] = [];
    const wip = opts.boss.getWipData();
    if (wip.length === 0) reasons.push("no consumers registered");
    const inactive = wip.filter((w) => w.state !== "active").map((w) => `${w.name}:${w.state}`);
    if (inactive.length > 0) reasons.push(`consumers not active: ${inactive.join(", ")}`);
    const newest = Math.max(0, ...wip.map((w) => w.lastFetchedOn ?? 0));
    if (wip.length > 0 && (newest === 0 || now() - newest >= maxFetchAgeMs)) {
      reasons.push(newest === 0 ? "no fetch yet" : `last fetch ${now() - newest} ms ago`);
    }
    if (!db.ok) reasons.push(`database: ${db.error}`);
    return { ok: reasons.length === 0, reasons };
  }

  async function tick(): Promise<void> {
    if (stopping() || exited) return;
    await pingDb();
    // Shutdown may have begun while the ping was in flight.
    if (stopping()) return;
    // Also covers a startup that hangs (e.g. pg-boss can't reach the database after a restart,
    // when no deploy healthcheck is watching).
    const current = status();
    if (current.ok) {
      if (warned) opts.logger.info("worker healthy again");
      warned = false;
      unhealthySince = null;
      return;
    }
    unhealthySince ??= now();
    const unhealthyMs = now() - unhealthySince;
    if (unhealthyMs > unhealthyExitMs) {
      exited = true;
      opts.logger.fatal(
        { reasons: current.reasons, unhealthyMs },
        "worker unhealthy for too long: exiting so Railway restarts it",
      );
      void exit(1);
    } else if (phase === "running") {
      warned = true;
      opts.logger.warn({ reasons: current.reasons, unhealthyMs }, "worker unhealthy");
    }
  }

  return {
    markStarted() {
      if (phase === "starting") phase = "running";
    },
    markStopping() {
      phase = "stopping";
      if (timer) clearInterval(timer);
    },
    status,
    tick,
    start() {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
    },
    async close() {
      if (timer) clearInterval(timer);
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    },
    listen(port) {
      server = createServer((req, res) => {
        const path = (req.url ?? "").split("?")[0];
        if (req.method !== "GET" || path !== "/healthz") {
          res.writeHead(404).end();
          return;
        }
        const current = status();
        res
          .writeHead(current.ok ? 200 : 503, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
          .end(JSON.stringify(current.ok ? { ok: true } : { ok: false, reasons: current.reasons }));
      });
      const s = server;
      return new Promise((resolve, reject) => {
        s.once("error", reject);
        s.listen(port, "::", () => {
          s.off("error", reject);
          resolve(s);
        });
      });
    },
  };
}
