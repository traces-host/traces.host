import "server-only";
import type { BucketSpec } from "@traces-host/core-server";
import { getServices } from "./context";
import { actionError } from "./pages";

/**
 * Server actions are used only for web-only operations without a REST endpoint (device
 * approval, API key management, ToS, account deletion, moderation). Next.js checks the Origin
 * header of every action against the host, which covers CSRF.
 */
export type ActionState<T = undefined> =
  | { status: "idle" }
  | { status: "ok"; message?: string; data?: T }
  | { status: "error"; error: string };

export const IDLE: ActionState<never> = { status: "idle" };

/** Runs an action body and maps AppErrors to a user-facing state (unexpected errors are logged). */
export async function runAction<T>(
  fn: () => Promise<{ message?: string; data?: T } | undefined>,
): Promise<ActionState<T>> {
  try {
    const r = await fn();
    return { status: "ok", message: r?.message, data: r?.data };
  } catch (err) {
    return { status: "error", error: actionError(err) };
  }
}

/** Per-user buckets for web-only actions. */
export const USER_ACTION_LIMITS = {
  apiKeyCreate: { capacity: 10, refillPerSec: 10 / 3600 },
  apiKeyRevoke: { capacity: 30, refillPerSec: 30 / 3600 },
  deviceDecide: { capacity: 20, refillPerSec: 20 / 3600 },
  moderation: { capacity: 600, refillPerSec: 600 / 3600 },
  inferenceAdmin: { capacity: 600, refillPerSec: 600 / 3600 },
} as const satisfies Record<string, BucketSpec>;

export async function limitByUser(
  userId: string,
  action: keyof typeof USER_ACTION_LIMITS,
): Promise<void> {
  const services = await getServices();
  await services.rateLimit.consumeOrThrow(
    `user:${action}:${userId}`,
    1,
    USER_ACTION_LIMITS[action],
  );
}
