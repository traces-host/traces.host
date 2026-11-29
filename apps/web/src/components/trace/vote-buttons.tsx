"use client";

import type { VoteResponse } from "@traces-host/api-contract";
import { useState, useTransition } from "react";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { cn } from "@/lib/cn";

export interface VoteState {
  upvotes: number;
  downvotes: number;
  myVote: 1 | -1 | null;
}

/** Pure optimistic transition for a vote click (exported for tests). */
export function nextVoteState(s: VoteState, clicked: 1 | -1): VoteState {
  const target = s.myVote === clicked ? null : clicked;
  let { upvotes, downvotes } = s;
  if (s.myVote === 1) upvotes--;
  if (s.myVote === -1) downvotes--;
  if (target === 1) upvotes++;
  if (target === -1) downvotes++;
  return { upvotes: Math.max(0, upvotes), downvotes: Math.max(0, downvotes), myVote: target };
}

/** Up/down votes with optimistic updates (PUT/DELETE /api/v1/traces/:id/vote). */
export function VoteButtons({
  traceId,
  initial,
  signedIn,
  disabledReason,
  compact = false,
}: {
  traceId: string;
  initial: VoteState;
  signedIn: boolean;
  /** Shown instead of voting (own trace, not eligible yet, not published). */
  disabledReason?: string | null;
  compact?: boolean;
}) {
  const [state, setState] = useState<VoteState>(initial);
  const [pending, startTransition] = useTransition();
  const { toast } = useToast();
  const disabled = !signedIn || Boolean(disabledReason) || pending;

  function vote(clicked: 1 | -1) {
    if (!signedIn) {
      toast({ title: "Sign in to vote" });
      return;
    }
    const before = state;
    const optimistic = nextVoteState(state, clicked);
    setState(optimistic);
    startTransition(async () => {
      try {
        const res = await api<VoteResponse>(
          `/traces/${encodeURIComponent(traceId)}/vote`,
          optimistic.myVote === null
            ? { method: "DELETE" }
            : { method: "PUT", body: { value: optimistic.myVote } },
        );
        setState({ upvotes: res.upvotes, downvotes: res.downvotes, myVote: res.myVote });
      } catch (err) {
        setState(before);
        toast({ title: "Vote not saved", description: errorMessage(err), tone: "error" });
      }
    });
  }

  const title = !signedIn ? "Sign in to vote" : (disabledReason ?? undefined);
  const btn = (active: boolean, tone: "up" | "down") =>
    cn(
      "inline-flex items-center gap-1.5 rounded-md border px-2.5 font-medium tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-60",
      compact ? "h-7 text-xs" : "h-8 text-sm",
      active
        ? tone === "up"
          ? "border-success/40 bg-success-subtle text-success-text"
          : "border-danger/40 bg-danger-subtle text-danger-text"
        : "border-border bg-bg text-fg-muted hover:bg-bg-muted hover:text-fg",
    );

  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of two toggle buttons
    <div
      className="inline-flex items-center gap-1.5"
      role="group"
      aria-label="Vote on this trace"
      title={title}
    >
      <button
        type="button"
        className={btn(state.myVote === 1, "up")}
        aria-pressed={state.myVote === 1}
        aria-label={`Upvote (${state.upvotes})`}
        disabled={disabled}
        onClick={() => vote(1)}
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden="true">
          <path d="M10 3.5 3.5 11h4v5.5h5V11h4L10 3.5Z" />
        </svg>
        {state.upvotes}
      </button>
      <button
        type="button"
        className={btn(state.myVote === -1, "down")}
        aria-pressed={state.myVote === -1}
        aria-label={`Downvote (${state.downvotes})`}
        disabled={disabled}
        onClick={() => vote(-1)}
      >
        <svg viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor" aria-hidden="true">
          <path d="M10 16.5 16.5 9h-4V3.5h-5V9h-4l6.5 7.5Z" />
        </svg>
        {state.downvotes}
      </button>
    </div>
  );
}
