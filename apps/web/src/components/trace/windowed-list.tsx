"use client";

import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { anchorAdjustment, buildOffsets, computeWindow, indexAt } from "@/lib/windowing";

/** Below this many items everything is rendered (keeps find-in-page working for small traces). */
export const WINDOWING_THRESHOLD = 150;

export interface WindowedListHandle {
  scrollToIndex: (index: number) => void;
}

/**
 * Variable-height windowed list over the page scroll. Item heights start as estimates and are
 * corrected with ResizeObserver; scroll position is anchored when items above the viewport
 * change size, so expanding/collapsing doesn't make the page jump.
 */
export function WindowedList<T>({
  items,
  getKey,
  estimate,
  renderItem,
  gap = 16,
  gapAfter,
  overscanPx = 1200,
  onReady,
}: {
  items: T[];
  getKey: (item: T, index: number) => string;
  estimate: (item: T) => number;
  renderItem: (item: T, index: number) => ReactNode;
  gap?: number;
  /** Per-item spacing below item `index` (defaults to `gap`). */
  gapAfter?: (index: number) => number;
  overscanPx?: number;
  onReady?: (handle: WindowedListHandle) => void;
}) {
  const windowed = items.length > WINDOWING_THRESHOLD;
  const containerRef = useRef<HTMLDivElement>(null);
  const heights = useMemo(() => {
    const h = new Float64Array(items.length);
    items.forEach((it, i) => {
      h[i] = estimate(it) + (gapAfter ? gapAfter(i) : gap);
    });
    return h;
  }, [items, estimate, gap, gapAfter]);
  const [version, setVersion] = useState(0);
  const offsets = useMemo(() => {
    void version;
    return buildOffsets(heights);
  }, [heights, version]);
  const [range, setRange] = useState(() => ({ start: 0, end: Math.min(items.length, 40) }));
  const observer = useRef<ResizeObserver | null>(null);
  const nodes = useRef(new Map<Element, number>());
  const pending = useRef(new Map<number, number>());
  const frame = useRef<number | null>(null);
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const listTop = useCallback(() => {
    const el = containerRef.current;
    if (!el) return 0;
    return el.getBoundingClientRect().top + window.scrollY;
  }, []);

  const recompute = useCallback(() => {
    if (!windowed) return;
    const w = computeWindow({
      offsets,
      scrollTop: window.scrollY - listTop(),
      viewportHeight: window.innerHeight,
      overscanPx,
      minItems: 10,
    });
    setRange((r) => (r.start === w.start && r.end === w.end ? r : { start: w.start, end: w.end }));
  }, [offsets, overscanPx, listTop, windowed]);

  // Flush measured heights once per frame; keep the first visible item anchored.
  const flush = useCallback(() => {
    frame.current = null;
    if (pending.current.size === 0) return;
    const firstVisible = indexAt(offsets, Math.max(0, window.scrollY - listTop()));
    let adjust = 0;
    let changed = false;
    for (const [i, h] of pending.current) {
      // The measured wrapper includes its bottom gap padding.
      const next = h;
      const prev = heights[i] ?? next;
      if (Math.abs(prev - next) >= 1) {
        adjust += anchorAdjustment(i, prev, next, firstVisible);
        heights[i] = next;
        changed = true;
      }
    }
    pending.current.clear();
    if (changed) {
      if (adjust !== 0 && window.scrollY > listTop()) window.scrollBy(0, adjust);
      setVersion((v) => v + 1);
    }
  }, [offsets, heights, listTop]);

  useEffect(() => {
    if (!windowed) return;
    observer.current = new ResizeObserver((entries) => {
      for (const e of entries) {
        const i = nodes.current.get(e.target);
        if (i === undefined) continue;
        const h = e.borderBoxSize?.[0]?.blockSize ?? (e.target as HTMLElement).offsetHeight;
        pending.current.set(i, h);
      }
      if (frame.current === null) frame.current = requestAnimationFrame(flush);
    });
    for (const el of nodes.current.keys()) observer.current.observe(el);
    return () => {
      observer.current?.disconnect();
      observer.current = null;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [windowed, flush]);

  useEffect(() => {
    if (!windowed) return;
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        recompute();
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    recompute();
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [windowed, recompute]);

  const scrollToIndex = useCallback(
    (index: number) => {
      const i = Math.max(0, Math.min(items.length - 1, index));
      const y = listTop() + (windowed ? (offsets[i] ?? 0) : 0) - 80;
      if (!windowed) {
        const el = containerRef.current?.querySelector<HTMLElement>(`[data-row-index="${i}"]`);
        el?.scrollIntoView({ block: "start" });
        return;
      }
      window.scrollTo({ top: y });
      // Heights near the target get measured after render; settle once more.
      requestAnimationFrame(() => {
        const el = containerRef.current?.querySelector<HTMLElement>(`[data-row-index="${i}"]`);
        el?.scrollIntoView({ block: "start" });
      });
    },
    [items.length, listTop, offsets, windowed],
  );

  useEffect(() => {
    onReady?.({ scrollToIndex });
  }, [onReady, scrollToIndex]);

  const measureRef = useCallback(
    (index: number) => (el: HTMLDivElement | null) => {
      if (!el) return;
      nodes.current.set(el, index);
      observer.current?.observe(el);
    },
    [],
  );

  // Drop detached nodes from the observer after each render.
  useLayoutEffect(() => {
    for (const el of [...nodes.current.keys()]) {
      if (!el.isConnected) {
        observer.current?.unobserve(el);
        nodes.current.delete(el);
      }
    }
  });

  if (!windowed) {
    return (
      <div ref={containerRef} className="flex flex-col">
        {items.map((it, i) => (
          <div
            key={getKey(it, i)}
            data-row-index={i}
            style={{ paddingBottom: i < items.length - 1 ? (gapAfter ? gapAfter(i) : gap) : 0 }}
          >
            {renderItem(it, i)}
          </div>
        ))}
      </div>
    );
  }

  const start = Math.min(range.start, items.length);
  const end = Math.min(range.end, items.length);
  const padTop = offsets[start] ?? 0;
  const total = offsets[items.length] ?? 0;
  const padBottom = Math.max(0, total - (offsets[end] ?? total));

  return (
    <div ref={containerRef} style={{ paddingTop: padTop, paddingBottom: padBottom }}>
      {items.slice(start, end).map((it, k) => {
        const i = start + k;
        return (
          <div
            key={getKey(it, i)}
            ref={measureRef(i)}
            data-row-index={i}
            style={{ paddingBottom: gapAfter ? gapAfter(i) : gap }}
          >
            {renderItem(it, i)}
          </div>
        );
      })}
    </div>
  );
}
