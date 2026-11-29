"use client";

import { useActionState } from "react";
import { decideDeviceAction } from "@/app/cli/device/actions";
import { Button } from "@/components/ui/button";
import type { ActionState } from "@/server/actions";

/** Approve / Deny buttons for a CLI device request (server action). */
export function DeviceDecision({ userCode }: { userCode: string }) {
  const [state, action, pending] = useActionState(decideDeviceAction, {
    status: "idle",
  } as ActionState);

  if (state.status === "ok") {
    return state.message === "approved" ? (
      <div
        role="status"
        className="rounded-xl border border-success/40 bg-success-subtle p-4 text-success-text"
      >
        <p className="font-semibold">CLI approved</p>
        <p className="text-sm">
          Return to your terminal; it finishes signing in within a few seconds. You can close this
          tab.
        </p>
      </div>
    ) : (
      <div role="status" className="rounded-xl border border-border bg-bg-subtle p-4">
        <p className="font-semibold">Request denied</p>
        <p className="text-sm text-fg-muted">The CLI will not be signed in.</p>
      </div>
    );
  }

  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="userCode" value={userCode} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" name="decision" value="approve" loading={pending}>
          Approve and sign in the CLI
        </Button>
        <Button type="submit" name="decision" value="deny" variant="outline" disabled={pending}>
          Deny
        </Button>
      </div>
      {state.status === "error" ? (
        <p role="alert" className="text-sm text-danger-text">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
