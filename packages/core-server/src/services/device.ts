import { createHash, randomBytes, randomInt } from "node:crypto";
import type { DevicePollResponse, DeviceStartResponse } from "@traces-host/api-contract";
import { and, eq, lt, sql } from "drizzle-orm";
import type { ServiceContext } from "../context.js";
import {
  cliDeviceRequests,
  type DeviceClientInfo,
  type DeviceRequestRow,
  type UserRow,
} from "../db/schema.js";
import { AppError, badRequest, conflict, notFound } from "../errors.js";
import { newId } from "../ids.js";
import { loadActiveUser, requireViewer, type Viewer } from "./shared.js";

/**
 * Mints a long-lived credential for the CLI once a device request is approved.
 * apps/web injects a Clerk implementation (`clerkClient.apiKeys.create`), which keeps
 * core-server free of any Clerk dependency.
 */
export type MintApiKey = (input: {
  user: Pick<UserRow, "id" | "clerkUserId" | "username">;
  name: string;
  description: string;
}) => Promise<{ id: string; secret: string }>;

export const DEVICE_FLOW = {
  /** Lifetime of a device request (RFC 8628 `expires_in`). */
  ttlSec: 15 * 60,
  /** Initial minimum polling interval. */
  intervalSec: 5,
  /** Added to the interval on every too-early poll (RFC 8628 §3.5). */
  slowDownStepSec: 5,
  maxIntervalSec: 60,
  /** Device requests are deleted this long after creation by cleanup. */
  retainHours: 24,
  apiKeyName: "traces CLI",
} as const;

/** Which app started a device sign-in, from its stored client info (`traces-code/<v>` or `cli/<v>`). */
export function deviceClientApp(info: Pick<DeviceClientInfo, "client"> | null | undefined): {
  /** Display name; the minted API key's name is this plus the user code (`deviceApiKeyName`). */
  name: string;
  /** What the user did to start the sign-in, for the approval page. */
  action: string;
} {
  return info?.client?.startsWith("traces-code/")
    ? { name: "Traces Code", action: "signed in to traces.host from Traces Code" }
    : { name: DEVICE_FLOW.apiKeyName, action: "ran `traces login`" };
}

/**
 * The minted API key's name, e.g. "Traces Code (WDJB-MJHT)". Clerk rejects a second active key with the
 * same name and subject (409 token_creation_conflict), so each sign-in's key carries its user code: signing
 * in again, or on another machine, must not collide with (or revoke) an earlier key.
 */
export function deviceApiKeyName(
  info: Pick<DeviceClientInfo, "client"> | null | undefined,
  userCode: string,
): string {
  return `${deviceClientApp(info).name} (${userCode})`;
}

/** RFC 8628 §6.1: consonants only (no vowels → no words; no 0/O, 1/I ambiguity). */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

