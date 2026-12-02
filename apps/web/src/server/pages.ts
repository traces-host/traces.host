import "server-only";
import { isAppError } from "@traces-host/core-server";
import { notFound, redirect } from "next/navigation";
import { requireAdminUser, requireSessionUser } from "./auth";
import { reportError } from "./error-sink";

/**
 * Page-level error mapping: not_found/forbidden → 404 (private things don't reveal they exist),
 * unauthorized → sign-in. Everything else bubbles to error.tsx.
 */
export async function orNotFound<T>(p: Promise<T>, returnTo?: string): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (isAppError(err)) {
      if (err.code === "not_found" || err.code === "forbidden") notFound();
      if (err.code === "unauthorized")
        redirect(returnTo ? `/sign-in?redirect_url=${encodeURIComponent(returnTo)}` : "/sign-in");
    }
    throw err;
  }
}

/** Reads a server action/form error into a user-facing message. */
export function actionError(err: unknown): string {
  if (isAppError(err)) return err.message;
  reportError(err, { label: "[action] unexpected error" });
  return "Something went wrong. Please try again.";
}

/**
 * Signed-in browser user for protected pages (proxy.ts already redirects signed-out visitors;
 * this is the authoritative check). Signed out → sign-in; banned → 404 unless `allowBanned`.
 */
export async function requirePageUser(
  returnTo: string,
  opts: { admin?: boolean; allowBanned?: boolean } = {},
) {
  return orNotFound(
    opts.admin ? requireAdminUser() : requireSessionUser({ allowBanned: opts.allowBanned }),
    returnTo,
  );
}
