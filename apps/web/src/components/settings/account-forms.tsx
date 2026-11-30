"use client";

import { useClerk } from "@clerk/nextjs";
import Link from "next/link";
import { useActionState, useEffect, useState } from "react";
import { acceptTosAction, deleteAccountAction } from "@/app/settings/account/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, FieldHint, Input, Label } from "@/components/ui/input";
import type { ActionState } from "@/server/actions";

const idle = { status: "idle" } as ActionState;

export function AcceptTosForm() {
  const [state, action, pending] = useActionState(acceptTosAction, idle);
  const [checked, setChecked] = useState(false);
  return (
    <form action={action} className="flex flex-col gap-3">
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm leading-relaxed text-fg-muted">
        <Checkbox
          checked={checked}
          onChange={(e) => setChecked(e.target.checked)}
          className="mt-0.5"
        />
        <span>
          I have read and accept the{" "}
          <Link
            href="/terms"
            className="font-medium text-fg underline decoration-border-strong hover:decoration-fg"
          >
            Terms
          </Link>
          ,{" "}
          <Link
            href="/privacy"
            className="font-medium text-fg underline decoration-border-strong hover:decoration-fg"
          >
            Privacy notice
          </Link>{" "}
          and{" "}
          <Link
            href="/disclaimer"
            className="font-medium text-fg underline decoration-border-strong hover:decoration-fg"
          >
            Disclaimer
          </Link>
          , including that everything I publish is dedicated to the public domain under CC0-1.0 and
          that I use traces.host at my own risk.
        </span>
      </label>
      <div>
        <Button type="submit" size="sm" disabled={!checked} loading={pending}>
          Accept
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

export function DeleteAccountForm({ username }: { username: string }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(deleteAccountAction, idle);
  const { signOut } = useClerk();

  useEffect(() => {
    if (state.status === "ok") void signOut({ redirectUrl: "/" });
  }, [state, signOut]);

  return (
    <>
      <Button variant="danger-outline" onClick={() => setOpen(true)}>
        Delete account…
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Delete your account?"
        description="This permanently deletes every trace (published and drafts), all revisions, your collections and exports, and the votes you cast. Copies others already downloaded or exported cannot be recalled."
      >
        <form action={action} className="flex flex-col gap-2">
          <Label htmlFor="confirm-username">
            Type <span className="font-mono">{username}</span> to confirm
          </Label>
          <Input id="confirm-username" name="confirm" autoComplete="off" required />
          <FieldHint>Your GitHub account is not affected.</FieldHint>
          {state.status === "error" ? (
            <p role="alert" className="text-sm text-danger-text">
              {state.error}
            </p>
          ) : null}
          {state.status === "ok" ? (
            <p className="text-sm text-fg-muted">Account deleted. Signing you out…</p>
          ) : null}
          <div className="flex justify-end gap-2 pt-3">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={pending}>
              Delete everything
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
