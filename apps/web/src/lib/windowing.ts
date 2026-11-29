/**
 * Variable-height list windowing math (pure, framework-free).
 * Heights are estimated until measured; offsets are prefix sums of heights.
 */

/** offsets[i] = top of item i; offsets[n] = total height. Length n + 1. */
export function buildOffsets(heights: ArrayLike<number>): Float64Array {
  const n = heights.length;
  const out = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) out[i + 1] = out[i]! + Math.max(0, heights[i] ?? 0);
  return out;
}

/** Index of the item containing y (clamped to [0, n-1]); binary search over offsets. */
export function indexAt(offsets: Float64Array, y: number): number {
  const n = offsets.length - 1;
  if (n <= 0 || y <= 0) return 0;
  if (y >= offsets[n]!) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export interface WindowInput {
  offsets: Float64Array;
  /** Scroll position relative to the top of the list (negative while the list is below the fold). */
  scrollTop: number;
  viewportHeight: number;
  /** Extra pixels rendered above and below the viewport. */
  overscanPx?: number;
  /** Minimum number of items to render. */
  minItems?: number;
}

export interface WindowRange {
  /** First rendered index (inclusive). */
  start: number;
  /** Last rendered index (exclusive). */
  end: number;
  /** Spacer height before `start`. */
  padTop: number;
  /** Spacer height after `end`. */
  padBottom: number;
  totalHeight: number;
}

export function computeWindow({
  offsets,
  scrollTop,
  viewportHeight,
  overscanPx = 800,
  minItems = 0,
}: WindowInput): WindowRange {
  const n = offsets.length - 1;
  if (n <= 0) return { start: 0, end: 0, padTop: 0, padBottom: 0, totalHeight: 0 };
  const total = offsets[n]!;
  const top = Math.max(0, scrollTop - overscanPx);
  const bottom = Math.max(top, scrollTop + Math.max(0, viewportHeight) + overscanPx);
  let start = indexAt(offsets, top);
  let end = Math.min(n, indexAt(offsets, bottom) + 1);
  if (end - start < minItems) {
    end = Math.min(n, start + minItems);
    start = Math.max(0, end - minItems);
  }
  return {
    start,
    end,
    padTop: offsets[start]!,
    padBottom: Math.max(0, total - offsets[end]!),
    totalHeight: total,
  };
}

/**
 * When an item above the first visible one changes height, content below shifts by the delta.
 * Returns the scroll adjustment that keeps the visible content anchored.
 */
export function anchorAdjustment(
  index: number,
  oldHeight: number,
  newHeight: number,
  firstVisible: number,
): number {
  return index < firstVisible ? newHeight - oldHeight : 0;
}

/** Applies measured heights; returns true when anything changed by at least 1px. */
export function applyMeasurements(
  heights: Float64Array,
  measured: Iterable<[number, number]>,
): boolean {
  let changed = false;
  for (const [i, h] of measured) {
    if (i < 0 || i >= heights.length) continue;
    if (Math.abs((heights[i] ?? 0) - h) >= 1) {
      heights[i] = h;
      changed = true;
    }
  }
  return changed;
}
