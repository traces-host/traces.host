"use client";

import type { SearchResponse, TraceCard } from "@traces-host/api-contract";
import { useState } from "react";
import { AddToCollection } from "@/components/trace/trace-actions";
import { TraceCardView } from "@/components/trace/trace-card";
import { VoteButtons } from "@/components/trace/vote-buttons";
import { Button, Spinner } from "@/components/ui/button";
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
      <div className="rounded-xl border border-dashed border-border-strong p-10 text-center text-fg-muted">
        No traces match these filters. Try removing some, or include hidden low-quality traces.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-3">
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
                  <AddToCollection traceId={t.id} signedIn={Boolean(viewerId)} size="icon-sm" />
                </>
              }
            />
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className="text-sm text-danger-text">
          {error}
        </p>
      ) : null}
      {cursor ? (
        <div className="flex justify-center pt-2">
          <Button variant="outline" onClick={loadMore} disabled={loading}>
            {loading ? <Spinner /> : null} Load more
          </Button>
        </div>
      ) : (
        <p className="pt-2 text-center text-sm text-fg-subtle">End of results</p>
      )}
    </div>
  );
}
