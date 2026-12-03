"use client";

import { type CollectionInvitation, collectionPath } from "@traces-host/api-contract";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AuthorLink } from "@/components/trace/trace-card";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

/**
 * Pending invitations to contribute to collections, with Accept and Decline
 * (docs/plans/BETA_READINESS_PLAN.md W4). Nothing changes for the invitee until they accept.
 */
export function CollectionInvitations({ invitations }: { invitations: CollectionInvitation[] }) {
  const [items, setItems] = useState(invitations);
  const [busy, setBusy] = useState<string | null>(null);
  const { toast } = useToast();
  const router = useRouter();
  if (!items.length) return null;

  async function respond(inv: CollectionInvitation, accept: boolean) {
    const id = inv.collection.id;
    setBusy(`${accept ? "accept" : "decline"}:${id}`);
    try {
      await api(`/me/invitations/${encodeURIComponent(id)}`, {
        method: accept ? "POST" : "DELETE",
      });
      setItems((prev) => prev.filter((i) => i.collection.id !== id));
      toast({
        title: accept ? `You now contribute to ${inv.collection.title}` : "Invitation declined",
        tone: "success",
      });
      if (accept) router.refresh();
    } catch (err) {
      toast({ title: "Something went wrong", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="invitations-h" className="rounded-lg border border-border">
      <header className="flex flex-col gap-0.5 border-b border-border px-4 py-3">
        <h2 id="invitations-h" className="text-sm font-semibold">
          Invitations
        </h2>
        <p className="text-[13px] text-fg-muted">
          Accept to add and upload traces to these collections. You are listed as a contributor only
          after you accept.
        </p>
      </header>
      <ul className="flex flex-col divide-y divide-border">
        {items.map((inv) => {
          const c = inv.collection;
          return (
            <li
              key={c.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-medium">
                  {c.visibility === "public" ? (
                    <Link
                      href={collectionPath(c.owner.username, c.name)}
                      className="hover:underline"
                    >
                      {c.title}
                    </Link>
                  ) : (
                    c.title
                  )}
                </span>
                <span className="inline-flex flex-wrap items-center gap-1 text-[13px] text-fg-subtle">
                  from <AuthorLink user={inv.invitedBy ?? c.owner} />
                  {c.visibility === "private" ? " · private collection" : null}
                </span>
              </div>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy === `decline:${c.id}`}
                  disabled={busy !== null}
                  onClick={() => respond(inv, false)}
                >
                  Decline
                </Button>
                <Button
                  size="sm"
                  loading={busy === `accept:${c.id}`}
                  disabled={busy !== null}
                  onClick={() => respond(inv, true)}
                >
                  Accept
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
