import { collectionPath } from "@traces-host/api-contract";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { LikeButton } from "@/components/collection/like-button";
import { UploadHereButton } from "@/components/collection/upload-here";
import { ExportButton } from "@/components/export-panel";
import { Avatar } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { Callout } from "@/components/ui/callout";
import { DownloadIcon, ListIcon, LockIcon } from "@/components/ui/icons";
import { NavTabs } from "@/components/ui/tabs";
import { formatInt, formatRelative, pluralize } from "@/lib/format";
import { loadCollectionByName, metaDescription } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Params = { owner: string; name: string };
type Props = { params: Promise<Params>; children: ReactNode };

const decode = (p: Params) => ({
  owner: decodeURIComponent(p.owner),
  name: decodeURIComponent(p.name),
});

export async function generateMetadata({ params }: Omit<Props, "children">): Promise<Metadata> {
  const { owner, name } = decode(await params);
  try {
    const { detail } = await loadCollectionByName(owner, name);
    const path = collectionPath(detail.owner.username, detail.name);
    const description = metaDescription(
      detail.description,
      `${detail.title}: a collection of ${pluralize(detail.publishedCount ?? detail.itemCount, "coding-agent trace")} curated by @${detail.owner.username}.`,
    );
    const indexable = detail.visibility === "public" && !detail.hidden;
    const title = `${detail.owner.username}/${detail.name}`;
    return {
      title: detail.title === detail.name ? title : `${detail.title} (${title})`,
      description,
      alternates: { canonical: path },
      robots: indexable ? undefined : { index: false, follow: false },
      openGraph: { type: "website", title: detail.title, description, url: path },
      twitter: { card: "summary", title: detail.title, description },
    };
  } catch {
    return { title: "Collection not found", robots: { index: false } };
  }
}

export default async function CollectionLayout({ params, children }: Props) {
  const p = decode(await params);
  const base = `/c/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.name)}`;
  const { detail, redirected, viewer } = await orNotFound(
    loadCollectionByName(p.owner, p.name),
    base,
  );
  const path = collectionPath(detail.owner.username, detail.name);
  // Old name (renamed) or differently-cased owner: go to the canonical URL.
  if (redirected || detail.owner.username !== p.owner) redirect(path);

  const published = detail.publishedCount ?? 0;
  const tabs = [
    { href: path, label: "Card", exact: true },
    {
      href: `${path}/traces`,
      label: (
        <>
          Traces
          <span className="ml-1.5 text-fg-subtle tabular-nums">{formatInt(published)}</span>
        </>
      ),
    },
    ...(detail.role === "owner" ? [{ href: `${path}/settings`, label: "Settings" }] : []),
  ];

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {detail.hidden ? (
        <Callout tone="danger">
          <p>
            A moderator hid this collection. Only you and admins can see it; it doesn't appear in
            Explore.
          </p>
        </Callout>
      ) : null}
      <header className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <div className="flex min-w-0 flex-1 basis-96 flex-col gap-2">
            <p className="flex min-w-0 flex-wrap items-center gap-1.5 font-mono text-[15px]">
              {detail.visibility === "private" ? (
                <LockIcon className="h-4 w-4 text-fg-subtle" aria-label="Private" />
              ) : (
                <ListIcon className="h-4 w-4 text-fg-subtle" />
              )}
              <Link
                href={`/u/${encodeURIComponent(detail.owner.username)}`}
                className="inline-flex items-center gap-1.5 text-fg-muted hover:text-fg hover:underline"
              >
                <Avatar user={detail.owner} size={18} />
                {detail.owner.username}
              </Link>
              <span className="text-fg-subtle">/</span>
              <Link href={path} className="font-semibold text-fg hover:underline">
                {detail.name}
              </Link>
              {detail.visibility === "private" ? (
                <Badge tone="outline" className="ml-1 font-sans">
                  Private
                </Badge>
              ) : null}
            </p>
            <h1 className="text-2xl leading-tight font-semibold tracking-tight sm:text-[26px]">
              {detail.title}
            </h1>
            {detail.description ? (
              <p className="max-w-3xl whitespace-pre-line text-fg-muted">{detail.description}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-fg-subtle">
              {detail.tags.length ? (
                <span className="flex flex-wrap gap-1.5">
                  {detail.tags.map((t) => (
                    <Link
                      key={t}
                      href={`/explore/collections?tag=${encodeURIComponent(t)}`}
                      className="rounded-full bg-bg-muted px-2 py-0.5 text-xs text-fg-muted hover:text-fg"
                    >
                      {t}
                    </Link>
                  ))}
                </span>
              ) : null}
              <span
                className="inline-flex items-center gap-1 tabular-nums"
                title="Export downloads"
              >
                <DownloadIcon className="h-3.5 w-3.5" />
                {formatInt(detail.downloadCount)}
              </span>
              <span>updated {formatRelative(detail.updatedAt)}</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <LikeButton
              collectionId={detail.id}
              initial={{ likeCount: detail.likeCount, likedByMe: detail.likedByMe }}
              signedIn={Boolean(viewer)}
              isOwner={detail.role === "owner"}
            />
            {detail.role ? (
              <UploadHereButton owner={detail.owner.username} name={detail.name} />
            ) : null}
            <ExportButton collectionId={detail.id} signedIn={Boolean(viewer)} />
          </div>
        </div>
        <NavTabs items={tabs} />
      </header>
      {children}
    </div>
  );
}
