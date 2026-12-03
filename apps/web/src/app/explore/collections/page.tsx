import {
  COLLECTION_SORTS,
  CollectionSearchQuery,
  type CollectionSearchResponse,
  type CollectionSort,
} from "@traces-host/api-contract";
import { toCollectionSummary } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { CollectionResults } from "@/components/explore/collection-results";
import { SearchLimitedNotice } from "@/components/explore/search-limited";
import { Button } from "@/components/ui/button";
import { SearchIcon } from "@/components/ui/icons";
import { Input, Label } from "@/components/ui/input";
import { SegmentedNav } from "@/components/ui/segmented";
import { getServices } from "@/server/context";
import { limitPageSearch } from "@/server/page-limits";

export const metadata: Metadata = {
  title: "Explore collections",
  description:
    "Browse public collections of coding-agent traces: curated, exportable datasets on traces.host.",
};

const SORT_LABELS: Record<CollectionSort, string> = {
  trending: "Trending",
  likes: "Most liked",
  traces: "Most traces",
  updated: "Recently updated",
};

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function href(params: Record<string, string>, patch: Record<string, string | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...params, ...patch })) if (v) qs.set(k, v);
  const s = qs.toString();
  return s ? `/explore/collections?${s}` : "/explore/collections";
}

export default async function ExploreCollectionsPage({ searchParams }: Props) {
  const raw = await searchParams;
  const params: Record<string, string> = {};
  for (const key of ["q", "tag", "owner", "sort"] as const) {
    const v = raw[key];
    const s = (Array.isArray(v) ? v[0] : v)?.trim();
    if (s) params[key] = s;
  }
  const parsed = CollectionSearchQuery.safeParse(params);
  const query = parsed.success ? parsed.data : CollectionSearchQuery.parse({});
  // Same per-IP limit as GET /api/v1/collections/search, for searches the URL asks for.
  const limited = Object.keys(params).length > 0 ? await limitPageSearch("collectionSearch") : null;
  let result: CollectionSearchResponse = { items: [], nextCursor: null };
  if (!limited) {
    const services = await getServices();
    const r = await services.collections.search(query);
    result = {
      items: r.items.map((i) => toCollectionSummary(i.collection, i.owner, i)),
      nextCursor: r.nextCursor,
    };
  }
  const forward = { ...params, sort: query.sort };

  return (
    <div className="flex flex-col gap-5">
      <p className="text-fg-muted">
        Curated, exportable sets of published traces. Like the ones you find useful.
      </p>
      <search>
        <form method="get" action="/explore/collections" className="flex gap-2">
          {params.sort ? <input type="hidden" name="sort" value={params.sort} /> : null}
          {params.tag ? <input type="hidden" name="tag" value={params.tag} /> : null}
          {params.owner ? <input type="hidden" name="owner" value={params.owner} /> : null}
          <Label htmlFor="cq" className="sr-only">
            Search collections
          </Label>
          <div className="relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fg-subtle" />
            <Input
              id="cq"
              name="q"
              type="search"
              placeholder="Search names, titles, descriptions, tags and owners"
              defaultValue={params.q ?? ""}
              className="h-10 pl-9 text-[15px]"
              maxLength={200}
            />
          </div>
          <Button type="submit" size="lg" variant="secondary">
            Search
          </Button>
        </form>
      </search>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <SegmentedNav
          label="Sort"
          items={COLLECTION_SORTS.map((s) => ({
            href: href(params, { sort: s === "trending" ? null : s }),
            label: SORT_LABELS[s],
            current: query.sort === s,
          }))}
        />
        {params.tag || params.owner ? (
          <span className="flex items-center gap-2 text-[13px] text-fg-muted">
            {params.tag ? <span>tag: {params.tag}</span> : null}
            {params.owner ? <span>owner: {params.owner}</span> : null}
            <Link
              href={href(params, { tag: null, owner: null })}
              className="text-fg-subtle underline hover:text-fg"
            >
              clear
            </Link>
          </span>
        ) : null}
      </div>
      {limited ? (
        <SearchLimitedNotice retryAfterSec={limited.retryAfterSec} />
      ) : (
        <CollectionResults key={href(forward, {})} initial={result} params={forward} />
      )}
    </div>
  );
}
