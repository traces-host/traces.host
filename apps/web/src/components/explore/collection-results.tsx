"use client";

import type { CollectionSearchResponse, CollectionSummary } from "@traces-host/api-contract";
import { useState } from "react";
import { CollectionCard } from "@/components/collection-card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { api, errorMessage } from "@/lib/api-client";

/** Collection grid + cursor "Load more" (GET /api/v1/collections/search with the same params). */
export function CollectionResults({
  initial,
  params,
}: {
  initial: CollectionSearchResponse;
  params: Record<string, string>;
}) {
  const [items, setItems] = useState<CollectionSummary[]>(initial.items);
  const [cursor, setCursor] = useState<string | null>(initial.nextCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadMore() {
    if (!cursor) return;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ ...params, cursor });
      const page = await api<CollectionSearchResponse>(`/collections/search?${qs.toString()}`);
      setItems((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        return [...prev, ...page.items.filter((c) => !seen.has(c.id))];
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
      <EmptyState title="No collections found">
        Collections appear here once they're public and hold at least one published trace.
      </EmptyState>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((c) => (
          <li key={c.id}>
            <CollectionCard collection={c} showOwner />
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className="text-center text-sm text-danger-text">
          {error}
        </p>
      ) : null}
      {cursor ? (
        <div className="flex justify-center">
          <Button variant="outline" onClick={loadMore} loading={loading}>
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
