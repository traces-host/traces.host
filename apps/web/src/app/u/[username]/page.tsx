import { toCollectionSummary, toPublicUser, toTraceCard } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CollectionCard } from "@/components/collection-card";
import {
  Avatar,
  MetaLine,
  RepBadge,
  TraceCardView,
  TraceList,
} from "@/components/trace/trace-card";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import { SectionHeader } from "@/components/ui/page-header";
import { formatDate, repTier } from "@/lib/format";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { loadUserByUsername } from "@/server/loaders";

type Props = {
  params: Promise<{ username: string }>;
  searchParams: Promise<{ cursor?: string | string[] }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { username } = await params;
  const user = await loadUserByUsername(decodeURIComponent(username)).catch(() => null);
  if (!user || user.bannedAt) return { title: "User not found", robots: { index: false } };
  const name = user.displayName ? `${user.displayName} (@${user.username})` : `@${user.username}`;
  const description = `Coding-agent traces shared by ${name} on traces.host. Reputation ${user.reputation}.`;
  return {
    title: name,
    description,
    alternates: { canonical: `/u/${user.username}` },
    openGraph: {
      type: "profile",
      title: name,
      description,
      url: `/u/${user.username}`,
      username: user.username,
    },
    twitter: { card: "summary", title: name, description },
  };
}

export default async function ProfilePage({ params, searchParams }: Props) {
  const { username } = await params;
  const sp = await searchParams;
  const cursor = typeof sp.cursor === "string" && sp.cursor.length <= 200 ? sp.cursor : undefined;
  const user = await loadUserByUsername(decodeURIComponent(username));
  if (!user || user.bannedAt) notFound();
  const services = await getServices();
  const viewer = await getViewerOrNull();
  let page: Awaited<ReturnType<typeof services.traces.listByOwner>>;
  try {
    page = await services.traces.listByOwner(user.id, viewer, {
      limit: 20,
      cursor,
      status: ["published"],
    });
  } catch {
    // bad cursor → first page
    page = await services.traces.listByOwner(user.id, viewer, { limit: 20, status: ["published"] });
  }
  const collections = (await services.collections.listByOwner(user.id, viewer)).map((c) =>
    toCollectionSummary(c.collection, c.owner, c),
  );
  const contributing = (await services.collections.listContributing(user.id, viewer)).map((c) =>
    toCollectionSummary(c.collection, c.owner, c),
  );
  const pub = toPublicUser(user);
  const isSelf = viewer?.userId === user.id;

  const tier = repTier(user.reputation);

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-wrap items-center gap-x-5 gap-y-4">
        <Avatar user={pub} size={64} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">
            {user.displayName ?? user.username}
          </h1>
          <MetaLine
            className="text-sm"
            items={[
              <span key="u">@{user.username}</span>,
              <span key="r" className="inline-flex items-center gap-1.5">
                <RepBadge reputation={user.reputation} />
                <span className="capitalize">{tier}</span>
              </span>,
              <span key="j">joined {formatDate(user.createdAt.toISOString())}</span>,
            ]}
          />
        </div>
        {isSelf ? (
          <Link
            href="/dashboard/traces"
            className={buttonClasses({ variant: "outline", size: "sm" })}
          >
            Manage my traces
          </Link>
        ) : null}
      </header>

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <section aria-labelledby="traces-h" className="flex min-w-0 flex-col gap-3">
          <SectionHeader id="traces-h" title="Published traces" />
          {page.items.length ? (
            <TraceList>
              {page.items.map((t) => (
                <li key={t.trace.id}>
                  <TraceCardView trace={toTraceCard(t)} />
                </li>
              ))}
            </TraceList>
          ) : (
            <EmptyState title={cursor ? "No more traces" : "No published traces yet"} />
          )}
          {cursor || page.nextCursor ? (
            <nav aria-label="Pagination" className="flex justify-between">
              {cursor ? (
                <Link
                  href={`/u/${encodeURIComponent(user.username)}`}
                  className={buttonClasses({ variant: "ghost", size: "sm" })}
                >
                  <ChevronLeftIcon />
                  Newest
                </Link>
              ) : (
                <span />
              )}
              {page.nextCursor ? (
                <Link
                  href={`/u/${encodeURIComponent(user.username)}?cursor=${encodeURIComponent(page.nextCursor)}`}
                  className={buttonClasses({ variant: "outline", size: "sm" })}
                >
                  Older
                  <ChevronRightIcon />
                </Link>
              ) : null}
            </nav>
          ) : null}
        </section>

        <section aria-labelledby="collections-h" className="flex flex-col gap-3">
          <SectionHeader id="collections-h" title="Collections" />
          {collections.length ? (
            <ul className="flex flex-col gap-2">
              {collections.map((c) => (
                <li key={c.id}>
                  <CollectionCard collection={c} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-fg-subtle">No public collections.</p>
          )}
          {contributing.length ? (
            <>
              <SectionHeader id="contributing-h" title="Contributes to" />
              <ul aria-labelledby="contributing-h" className="flex flex-col gap-2">
                {contributing.map((c) => (
                  <li key={c.id}>
                    <CollectionCard collection={c} showOwner />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
