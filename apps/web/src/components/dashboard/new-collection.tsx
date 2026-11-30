"use client";

import type { CollectionSummary } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { PlusIcon } from "@/components/ui/icons";
import { Field, Input, Select } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

/** "New collection" button + dialog (POST /api/v1/collections), then opens the collection. */
export function NewCollectionButton() {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const c = await api<CollectionSummary>("/collections", {
        method: "POST",
        body: { title: title.trim(), visibility },
      });
      router.push(`/c/${c.id}`);
    } catch (err) {
      toast({
        title: "Could not create the collection",
        description: errorMessage(err),
        tone: "error",
      });
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon />
        New collection
      </Button>
      <Dialog open={open} onOpenChange={setOpen} title="New collection">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <Field label="Title" htmlFor="new-col-title">
            <Input
              id="new-col-title"
              required
              autoFocus
              maxLength={120}
              placeholder="e.g. Great Rust refactors"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field label="Visibility" htmlFor="new-col-vis">
            <Select
              id="new-col-vis"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as "public" | "private")}
            >
              <option value="public">Public — listed on your profile</option>
              <option value="private">Private — only you</option>
            </Select>
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={!title.trim()}>
              Create collection
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
