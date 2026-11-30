"use client";

import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import { categoryLabel } from "@/lib/placeholders";
import {
  buildRedactionIndex,
  nextRedactionTarget,
  type RedactionCursor,
  type RedactionIndex,
  type RedactionStops,
  redactionPosition,
  redactionStops,
} from "@/lib/redaction-index";
import type { TraceRow } from "@/lib/trace-rows";
import type { RevealRequest } from "./reveal";
import type { WindowedListHandle } from "./windowed-list";

/** Outline on the chip the reviewer is on; kept when the chip's DOM node is replaced. */
const CURRENT_ATTR = "data-redaction-current";
/** One-off pulse when landing on a chip (not repeated when the marker is re-applied). */
const FLASH_ATTR = "data-redaction-flash";
/** Rows whose bottom edge is above this (site header + viewer toolbar) count as scrolled past. */
const TOOLBAR_BOTTOM_PX = 120;

function findRow(list: HTMLElement, row: number): HTMLElement | null {
  return list.querySelector<HTMLElement>(`[data-row-index="${row}"]`);
}

/** Chips the reviewer can land on in one row: visible, and not a tool header's duplicate. */
function rowChips(rowEl: HTMLElement, category: string | null): HTMLElement[] {
  const selector =
    category === null ? "[data-redaction]" : `[data-redaction="${CSS.escape(category)}"]`;
  return Array.from(rowEl.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !el.closest('[data-redaction-nav="skip"]') && el.getClientRects().length > 0,
  );
}

/** Index of the first row on screen below the sticky toolbar. */
function firstVisibleRow(list: HTMLElement): number {
  for (const el of list.querySelectorAll<HTMLElement>("[data-row-index]")) {
    if (el.getBoundingClientRect().bottom > TOOLBAR_BOTTOM_PX)
      return Number.parseInt(el.dataset.rowIndex ?? "0", 10);
  }
  return 0;
}

function markChip(ref: { current: HTMLElement | null }, el: HTMLElement | null, flash: boolean) {
  if (ref.current && ref.current !== el) {
    ref.current.removeAttribute(CURRENT_ATTR);
    ref.current.removeAttribute(FLASH_ATTR);
  }
  ref.current = el;
  if (!el) return;
  if (flash) {
    // Re-adding the attribute after a reflow restarts the animation on the same chip.
    el.removeAttribute(FLASH_ATTR);
    void el.offsetWidth;
    el.setAttribute(FLASH_ATTR, "");
  }
  el.setAttribute(CURRENT_ATTR, "");
}

/**
 * Waits for a row to render and finish revealing (parts open over a few frames), then returns
 * its chips. Gives up after ~1.5 s and returns whatever is there.
 */
function settleChips(
  list: HTMLElement,
  row: number,
  category: string | null,
  cancelled: () => boolean,
): Promise<HTMLElement[]> {
  return new Promise((resolve) => {
    let frames = 0;
    let stable = 0;
    let last = -1;
    const tick = () => {
      if (cancelled()) return resolve([]);
      frames++;
      const rowEl = findRow(list, row);
      const chips = rowEl ? rowChips(rowEl, category) : [];
      const count = rowEl ? chips.length : -1;
      stable = count === last ? stable + 1 : 0;
      last = count;
      const settled = rowEl !== null && (chips.length > 0 ? stable >= 3 : stable >= 12);
      if (settled || frames >= 90) return resolve(chips);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.closest('input, textarea, select, [role="dialog"]') !== null;
}

export interface RedactionNav {
  index: RedactionIndex | null;
  stops: RedactionStops | null;
  category: string | null;
  setCategory: (category: string | null) => void;
  /** 1-based position among the filtered redactions, once the reviewer has jumped. */
  position: number | null;
  /** The current redaction couldn't be found on the page. */
  missing: boolean;
  go: (dir: 1 | -1) => void;
  /** The row being revealed, and the request its parts receive. */
  reveal: { row: number; request: RevealRequest } | null;
}

/**
 * Prev/next redaction navigation for the draft review. Rows come from the trace data (see
 * redaction-index.ts); within a row it steps through the chips on the page after asking the
 * row's collapsed parts to open. `n` / Shift+N step forwards / backwards.
 */
export function useRedactionNav({
  rows,
  enabled,
  listRef,
  handle,
}: {
  rows: TraceRow[];
  enabled: boolean;
  listRef: RefObject<HTMLDivElement | null>;
  handle: RefObject<WindowedListHandle | null>;
}): RedactionNav {
  const index = useMemo(() => (enabled ? buildRedactionIndex(rows) : null), [enabled, rows]);
  const [category, setCategory] = useState<string | null>(null);
  const stops = useMemo(() => (index ? redactionStops(index, category) : null), [index, category]);
  const [cursor, setCursor] = useState<RedactionCursor | null>(null);
  const [reveal, setReveal] = useState<RedactionNav["reveal"]>(null);
  const [missing, setMissing] = useState(false);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const currentEl = useRef<HTMLElement | null>(null);
  const seq = useRef(0);

  // A new revision can drop the filtered category entirely; fall back to all redactions.
  useEffect(() => {
    if (category !== null && index && !index.categories.some((c) => c.category === category))
      setCategory(null);
  }, [index, category]);

  // New content or a new filter: start over.
  useEffect(() => {
    void stops;
    seq.current++;
    setCursor(null);
    setReveal(null);
    setMissing(false);
    markChip(currentEl, null, false);
  }, [stops]);

  const go = useCallback(
    (dir: 1 | -1) => {
      const list = listRef.current;
      if (!stops || stops.total === 0 || !list) return;
      const cur = cursorRef.current;
      const target = nextRedactionTarget(stops, cur, dir, cur ? 0 : firstVisibleRow(list));
      if (!target) return;
      const row = stops.rows[target.stop]!;
      const token = ++seq.current;
      const land = (chips: HTMLElement[], chip: number) => {
        const el = chips[chip]!;
        markChip(currentEl, el, true);
        el.setAttribute("tabindex", "-1");
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "center", inline: "nearest" });
        setMissing(false);
        setCursor({ stop: target.stop, chip, chips: chips.length });
      };

      // Same row: its parts are already open.
      if (cur && target.stop === cur.stop && typeof target.chip === "number") {
        const rowEl = findRow(list, row);
        const chips = rowEl ? rowChips(rowEl, category) : [];
        if (chips[target.chip]) return land(chips, target.chip);
      }

      setReveal({ row, request: { nonce: token, category } });
      handle.current?.scrollToIndex(row);
      void settleChips(list, row, category, () => seq.current !== token).then((chips) => {
        if (seq.current !== token) return;
        if (chips.length === 0) {
          markChip(currentEl, null, false);
          setMissing(true);
          setCursor({ stop: target.stop, chip: 0, chips: 0 });
          return;
        }
        land(
          chips,
          target.chip === "last" ? chips.length - 1 : Math.min(target.chip, chips.length - 1),
        );
      });
    },
    [stops, category, listRef, handle],
  );

  // Keep the outline when the chip's node is replaced (syntax highlighting arrives, re-renders).
  useEffect(() => {
    const list = listRef.current;
    if (!list || !stops || !cursor || cursor.chips === 0) return;
    const row = stops.rows[cursor.stop];
    if (row === undefined) return;
    let frame: number | null = null;
    const observer = new MutationObserver(() => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (currentEl.current?.isConnected) return;
        const rowEl = findRow(list, row);
        const el = rowEl ? rowChips(rowEl, category)[cursor.chip] : undefined;
        if (el) markChip(currentEl, el, false);
      });
    });
    observer.observe(list, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [listRef, stops, cursor, category]);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (e.key !== "n" && e.key !== "N") return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      go(e.shiftKey ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, go]);

  return {
    index,
    stops,
    category,
    setCategory,
    position: cursor && stops ? redactionPosition(stops, cursor) : null,
    missing,
    go,
    reveal,
  };
}

