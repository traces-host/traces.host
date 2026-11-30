"use client";

import { useActionState, useEffect, useState } from "react";
import { createApiKeyAction, revokeApiKeyAction } from "@/app/settings/tokens/actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cardClasses } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { FieldHint, Input, Label, Select } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import type { ActionState } from "@/server/actions";

export interface ApiKeyRow {
  id: string;
  name: string;
  description: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiration: number | null;
  revoked: boolean;
  expired: boolean;
}

const fmt = (ms: number | null) =>
  ms
    ? new Date(ms).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : "—";

export function CreateApiKeyForm() {
  const [state, action, pending] = useActionState(createApiKeyAction, {
    status: "idle",
  } as ActionState<{ secret: string; name: string }>);
  const [secret, setSecret] = useState<{ secret: string; name: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (state.status === "ok" && state.data) {
      setSecret(state.data);
      setCopied(false);
    }
  }, [state]);

  return (
    <>
      <form
        action={action}
        className={cardClasses({
          variant: "filled",
          className: "flex flex-wrap items-end gap-3 p-4",
        })}
      >
        <div className="flex min-w-48 flex-1 flex-col gap-1.5">
          <Label htmlFor="key-name">New key name</Label>
          <Input id="key-name" name="name" required maxLength={60} placeholder="e.g. CI uploader" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="key-exp">Expires</Label>
          <Select id="key-exp" name="expires" defaultValue="90">
            <option value="30">in 30 days</option>
            <option value="90">in 90 days</option>
            <option value="365">in 1 year</option>
            <option value="never">never</option>
          </Select>
        </div>
        <Button type="submit" loading={pending}>
          Create key
        </Button>
        {state.status === "error" ? (
          <p role="alert" className="w-full text-body-medium text-error">
            {state.error}
          </p>
        ) : null}
      </form>
      <Dialog
        open={secret !== null}
        onOpenChange={(o) => {
          if (!o) setSecret(null);
        }}
        title="Copy your new API key"
        description="This is the only time the secret is shown. Store it somewhere safe."
        footer={<Button onClick={() => setSecret(null)}>Done</Button>}
      >
        {secret ? (
          <div className="flex flex-col gap-3">
            <p className="text-title-small">{secret.name}</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto rounded-sm bg-surface-container-highest px-3 py-2 font-mono text-body-small break-all">
                {secret.secret}
              </code>
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret.secret);
                    setCopied(true);
                  } catch {
                    /* ignore */
                  }
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <FieldHint>
              Use it with <code className="font-mono">TRACES_TOKEN=… npx @traces-host/cli</code> or
              as <code className="font-mono">Authorization: Bearer …</code> against the REST API.
            </FieldHint>
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function RevokeButton({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState(revokeApiKeyAction, {
    status: "idle",
  } as ActionState);
  const { toast } = useToast();
  useEffect(() => {
    if (state.status === "ok") toast({ title: state.message ?? "Revoked", tone: "success" });
    if (state.status === "error")
      toast({ title: "Revoke failed", description: state.error, tone: "error" });
  }, [state, toast]);
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (!window.confirm(`Revoke “${name}”? Anything using it stops working immediately.`))
          e.preventDefault();
      }}
    >
      <input type="hidden" name="apiKeyId" value={id} />
      <Button type="submit" variant="danger-ghost" size="sm" loading={pending}>
        Revoke
      </Button>
    </form>
  );
}

export function ApiKeyList({ keys }: { keys: ApiKeyRow[] }) {
  if (!keys.length)
    return <p className="text-body-medium text-on-surface-subtle">No API keys yet.</p>;
  return (
    <ul className={cardClasses({ className: "divide-y divide-outline-variant" })}>
      {keys.map((k) => {
        const state = k.revoked ? "Revoked" : k.expired ? "Expired" : null;
        return (
          <li key={k.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center gap-2 text-body-large text-on-surface">
                {k.name}
                {state ? <Badge tone="outline">{state}</Badge> : null}
              </span>
              <span className="text-body-medium text-on-surface-variant">
                created {fmt(k.createdAt)} · last used {fmt(k.lastUsedAt)} · expires{" "}
                {k.expiration ? fmt(k.expiration) : "never"}
                {k.description ? ` · ${k.description}` : ""}
              </span>
            </div>
            {!state ? <RevokeButton id={k.id} name={k.name} /> : null}
          </li>
        );
      })}
    </ul>
  );
}
