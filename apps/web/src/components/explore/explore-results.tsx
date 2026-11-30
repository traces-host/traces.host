"use client";

import type { SearchResponse, TraceCard } from "@traces-host/api-contract";
import { useState } from "react";
import { AddToCollection } from "@/components/trace/trace-actions";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { VoteButtons } from "@/components/trace/vote-buttons";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SearchIcon } from "@/components/ui/icons";
import { api, errorMessage } from "@/lib/api-client";

/** Result cards + cursor "Load more" (GET /api/v1/traces with the same params). */
export function ExploreResults({
  initial,
  params,
  viewerId,
}: {
  initial: SearchResponse;
  params: Record<string, string>;
  viewerId: string | null;
}) {
  const [items, setItems] = useState<TraceCard[]>(initial.items);
  const [cursor, setCursor] = useState<string | null>(initial.nextCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadMore() {
    if (!cursor) return;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ ...params, cursor });
      const page = await api<SearchResponse>(`/traces?${qs.toString()}`);
      setItems((prev) => {
        const seen = new Set(prev.map((t) => t.id));
        return [...prev, ...page.items.filter((t) => !seen.has(t.id))];
      });
      setCursor(page.nextCursor);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  if (!items.length) {
    return (
      <EmptyState title="No traces match these filters" icon={<SearchIcon />}>
        Try removing a few filters, or include hidden low-quality traces.
      </EmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <TraceList>
        {items.map((t) => (
          <li key={t.id}>
            <TraceCardView
              trace={t}
              actions={
                <>
                  <VoteButtons
                    compact
                    traceId={t.id}
                    signedIn={Boolean(viewerId)}
                    disabledReason={
                      viewerId === t.author.id ? "You can't vote on your own trace" : null
                    }
                    initial={{ upvotes: t.upvotes, downvotes: t.downvotes, myVote: t.myVote }}
                  />
                  <AddToCollection traceId={t.id} signedIn={Boolean(viewerId)} size="icon-xs" />
                </>
              }
            />
          </li>
        ))}
      </TraceList>
      {error ? (
        <p role="alert" className="text-center text-body-medium text-error">
          {error}
        </p>
      ) : null}
      {cursor ? (
        <div className="flex justify-center">
          <Button variant="outline" onClick={loadMore} loading={loading}>
            Load more
          </Button>
        </div>
      ) : items.length > 10 ? (
        <p className="text-center text-body-medium text-on-surface-subtle">
          You've reached the end.
        </p>
      ) : null}
    </div>
  );
}