const stepButton =
  "inline-flex h-full w-7 items-center justify-center text-fg-subtle transition-colors hover:bg-bg-muted hover:text-fg disabled:pointer-events-none disabled:opacity-50";

/** `‹ 3 / 47 ›` with a category filter, for the viewer's sticky toolbar. */
export function RedactionNavigator({ nav }: { nav: RedactionNav }) {
  const { index, stops, category, position } = nav;
  if (!index || !stops) return null;
  if (index.total === 0)
    return <span className="text-[13px] text-fg-subtle">No redactions in the conversation</span>;
  const total = stops.total;
  const noun = category ? `${categoryLabel(category)} redaction` : "redaction";
  return (
    <fieldset className="flex min-w-0 items-center gap-1.5">
      <legend className="sr-only">Redactions</legend>
      {index.categories.length > 1 ? (
        <label className="relative">
          <span className="sr-only">Redaction category to step through</span>
          <select
            className="h-7 max-w-[12rem] cursor-pointer appearance-none truncate rounded-md border border-border bg-bg pr-7 pl-2.5 text-[13px] text-fg-muted transition-colors hover:border-border-strong hover:text-fg"
            value={category ?? ""}
            onChange={(e) => nav.setCategory(e.target.value || null)}
          >
            <option value="">All redactions ({index.total.toLocaleString("en-US")})</option>
            {index.categories.map((c) => (
              <option key={c.category} value={c.category}>
                {categoryLabel(c.category)} ({c.count.toLocaleString("en-US")})
              </option>
            ))}
          </select>
          <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" />
        </label>
      ) : null}
      <div className="inline-flex h-7 items-stretch overflow-hidden rounded-md border border-border bg-bg text-[13px] text-fg-muted">
        <button
          type="button"
          className={stepButton}
          onClick={() => nav.go(-1)}
          disabled={total === 0}
          aria-label={`Previous ${noun}`}
          aria-keyshortcuts="Shift+N"
          title={`Previous ${noun} (Shift+N)`}
        >
          <ChevronLeftIcon className="h-3.5 w-3.5" />
        </button>
        <span
          className="flex min-w-[4.5rem] items-center justify-center border-x border-border px-2 tabular-nums"
          title={
            nav.missing
              ? "This one isn't displayed on the page: it may be in data the viewer doesn't show, such as raw tool arguments"
              : undefined
          }
        >
          {position === null ? (
            `${total.toLocaleString("en-US")} ${total === 1 ? "redaction" : "redactions"}`
          ) : (
            <>
              {position.toLocaleString("en-US")} / {total.toLocaleString("en-US")}
              {nav.missing ? <span className="ml-1.5 text-warn-text">not shown</span> : null}
            </>
          )}
        </span>
        <button
          type="button"
          className={stepButton}
          onClick={() => nav.go(1)}
          disabled={total === 0}
          aria-label={`Next ${noun}`}
          aria-keyshortcuts="N"
          title={`Next ${noun} (N)`}
        >
          <ChevronRightIcon className="h-3.5 w-3.5" />
        </button>
      </div>
      <span className="sr-only" aria-live="polite">
        {position === null
          ? ""
          : `${noun[0]!.toUpperCase()}${noun.slice(1)} ${position} of ${total}${
              nav.missing ? ", not displayed on the page" : ""
            }`}
      </span>
    </fieldset>
  );
}
