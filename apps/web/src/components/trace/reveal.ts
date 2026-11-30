"use client";

import { createContext, useContext, useEffect, useRef } from "react";

/**
 * Asks the collapsible parts of one row (tool calls, reasoning, subagents, "Show all N lines"
 * previews, diff folds) to open when they hold a redaction, so the draft review can jump to it.
 * `nonce` changes on every jump, so a part the reviewer closed again opens on the next one.
 */
export interface RevealRequest {
  nonce: number;
  /** Placeholder category to reveal; null reveals every placeholder. */
  category: string | null;
}

export const RevealContext = createContext<RevealRequest | null>(null);

/**
 * Calls `onReveal(category)` when a reveal request reaches this component: on each new request,
 * and on mount while one is active (parts that only render once their parent opened). The
 * callback checks whether it holds a matching placeholder and opens itself if so.
 */
export function useReveal(onReveal: (category: string | null) => void): void {
  const request = useContext(RevealContext);
  const latest = useRef(onReveal);
  latest.current = onReveal;
  const nonce = request?.nonce ?? null;
  const category = request?.category ?? null;
  useEffect(() => {
    if (nonce === null) return;
    latest.current(category);
  }, [nonce, category]);
}
