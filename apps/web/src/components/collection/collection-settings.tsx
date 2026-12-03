"use client";

import {
  COLLECTION_NAME_RE,
  COLLECTION_README_MAX,
  type CollectionDetail,
  type CollectionMember,
  type CollectionSummary,
  collectionPath,
  type PublicUser,
} from "@traces-host/api-contract";
import { useRouter } from "next/navigation";
import { type ReactNode, useState } from "react";
import { Markdown } from "@/components/trace/markdown";
import { AuthorLink } from "@/components/trace/trace-card";
import { Button } from "@/components/ui/button";
import { Field, FieldHint, Input, Select, Textarea } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";

const README_TEMPLATE = `## What's in it

Describe the traces in this collection: tasks, agents, languages, how they were picked.

## Intended use

What is this dataset good for (fine-tuning, evals, studying tool use…)?

## Curation

How traces were selected, and anything a user should know about quality or gaps.
`;

/** Parses "a, b c" into normalized tags (the server validates them again). */
export function parseTags(input: string): string[] {
  return [
    ...new Set(
      input
        .split(/[\s,]+/)
        .map((t) => t.trim().toLowerCase().replace(/^#/, ""))
        .filter(Boolean),
    ),
  ];
}

function Panel({
  id,
  title,
  description,
  children,
  danger = false,
}: {
  id?: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  danger?: boolean;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id ?? title}-h`}
      className={`scroll-mt-24 rounded-lg border ${danger ? "border-danger/40" : "border-border"}`}
    >
      <header className="flex flex-col gap-0.5 border-b border-border px-4 py-3">
        <h2 id={`${id ?? title}-h`} className="text-sm font-semibold">
          {title}
        </h2>
        {description ? <p className="text-[13px] text-fg-muted">{description}</p> : null}
      </header>
      <div className="flex flex-col gap-4 p-4">{children}</div>
    </section>
  );
}

/** Owner settings: details, README, rename, contributors and invitations, and deletion. */
export function CollectionSettings({
  collection,
  invited: initialInvited = [],
}: {
  collection: CollectionDetail;
  /** Users invited to contribute who haven't accepted yet. */
  invited?: PublicUser[];
}) {
  const { toast } = useToast();
  const router = useRouter();
  const idPath = `/collections/${encodeURIComponent(collection.id)}`;
  const [busy, setBusy] = useState<string | null>(null);

  const [title, setTitle] = useState(collection.title);
  const [description, setDescription] = useState(collection.description ?? "");
  const [tags, setTags] = useState(collection.tags.join(", "));
  const [visibility, setVisibility] = useState(collection.visibility);
  const [readme, setReadme] = useState(collection.readme ?? "");
  const [preview, setPreview] = useState(false);
  const [name, setName] = useState(collection.name);
  const [member, setMember] = useState("");
  const [contributors, setContributors] = useState(collection.contributors);
  const [invited, setInvited] = useState(initialInvited);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function patch(key: string, body: Record<string, unknown>, success: string) {
    setBusy(key);
    try {
      const c = await api<CollectionSummary>(idPath, { method: "PATCH", body });
      toast({ title: success, tone: "success" });
      return c;
    } catch (err) {
      toast({ title: "Not saved", description: errorMessage(err), tone: "error" });
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function saveGeneral(e: React.FormEvent) {
    e.preventDefault();
    const c = await patch(
      "general",
      {
        title: title.trim(),
        description: description.trim() || null,
        tags: parseTags(tags),
        visibility,
      },
      "Collection updated",
    );
    if (c) router.refresh();
  }

  async function saveReadme(e: React.FormEvent) {
    e.preventDefault();
    const c = await patch("readme", { readme: readme.trim() ? readme : null }, "README saved");
    if (c) router.refresh();
  }

  const nameValid = COLLECTION_NAME_RE.test(name);
  async function rename(e: React.FormEvent) {
    e.preventDefault();
    if (!nameValid || name === collection.name) return;
    const c = await patch("rename", { name }, "Collection renamed");
    if (c) {
      router.replace(`${collectionPath(c.owner.username, c.name)}/settings`);
      router.refresh();
    }
  }

  async function addMember(e: React.FormEvent) {
    e.preventDefault();
    const username = member.trim().replace(/^@/, "");
    if (!username) return;
    setBusy("member");
    try {
      const m = await api<CollectionMember>(`${idPath}/members`, {
        method: "POST",
        body: { username },
      });
      const add = (prev: PublicUser[]) =>
        prev.some((u) => u.id === m.user.id) ? prev : [...prev, m.user];
      if (m.status === "invited") setInvited(add);
      else setContributors(add);
      setMember("");
      toast(
        m.status === "invited"
          ? {
              title: `Invited @${m.user.username}`,
              description: "They become a contributor once they accept on their dashboard.",
              tone: "success",
            }
          : { title: `@${m.user.username} is already a contributor`, tone: "success" },
      );
      router.refresh();
    } catch (err) {
      toast({ title: "Invitation not sent", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function removeMember(userId: string) {
    setBusy(`rm:${userId}`);
    try {
      await api(`${idPath}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
      setContributors((prev) => prev.filter((u) => u.id !== userId));
      setInvited((prev) => prev.filter((u) => u.id !== userId));
      router.refresh();
    } catch (err) {
      toast({ title: "Not removed", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await api(idPath, { method: "DELETE" });
      toast({ title: "Collection deleted", tone: "success" });
      router.push("/dashboard/collections");
      router.refresh();
    } catch (err) {
      toast({ title: "Delete failed", description: errorMessage(err), tone: "error" });
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <Panel title="Details">
        <form onSubmit={saveGeneral} className="flex flex-col gap-4">
          <Field label="Title" htmlFor="col-title">
            <Input
              id="col-title"
              required
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field label="Description" htmlFor="col-desc" hint="One or two sentences shown on cards.">
            <Textarea
              id="col-desc"
              maxLength={2000}
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Field
            label="Tags"
            htmlFor="col-tags"
            hint="Up to 10, separated by commas: lowercase letters, digits and '-'."
          >
            <Input
              id="col-tags"
              value={tags}
              placeholder="rust, evals, refactoring"
              onChange={(e) => setTags(e.target.value)}
            />
          </Field>
          <Field label="Visibility" htmlFor="col-vis">
            <Select
              id="col-vis"
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as typeof visibility)}
            >
              <option value="public">Public: listed in Explore and on your profile</option>
              <option value="private">Private: only you and contributors</option>
            </Select>
            <FieldHint>
              Collections only ever show published traces to others; drafts stay visible to their
              uploader.
            </FieldHint>
          </Field>
          <Button type="submit" className="self-end" loading={busy === "general"}>
            Save
          </Button>
        </form>
      </Panel>

      <Panel
        id="readme"
        title="README"
        description="Markdown shown on the collection's Card tab and included as the dataset card in exports."
      >
        <form onSubmit={saveReadme} className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={preview ? "ghost" : "secondary"}
              onClick={() => setPreview(false)}
              aria-pressed={!preview}
            >
              Write
            </Button>
            <Button
              type="button"
              size="sm"
              variant={preview ? "secondary" : "ghost"}
              onClick={() => setPreview(true)}
              aria-pressed={preview}
            >
              Preview
            </Button>
            <span className="flex-1" />
            {!readme.trim() ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setReadme(README_TEMPLATE)}
              >
                Insert template
              </Button>
            ) : null}
          </div>
          {preview ? (
            <div className="min-h-48 rounded-md border border-border px-4 py-3">
              {readme.trim() ? (
                <Markdown text={readme} className="prose-th" />
              ) : (
                <p className="text-sm text-fg-subtle">Nothing to preview.</p>
              )}
            </div>
          ) : (
            <Textarea
              aria-label="README markdown"
              value={readme}
              maxLength={COLLECTION_README_MAX}
              rows={14}
              className="font-mono text-[13px]"
              onChange={(e) => setReadme(e.target.value)}
            />
          )}
          <Button type="submit" className="self-end" loading={busy === "readme"}>
            Save README
          </Button>
        </form>
      </Panel>

      <Panel
        id="contributors"
        title="Contributors"
        description="Contributors can upload into this collection and add traces. They can remove only what they added; settings stay yours. People you invite become contributors once they accept."
      >
        {contributors.length ? (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {contributors.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <AuthorLink user={u} showRep />
                <Button
                  size="sm"
                  variant="danger-ghost"
                  loading={busy === `rm:${u.id}`}
                  onClick={() => removeMember(u.id)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-fg-subtle">No contributors yet.</p>
        )}
        {invited.length ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-[13px] font-medium text-fg-muted">Invited, not accepted yet</h3>
            <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
              {invited.map((u) => (
                <li
                  key={u.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <AuthorLink user={u} />
                  <Button
                    size="sm"
                    variant="danger-ghost"
                    loading={busy === `rm:${u.id}`}
                    onClick={() => removeMember(u.id)}
                  >
                    Cancel invitation
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <form onSubmit={addMember} className="flex gap-2">
          <Input
            aria-label="Username to invite"
            placeholder="username"
            maxLength={100}
            value={member}
            onChange={(e) => setMember(e.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            loading={busy === "member"}
            disabled={!member.trim()}
          >
            Invite
          </Button>
        </form>
      </Panel>

      <Panel
        id="rename"
        title="Rename"
        description="Changes the URL. Links to the old name keep redirecting here unless you reuse it."
      >
        <form onSubmit={rename} className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <span className="shrink-0 font-mono text-sm text-fg-subtle">
              {collection.owner.username} /
            </span>
            <Input
              aria-label="New name"
              value={name}
              maxLength={64}
              className="font-mono"
              aria-invalid={!nameValid || undefined}
              onChange={(e) => setName(e.target.value.toLowerCase())}
            />
            <Button
              type="submit"
              variant="outline"
              loading={busy === "rename"}
              disabled={!nameValid || name === collection.name}
            >
              Rename
            </Button>
          </div>
          {!nameValid ? (
            <FieldHint className="text-danger-text">
              Use 1-64 lowercase letters, digits, '.', '_' or '-' (start with a letter or digit).
            </FieldHint>
          ) : null}
        </form>
      </Panel>

      <Panel title="Danger zone" danger>
        <div className="flex flex-wrap items-center gap-3">
          <p className="flex-1 text-sm text-fg-muted">
            Deleting removes the collection, its likes and contributor list. The traces themselves
            are not deleted.
          </p>
          {confirmDelete ? (
            <span className="flex items-center gap-2">
              <span className="text-sm text-danger-text">Delete for good?</span>
              <Button variant="danger" size="sm" onClick={remove} loading={busy === "delete"}>
                Yes, delete
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                No
              </Button>
            </span>
          ) : (
            <Button variant="danger-outline" size="sm" onClick={() => setConfirmDelete(true)}>
              Delete collection
            </Button>
          )}
        </div>
      </Panel>
    </div>
  );
}
