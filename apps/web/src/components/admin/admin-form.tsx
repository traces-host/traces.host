"use client";

import { type ReactNode, useActionState, useEffect, useId, useRef, useState } from "react";
import { adminAction } from "@/app/admin/actions";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/cn";
import type { ActionState } from "@/server/actions";

const IDLE: ActionState = { status: "idle" };

/** A server action with the `adminAction` signature (sibling action files, e.g. Inference). */
export type AdminActionFn = (prev: ActionState, form: FormData) => Promise<ActionState>;

/**
 * Runs the admin action and toasts the result from inside the action, not an effect: a
 * successful action often removes the row this form lives in, and an effect would never run.
 * Errors are toasted unless `errorShownInline()` says the caller displays them itself.
 */
function useAdminAction(
  opts: { onOk?: () => void; errorShownInline?: () => boolean; action?: AdminActionFn } = {},
) {
  const { toast } = useToast();
  return useActionState(async (prev: ActionState, form: FormData) => {
    const state = await (opts.action ?? adminAction)(prev, form);
    if (state.status === "ok") {
      toast({ title: state.message ?? "Done", tone: "success" });
      opts.onOk?.();
    } else if (state.status === "error" && !opts.errorShownInline?.()) {
      toast({ title: "Action failed", description: state.error, tone: "error" });
    }
    return state;
  }, IDLE);
}

function HiddenFields({ op, hidden }: { op: string; hidden: Record<string, string> }) {
  return (
    <>
      <input type="hidden" name="op" value={op} />
      {Object.entries(hidden).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
    </>
  );
}

/** One-click moderation action (no confirmation): a hidden-field form and a submit button. */
export function AdminForm({
  op,
  hidden = {},
  children,
  submitLabel,
  variant = "outline",
  size = "sm",
  className,
  action: serverAction,
}: {
  op: string;
  hidden?: Record<string, string>;
  children?: ReactNode;
  submitLabel: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
  /** Defaults to the moderation `adminAction`. */
  action?: AdminActionFn;
}) {
  const [, action, pending] = useAdminAction({ action: serverAction });
  return (
    <form action={action} className={cn("flex flex-wrap items-center gap-2", className)}>
      <HiddenFields op={op} hidden={hidden} />
      {children}
      <Button type="submit" size={size} variant={variant} loading={pending}>
        {submitLabel}
      </Button>
    </form>
  );
}

export interface AdminDialogProps {
  op: string;
  hidden?: Record<string, string>;
  /** Form fields shown in the dialog body (inputs need a `name`). */
  children?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  submitLabel: ReactNode;
  submitVariant?: ButtonVariant;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Defaults to the moderation `adminAction`. */
  action?: AdminActionFn;
}

/**
 * Moderation action that needs confirmation or input (reason, note): a dialog with a form.
 * Controlled, so it can be opened from a button or a menu item. Errors stay in the dialog.
 */
export function AdminDialog({
  op,
  hidden = {},
  children,
  title,
  description,
  submitLabel,
  submitVariant = "primary",
  open,
  onOpenChange,
  action: serverAction,
}: AdminDialogProps) {
  const formId = useId();
  // The dialog may be closed (Escape) while the action runs; its error then goes to a toast.
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  const [state, action, pending] = useAdminAction({
    onOk: () => onOpenChange(false),
    errorShownInline: () => openRef.current,
    action: serverAction,
  });
  // Only show an error from a submit made since the dialog last opened.
  const [openedAt, setOpenedAt] = useState(state);
  if (!open && openedAt !== state) setOpenedAt(state);
  const error = open && state !== openedAt && state.status === "error" ? state.error : null;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant={submitVariant} loading={pending}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={formId} action={action} className="flex flex-col gap-4">
        <HiddenFields op={op} hidden={hidden} />
        {children}
        {error ? (
          <Callout tone="danger" role="alert">
            {error}
          </Callout>
        ) : null}
      </form>
    </Dialog>
  );
}