export function generateUserCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Accepts "wdjb-mjht", "WDJB MJHT", "wdjbmjht" → "WDJB-MJHT"; null if it cannot be a code. */
export function normalizeUserCode(input: string): string | null {
  const raw = input.toUpperCase().replace(/[\s-]/g, "");
  if (raw.length !== 8) return null;
  for (const ch of raw) if (!USER_CODE_ALPHABET.includes(ch)) return null;
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

const hashDeviceCode = (code: string) => createHash("sha256").update(code, "utf8").digest("hex");

/** What the approval page shows. Never includes the device code or any secret. */
export interface DeviceRequestView {
  userCode: string;
  status: DeviceRequestRow["status"];
  clientInfo: DeviceClientInfo;
  createdAt: Date;
  expiresAt: Date;
  expired: boolean;
}

export type DeviceService = ReturnType<typeof createDeviceService>;

export function createDeviceService(
  ctx: Pick<ServiceContext, "db" | "clock" | "config" | "logger">,
  deps: { mintApiKey?: MintApiKey } = {},
) {
  const { db, clock, config } = ctx;

  const isExpired = (r: Pick<DeviceRequestRow, "expiresAt">, now: Date) =>
    r.expiresAt.getTime() <= now.getTime();

  /** Starts a device request. Returns the device code exactly once (only its hash is stored). */
  async function start(clientInfo: DeviceClientInfo = {}): Promise<DeviceStartResponse> {
    const now = clock.now();
    const deviceCode = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + DEVICE_FLOW.ttlSec * 1000);
    const info: DeviceClientInfo = {
      client: clientInfo.client?.slice(0, 100) ?? null,
      redactor: clientInfo.redactor?.slice(0, 100) ?? null,
      userAgent: clientInfo.userAgent?.slice(0, 300) ?? null,
    };
    for (let attempt = 0; ; attempt++) {
      const userCode = generateUserCode();
      const inserted = await db
        .insert(cliDeviceRequests)
        .values({
          id: newId("device"),
          deviceCodeHash: hashDeviceCode(deviceCode),
          userCode,
          status: "pending",
          clientInfo: info,
          intervalSec: DEVICE_FLOW.intervalSec,
          expiresAt,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: cliDeviceRequests.id });
      if (inserted.length > 0) {
        const base = `${config.appUrl.replace(/\/$/, "")}/cli/device`;
        return {
          deviceCode,
          userCode,
          verificationUri: base,
          verificationUriComplete: `${base}?code=${encodeURIComponent(userCode)}`,
          interval: DEVICE_FLOW.intervalSec,
          expiresIn: DEVICE_FLOW.ttlSec,
        };
      }
      if (attempt >= 4) throw new Error("could not allocate a unique device user code");
    }
  }

  async function findByUserCode(userCode: string): Promise<DeviceRequestRow | null> {
    const code = normalizeUserCode(userCode);
    if (!code) return null;
    const [row] = await db
      .select()
      .from(cliDeviceRequests)
      .where(eq(cliDeviceRequests.userCode, code));
    return row ?? null;
  }

  /** Request details for the signed-in approval page (null when the code is unknown). */
  async function lookup(userCode: string, viewer: Viewer): Promise<DeviceRequestView | null> {
    requireViewer(viewer);
    const row = await findByUserCode(userCode);
    if (!row) return null;
    const now = clock.now();
    return {
      userCode: row.userCode,
      status: row.status,
      clientInfo: row.clientInfo,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      expired: row.status === "expired" || (row.status === "pending" && isExpired(row, now)),
    };
  }

  async function decide(
    userCode: string,
    viewer: Viewer,
    decision: "approved" | "denied",
  ): Promise<DeviceRequestView> {
    const v = requireViewer(viewer);
    await loadActiveUser(db, v.userId);
    const code = normalizeUserCode(userCode);
    if (!code) throw badRequest("That does not look like a device code (format: XXXX-XXXX)");
    const now = clock.now();
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .select()
        .from(cliDeviceRequests)
        .where(eq(cliDeviceRequests.userCode, code))
        .for("update");
      if (!r) throw notFound("Device request");
      if (r.status === "pending" && isExpired(r, now)) {
        await tx
          .update(cliDeviceRequests)
          .set({ status: "expired" })
          .where(eq(cliDeviceRequests.id, r.id));
        throw conflict("This code has expired. Run `traces login` again.", { status: "expired" });
      }
      if (r.status !== "pending") {
        throw conflict(`This code was already ${r.status}`, { status: r.status });
      }
      const [updated] = await tx
        .update(cliDeviceRequests)
        .set({ status: decision, userId: v.userId, decidedAt: now })
        .where(eq(cliDeviceRequests.id, r.id))
        .returning();
      return updated!;
    });
    return {
      userCode: row.userCode,
      status: row.status,
      clientInfo: row.clientInfo,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      expired: false,
    };
  }

  const approve = (userCode: string, viewer: Viewer) => decide(userCode, viewer, "approved");
  const deny = (userCode: string, viewer: Viewer) => decide(userCode, viewer, "denied");

  /**
   * CLI polling. Too-early polls get `slow_down` (and a longer interval). The first poll after
   * approval mints the API key, returns it once and marks the request consumed.
   */
  async function poll(deviceCode: string): Promise<DevicePollResponse> {
    if (!deviceCode || deviceCode.length > 200) throw badRequest("Invalid device code");
    const now = clock.now();
    const hash = hashDeviceCode(deviceCode);

    type Step =
      | { kind: "respond"; body: DevicePollResponse }
      | { kind: "mint"; row: DeviceRequestRow };
    const step: Step = await db.transaction(async (tx): Promise<Step> => {
      const [r] = await tx
        .select()
        .from(cliDeviceRequests)
        .where(eq(cliDeviceRequests.deviceCodeHash, hash))
        .for("update");
      if (!r) throw badRequest("Invalid device code");
      if (r.status === "consumed" || r.status === "expired")
        return { kind: "respond", body: { status: "expired" } };
      if (r.status === "denied") return { kind: "respond", body: { status: "denied" } };
      if (isExpired(r, now)) {
        await tx
          .update(cliDeviceRequests)
          .set({ status: "expired" })
          .where(eq(cliDeviceRequests.id, r.id));
        return { kind: "respond", body: { status: "expired" } };
      }
      const tooEarly =
        r.lastPolledAt !== null && now.getTime() - r.lastPolledAt.getTime() < r.intervalSec * 1000;
      if (tooEarly) {
        await tx
          .update(cliDeviceRequests)
          .set({
            lastPolledAt: now,
            intervalSec: Math.min(
              r.intervalSec + DEVICE_FLOW.slowDownStepSec,
              DEVICE_FLOW.maxIntervalSec,
            ),
          })
          .where(eq(cliDeviceRequests.id, r.id));
        return { kind: "respond", body: { status: "slow_down" } };
      }
      if (r.status === "pending") {
        await tx
          .update(cliDeviceRequests)
          .set({ lastPolledAt: now })
          .where(eq(cliDeviceRequests.id, r.id));
        return { kind: "respond", body: { status: "pending" } };
      }
      // approved → claim it (consumed) inside the lock so concurrent polls cannot both mint.
      const [claimed] = await tx
        .update(cliDeviceRequests)
        .set({ status: "consumed", consumedAt: now, lastPolledAt: now })
        .where(and(eq(cliDeviceRequests.id, r.id), eq(cliDeviceRequests.status, "approved")))
        .returning();
      if (!claimed) return { kind: "respond", body: { status: "expired" } };
      return { kind: "mint", row: claimed };
    });

    if (step.kind === "respond") return step.body;

    const row = step.row;
    const restore = () =>
      db
        .update(cliDeviceRequests)
        .set({ status: "approved", consumedAt: null })
        .where(and(eq(cliDeviceRequests.id, row.id), eq(cliDeviceRequests.status, "consumed")));
    try {
      if (!deps.mintApiKey) throw new Error("API key minting is not configured");
      if (!row.userId) throw new Error("approved device request has no user");
      const user = await loadActiveUser(db, row.userId);
      const client = [row.clientInfo.client, row.clientInfo.redactor].filter(Boolean).join(" ");
      const app = deviceClientApp(row.clientInfo);
      const key = await deps.mintApiKey({
        user,
        name: deviceApiKeyName(row.clientInfo, row.userCode),
        description: `Created by ${app.name} device sign-in (code ${row.userCode})${client ? ` from ${client}` : ""} on ${now.toISOString().slice(0, 10)}`,
      });
      await db
        .update(cliDeviceRequests)
        .set({ apiKeyId: key.id })
        .where(eq(cliDeviceRequests.id, row.id));
      return { status: "approved", apiKey: key.secret };
    } catch (err) {
      // A banned user's approval must not be retried; anything else (Clerk outage) can be.
      if (err instanceof AppError && err.code === "forbidden") {
        await db
          .update(cliDeviceRequests)
          .set({ status: "denied" })
          .where(eq(cliDeviceRequests.id, row.id));
        return { status: "denied" };
      }
      await restore();
      ctx.logger?.error({ err, deviceRequest: row.id }, "minting the CLI API key failed");
      throw err;
    }
  }

  /** Deletes device requests older than the retention window. Returns the number removed. */
  async function purgeOld(): Promise<number> {
    const cutoff = new Date(clock.now().getTime() - DEVICE_FLOW.retainHours * 3_600_000);
    const rows = await db
      .delete(cliDeviceRequests)
      .where(lt(cliDeviceRequests.createdAt, cutoff))
      .returning({ id: cliDeviceRequests.id });
    return rows.length;
  }

  /** Pending requests still waiting (used by tests and diagnostics). */
  async function countPending(): Promise<number> {
    const [r] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(cliDeviceRequests)
      .where(eq(cliDeviceRequests.status, "pending"));
    return r?.n ?? 0;
  }

  return { start, lookup, approve, deny, poll, purgeOld, countPending };
}
