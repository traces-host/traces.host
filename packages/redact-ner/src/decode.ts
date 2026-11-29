/**
 * Token-label decoding: BIO with word-level "first" aggregation (bert-base-NER) and
 * constrained BIOES Viterbi (openai/privacy-filter).
 */

/** A decoded span over token indices [startTok, endTok] (inclusive). */
export interface TokenSpan {
  startTok: number;
  endTok: number;
  /** Raw category (label without the B-/I-/E-/S- prefix). */
  category: string;
  score: number;
}

/** Row-wise softmax of `logits` ([n, c] row-major) into a new array. */
export function softmaxRows(logits: Float32Array, n: number, c: number): Float32Array {
  const out = new Float32Array(n * c);
  for (let i = 0; i < n; i++) {
    const o = i * c;
    let max = -Infinity;
    for (let j = 0; j < c; j++) max = Math.max(max, logits[o + j]!);
    let sum = 0;
    for (let j = 0; j < c; j++) {
      const e = Math.exp(logits[o + j]! - max);
      out[o + j] = e;
      sum += e;
    }
    for (let j = 0; j < c; j++) out[o + j]! /= sum;
  }
  return out;
}

function splitLabel(label: string): { tag: string; category: string } {
  const m = /^([BIES])-(.+)$/.exec(label);
  return m ? { tag: m[1]!, category: m[2]! } : { tag: "O", category: "" };
}

/**
 * BIO decoding with "first" aggregation: each word takes the label and probability of its
 * first sub-token; consecutive words of the same type (B-X I-X I-X) form one entity whose
 * score is the mean word score. `I-X` after `O` or a different type starts a new entity.
 */
export function decodeBio(
  probs: Float32Array,
  n: number,
  id2label: readonly string[],
  wordStart: readonly boolean[],
): TokenSpan[] {
  const c = id2label.length;
  const spans: TokenSpan[] = [];
  let cur: { startTok: number; endTok: number; category: string; scores: number[] } | null = null;
  const close = () => {
    if (cur)
      spans.push({
        startTok: cur.startTok,
        endTok: cur.endTok,
        category: cur.category,
        score: cur.scores.reduce((a, b) => a + b, 0) / cur.scores.length,
      });
    cur = null;
  };
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && !wordStart[j]) j++;
    // word = tokens [i, j)
    let best = 0;
    for (let k = 1; k < c; k++) if (probs[i * c + k]! > probs[i * c + best]!) best = k;
    const { tag, category } = splitLabel(id2label[best]!);
    const score = probs[i * c + best]!;
    if (tag === "O") close();
    else if (tag === "B" || !cur || (cur as { category: string }).category !== category) {
      close();
      cur = { startTok: i, endTok: j - 1, category, scores: [score] };
    } else {
      const c2 = cur as { endTok: number; scores: number[] };
      c2.endTok = j - 1;
      c2.scores.push(score);
    }
    i = j;
  }
  close();
  return spans;
}

export interface ViterbiBiases {
  backgroundStay: number;
  backgroundToStart: number;
  endToBackground: number;
  endToStart: number;
  insideToContinue: number;
  insideToEnd: number;
}

export const ZERO_BIASES: ViterbiBiases = {
  backgroundStay: 0,
  backgroundToStart: 0,
  endToBackground: 0,
  endToStart: 0,
  insideToContinue: 0,
  insideToEnd: 0,
};

/** Parses privacy-filter's viterbi_calibration.json (operating point "default"). */
export function parseCalibration(json: unknown, operatingPoint = "default"): ViterbiBiases {
  const b =
    (json as { operating_points?: Record<string, { biases?: Record<string, number> }> })
      ?.operating_points?.[operatingPoint]?.biases ?? {};
  const v = (k: string) =>
    typeof b[`transition_bias_${k}`] === "number" ? (b[`transition_bias_${k}`] as number) : 0;
  return {
    backgroundStay: v("background_stay"),
    backgroundToStart: v("background_to_start"),
    endToBackground: v("end_to_background"),
    endToStart: v("end_to_start"),
    insideToContinue: v("inside_to_continue"),
    insideToEnd: v("inside_to_end"),
  };
}

/**
 * Constrained BIOES Viterbi over log-probabilities. Allowed transitions:
 * O/E/S -> O, B-*, S-*; B-x/I-x -> I-x, E-x. Paths start in O/B/S and end in O/E/S.
 * Span score = mean probability of the chosen labels over the span's tokens.
 */
export function decodeBioes(
  probs: Float32Array,
  n: number,
  id2label: readonly string[],
  biases: ViterbiBiases = ZERO_BIASES,
): TokenSpan[] {
  if (n === 0) return [];
  const c = id2label.length;
  const parsed = id2label.map(splitLabel);
  // Transition score (or null when disallowed) for prev -> next.
  const trans = (p: number, q: number): number | null => {
    const a = parsed[p]!;
    const b = parsed[q]!;
    if (a.tag === "O" || a.tag === "E" || a.tag === "S") {
      if (b.tag === "O") return a.tag === "O" ? biases.backgroundStay : biases.endToBackground;
      if (b.tag === "B" || b.tag === "S")
        return a.tag === "O" ? biases.backgroundToStart : biases.endToStart;
      return null;
    }
    // a is B or I
    if (b.category !== a.category) return null;
    if (b.tag === "I") return biases.insideToContinue;
    if (b.tag === "E") return biases.insideToEnd;
    return null;
  };
  const prevs: { p: number; t: number }[][] = [];
  for (let q = 0; q < c; q++) {
    const list: { p: number; t: number }[] = [];
    for (let p = 0; p < c; p++) {
      const t = trans(p, q);
      if (t !== null) list.push({ p, t });
    }
    prevs.push(list);
  }
  const canStart = parsed.map((l) => l.tag === "O" || l.tag === "B" || l.tag === "S");
  const canEnd = parsed.map((l) => l.tag === "O" || l.tag === "E" || l.tag === "S");
  const logp = (i: number, k: number) => Math.log(Math.max(probs[i * c + k]!, 1e-12));

  let score = new Float64Array(c);
  let next = new Float64Array(c);
  const back = new Int32Array(n * c);
  for (let k = 0; k < c; k++) score[k] = canStart[k] ? logp(0, k) : -Infinity;
  for (let i = 1; i < n; i++) {
    for (let q = 0; q < c; q++) {
      let best = -Infinity;
      let arg = 0;
      for (const { p, t } of prevs[q]!) {
        const s = score[p]! + t;
        if (s > best) {
          best = s;
          arg = p;
        }
      }
      next[q] = best + logp(i, q);
      back[i * c + q] = arg;
    }
    [score, next] = [next, score];
  }
  let bestK = 0;
  let bestS = -Infinity;
  for (let k = 0; k < c; k++) {
    if (canEnd[k] && score[k]! > bestS) {
      bestS = score[k]!;
      bestK = k;
    }
  }
  const path = new Int32Array(n);
  path[n - 1] = bestK;
  for (let i = n - 1; i > 0; i--) path[i - 1] = back[i * c + path[i]!]!;

  const spans: TokenSpan[] = [];
  let start = -1;
  for (let i = 0; i < n; i++) {
    const { tag, category } = parsed[path[i]!]!;
    if (tag === "S" || tag === "B") start = i;
    if ((tag === "S" || tag === "E") && start >= 0) {
      let sum = 0;
      for (let k = start; k <= i; k++) sum += probs[k * c + path[k]!]!;
      spans.push({ startTok: start, endTok: i, category, score: sum / (i - start + 1) });
      start = -1;
    }
  }
  return spans;
}
