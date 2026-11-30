"use client";

import {
  COLLECTION_NAME_RE,
  type CollectionSummary,
  collectionNameFromTitle,
  collectionPath,
} from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { ApiClientError, api, errorMessage } from "@/lib/api-client";

/**
 * "New collection" dialog (POST /api/v1/collections). The repo name follows the title until the
 * user edits it. Without `onCreated` it opens the new collection's page.
 */
export function NewCollectionDialog({
  open,
  onOpenChange,
  username,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Shown as the `owner /` prefix of the name field. */
  username?: string;
  onCreated?: (c: CollectionSummary) => void;
}) {
  const [title, setTitle] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  useEffect(() => {
    if (!open) {
      setTitle("");
      setName("");
      setNameEdited(false);
      setDescription("");
      setVisibility("public");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const effectiveName = nameEdited ? name : collectionNameFromTitle(title);
  const nameValid = effectiveName === "" || COLLECTION_NAME_RE.test(effectiveName);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || !nameValid) return;
    setBusy(true);
    setError(null);
    try {
      const c = await api<CollectionSummary>("/collections", {
        method: "POST",
        body: {
          title: title.trim(),
          ...(effectiveName ? { name: effectiveName } : {}),
          description: description.trim() || null,
          visibility,
        },
      });
      onOpenChange(false);
      if (onCreated) onCreated(c);
      else {
        router.push(collectionPath(c.owner.username, c.name));
        router.refresh();
      }
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.code === "conflict"
          ? `${err.message}. Pick another name.`
          : errorMessage(err),
      );
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="New collection"
      description="A shareable, exportable set of traces, like a dataset repo."
    >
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
        <Field
          label="Name"
          htmlFor="new-col-name"
          hint={
            nameValid
              ? "Used in the URL. Lowercase letters, digits, '.', '_' and '-'."
              : "Use 1-64 lowercase letters, digits, '.', '_' or '-' (start with a letter or digit)."
          }
        >
          <div className="flex items-center gap-1.5">
            {username ? (
              <span className="shrink-0 font-mono text-sm text-fg-subtle">{username} /</span>
            ) : null}
            <Input
              id="new-col-name"
              maxLength={64}
              placeholder="great-rust-refactors"
              value={effectiveName}
              aria-invalid={!nameValid || undefined}
              className="font-mono"
              onChange={(e) => {
                setNameEdited(true);
                setName(e.target.value.toLowerCase());
              }}
            />
          </div>
        </Field>
        <Field label="Description" htmlFor="new-col-desc">
          <Textarea
            id="new-col-desc"
            maxLength={2000}
            rows={2}
            placeholder="Optional one-line summary"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label="Visibility" htmlFor="new-col-vis">
          <Select
            id="new-col-vis"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as "public" | "private")}
          >
            <option value="public">Public: listed in Explore and on your profile</option>
            <option value="private">Private: only you and contributors</option>
          </Select>
        </Field>
        {error ? (
          <p role="alert" className="text-sm text-danger-text">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!title.trim() || !nameValid}>
            Create collection
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
