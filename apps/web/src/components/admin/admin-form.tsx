"use client";

import { type ReactNode, useActionState, useEffect } from "react";
import { adminAction } from "@/app/admin/actions";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { cn } from "@/lib/cn";
import type { ActionState } from "@/server/actions";

/** One moderation form: hidden fields + optional inputs (children) + submit, with toast feedback. */
export function AdminForm({
  op,
  hidden = {},
  children,
  submitLabel,
  variant = "outline",
  confirm,
  className,
}: {
  op: string;
  hidden?: Record<string, string>;
  children?: ReactNode;
  submitLabel: string;
  variant?: ButtonVariant;
  confirm?: string;
  className?: string;
}) {
  const [state, action, pending] = useActionState(adminAction, { status: "idle" } as ActionState);
  const { toast } = useToast();
  useEffect(() => {
    if (state.status === "ok") toast({ title: state.message ?? "Done", tone: "success" });
    if (state.status === "error")
      toast({ title: "Action failed", description: state.error, tone: "error" });
  }, [state, toast]);
  return (
    <form
      action={action}
      className={cn("flex flex-wrap items-center gap-2", className)}
      onSubmit={(e) => {
        if (confirm && !window.confirm(confirm)) e.preventDefault();
      }}
    >
      <input type="hidden" name="op" value={op} />
      {Object.entries(hidden).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      {children}
      <Button type="submit" size="sm" variant={variant} loading={pending}>
        {submitLabel}
      </Button>
    </form>
  );
}
