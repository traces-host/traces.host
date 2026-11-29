"use client";

import type { CollectionSummary } from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Label, Select } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

/** Inline "new collection" form (POST /api/v1/collections). */
export function NewCollectionForm() {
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
    <form
      onSubmit={submit}
      className="flex flex-wrap items-end gap-2 rounded-xl border border-border p-4"
    >
      <div className="flex min-w-48 flex-1 flex-col gap-1.5">
        <Label htmlFor="new-col-title">New collection</Label>
        <Input
          id="new-col-title"
          required
          maxLength={120}
          placeholder="e.g. Great Rust refactors"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="new-col-vis" className="sr-only">
          Visibility
        </Label>
        <Select
          id="new-col-vis"
          value={visibility}
          onChange={(e) => setVisibility(e.target.value as "public" | "private")}
        >
          <option value="public">Public</option>
          <option value="private">Private</option>
        </Select>
      </div>
      <Button type="submit" loading={busy}>
        Create
      </Button>
    </form>
  );
}
