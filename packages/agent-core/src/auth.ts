/**
 * Sign-in through traces.host's fallback device flow (`/api/v1/cli/device/start|poll`, ported from
 * packages/cli/src/core/auth.ts). Traces Code identifies itself with
 * `x-traces-client: traces-code/<v> redact/<v>` and `user-agent: traces-code/<v>`; the approval
 * page shows that client info and mints a revocable traces.host API key.
 */
import {
  type DevicePollResponse,
  DevicePollResponse as DevicePollResponseSchema,
  DeviceStartResponse,
  Me,
  ROUTES,
} from "@traces-host/api-contract";
import type { TracesApi } from "./api.js";
import { ApiError, DeviceLoginError, NotSignedInError, UnauthorizedError } from "./errors.js";
import type { AuthClient, DeviceLogin } from "./types.js";

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const abortableSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export interface AuthOptions {
  api: TracesApi;
  now(): number;
  sleep?: Sleep;
  /** Called with the new key once a device login is approved (before `wait` resolves). */
  onLogin?(): void;
  /** Called with the account's username after a successful whoami (an identity hint). */
  onIdentity?(username: string): void;
}

const EXPIRED_MESSAGE = "The sign-in code expired before it was approved. Start the sign-in again.";

export function createAuthClient(opts: AuthOptions): AuthClient {
  const sleep = opts.sleep ?? abortableSleep;
  const { api } = opts;

  async function startDeviceLogin(): Promise<DeviceLogin> {
    const start = await api.post(
      ROUTES.deviceStart,
      {},
      { schema: DeviceStartResponse, auth: false },
    );
    const expiresAtMs = opts.now() + start.expiresIn * 1000;
    let waiting: Promise<{ apiKey: string }> | null = null;

    async function poll(signal?: AbortSignal): Promise<{ apiKey: string }> {
      let intervalMs = Math.max(1, start.interval) * 1000;
      while (true) {
        try {
          await sleep(intervalMs, signal);
        } catch {
          throw new DeviceLoginError("cancelled", "Sign-in cancelled.");
        }
        if (signal?.aborted) throw new DeviceLoginError("cancelled", "Sign-in cancelled.");
        if (opts.now() >= expiresAtMs) throw new DeviceLoginError("expired", EXPIRED_MESSAGE);
        let r: DevicePollResponse;
        try {
          r = await api.post(
            ROUTES.devicePoll,
            { deviceCode: start.deviceCode },
            { schema: DevicePollResponseSchema, auth: false, signal },
          );
        } catch (err) {
          if (signal?.aborted) throw new DeviceLoginError("cancelled", "Sign-in cancelled.");
          // Rate limits, server hiccups and network blips: keep polling until the code expires.
          if (err instanceof ApiError && err.retryable) {
            if (err.status === 429) intervalMs += 5000;
            continue;
          }
          throw err;
        }
        switch (r.status) {
          case "pending":
            continue;
          case "slow_down":
            intervalMs += 5000;
            continue;
          case "denied":
            throw new DeviceLoginError("denied", "The sign-in request was denied in the browser.");
          case "expired":
            throw new DeviceLoginError("expired", EXPIRED_MESSAGE);
          case "approved":
            opts.onLogin?.();
            return { apiKey: r.apiKey };
        }
      }
    }

    return {
      userCode: start.userCode,
      verificationUrl: start.verificationUriComplete,
      expiresAt: new Date(expiresAtMs),
      wait(signal) {
        // One poller per login even if wait() is called twice; a failed wait can be retried.
        waiting ??= poll(signal).catch((err: unknown) => {
          waiting = null;
          throw err;
        });
        return waiting;
      },
    };
  }

  async function whoami(): Promise<{ username: string } | null> {
    try {
      const me = await api.get(ROUTES.me, { schema: Me });
      opts.onIdentity?.(me.username);
      return { username: me.username };
    } catch (err) {
      if (err instanceof UnauthorizedError) return null;
      if (err instanceof NotSignedInError) return null;
      throw err;
    }
  }

  return { startDeviceLogin, whoami };
}
