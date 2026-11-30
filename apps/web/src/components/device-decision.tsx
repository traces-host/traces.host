"use client";

import { useActionState } from "react";
import { decideDeviceAction } from "@/app/cli/device/actions";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import type { ActionState } from "@/server/actions";

/** Approve / Deny buttons for a CLI device request (server action). */
export function DeviceDecision({ userCode }: { userCode: string }) {
  const [state, action, pending] = useActionState(decideDeviceAction, {
    status: "idle",
  } as ActionState);

  if (state.status === "ok") {
    return state.message === "approved" ? (
      <Callout tone="success" title="CLI approved">
        <p>
          Return to your terminal; it finishes signing in within a few seconds. You can close this
          tab.
        </p>
      </Callout>
    ) : (
      <Callout tone="neutral" title="Request denied">
        <p>The CLI will not be signed in.</p>
      </Callout>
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
        <p role="alert" className="text-body-medium text-error">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
