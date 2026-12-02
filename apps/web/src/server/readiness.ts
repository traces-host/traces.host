import "server-only";
import { pingDb } from "@traces-host/core-server";
import { getServices } from "./context";
import { webLogger } from "./logger";

/**
 * Readiness (docs/plans/BETA_READINESS_PLAN.md I3): Postgres answers `select 1` and the bucket
 * answers HeadBucket, each within 2 s, cached for 10 s so monitors can't turn it into load.
 * For an external uptime monitor, not the Railway healthcheck: a database blip must not fail
 * deploys or restart web.
 */
export const CHECK_TIMEOUT_MS = 2_000;
export const CACHE_MS = 10_000;

export type CheckResult = "ok" | "fail";
export interface Readiness {
  ok: boolean;
  database: CheckResult;
  bucket: CheckResult;
}

let cached: { at: number; result: Promise<Readiness> } | null = null;

function timed(p: Promise<unknown>, what: string): Promise<CheckResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} check timed out`)), CHECK_TIMEOUT_MS);
  });
  return Promise.race([p, timeout])
    .then(() => "ok" as const)
    .catch((err: unknown) => {
      // warn: an outage is the monitor's to alert on, not one error report per probe.
      webLogger().warn({ err, check: what }, "readiness check failed");
      return "fail" as const;
    })
    .finally(() => clearTimeout(timer));
}

async function run(): Promise<Readiness> {
  let services: Awaited<ReturnType<typeof getServices>>;
  try {
    services = await getServices();
  } catch (err) {
    webLogger().warn({ err }, "readiness: services unavailable");
    return { ok: false, database: "fail", bucket: "fail" };
  }
  const [database, bucket] = await Promise.all([
    timed(pingDb(services.ctx.db), "database"),
    timed(services.ctx.blobs.ping(), "bucket"),
  ]);
  return { ok: database === "ok" && bucket === "ok", database, bucket };
}

export function checkReadiness(nowMs = Date.now()): Promise<Readiness> {
  if (!cached || nowMs - cached.at >= CACHE_MS) cached = { at: nowMs, result: run() };
  return cached.result;
}

export function resetReadinessForTesting(): void {
  cached = null;
}
