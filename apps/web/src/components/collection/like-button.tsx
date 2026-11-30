"use client";

import type { LikeResponse } from "@traces-host/api-contract";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { HeartIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";
import { api, errorMessage } from "@/lib/api-client";
import { formatInt } from "@/lib/format";

/** Like toggle (PUT/DELETE /collections/:id/like) with an optimistic count. */
export function LikeButton({
  collectionId,
  initial,
  signedIn,
  isOwner,
}: {
  collectionId: string;
  initial: LikeResponse;
  signedIn: boolean;
  isOwner: boolean;
}) {
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();

  async function toggle() {
    if (!signedIn) {
      toast({ title: "Sign in to like collections" });
      return;
    }
    if (isOwner) {
      toast({ title: "You can't like your own collection" });
      return;
    }
    const before = state;
    const liked = !state.likedByMe;
    setState({ likedByMe: liked, likeCount: Math.max(0, state.likeCount + (liked ? 1 : -1)) });
    setBusy(true);
    try {
      setState(
        await api<LikeResponse>(`/collections/${encodeURIComponent(collectionId)}/like`, {
          method: liked ? "PUT" : "DELETE",
        }),
      );
    } catch (err) {
      setState(before);
      toast({ title: "Like not saved", description: errorMessage(err), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={toggle}
      disabled={busy}
      aria-pressed={state.likedByMe}
      title={isOwner ? "Likes" : state.likedByMe ? "Unlike" : "Like"}
    >
      <HeartIcon filled={state.likedByMe} className={state.likedByMe ? "text-danger-text" : ""} />
      <span className="tabular-nums">{formatInt(state.likeCount)}</span>
      <span className="sr-only">{state.likeCount === 1 ? "like" : "likes"}</span>
    </Button>
  );
}
