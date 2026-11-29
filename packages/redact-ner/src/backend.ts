import type { NerBackend, NerEntity, NerLabel } from "@traces-host/redact";
import { type AlignedTokens, alignByteLevel, alignWordPiece } from "./align.js";
import {
  decodeBio,
  decodeBioes,
  softmaxRows,
  type TokenSpan,
  type ViterbiBiases,
  ZERO_BIASES,
} from "./decode.js";
import type { ModelDefinition } from "./specs.js";

/** Minimal tokenizer surface (satisfied by `@huggingface/tokenizers` Tokenizer). */
export interface TokenizerLike {
  encode(
    text: string,
    options?: { add_special_tokens?: boolean },
  ): { ids: number[]; tokens: string[] };
  token_to_id(token: string): number | undefined;
  get_added_tokens_decoder?(): Map<number, { content: string }>;
}

export interface TensorLike {
  readonly dims: readonly number[];
  readonly data: unknown;
}

/** Minimal inference-session surface (satisfied by onnxruntime-node InferenceSession). */
export interface SessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, TensorLike>): Promise<Record<string, TensorLike>>;
}

export type Int64TensorFactory = (data: BigInt64Array, dims: number[]) => TensorLike;

export interface BackendParts {
  def: Pick<
    ModelDefinition,
    "displayName" | "scheme" | "labelMap" | "id2label" | "maxTokens" | "stride"
  >;
  tokenizer: TokenizerLike;
  session: SessionLike;
  tensor: Int64TensorFactory;
  biases?: ViterbiBiases;
  /** Windows per session.run call. Default 8 (BIO) / 2 (BIOES, long windows). */
  batchSize?: number;
}

interface Window {
  text: number;
  start: number;
  end: number;
}

interface Prepared {
  ids: number[];
  aligned: AlignedTokens;
  logits: Float32Array;
  centrality: Float32Array;
}

/**
 * Builds a NerBackend around a tokenizer + session. Each text is tokenized once, cut into
 * windows of `maxTokens` (minus special tokens) overlapping by `stride`; every token takes
 * its logits from the window where it is most central, then the stitched sequence is
 * decoded and token offsets are mapped back to the original string.
 */
export function createNerBackend(parts: BackendParts): NerBackend {
  const { def, tokenizer, session, tensor } = parts;
  const bio = def.scheme === "bio";
  const numLabels = def.id2label.length;
  const cls = bio ? tokenizer.token_to_id("[CLS]") : undefined;
  const sep = bio ? tokenizer.token_to_id("[SEP]") : undefined;
  if (bio && (cls === undefined || sep === undefined))
    throw new Error("tokenizer lacks [CLS]/[SEP]");
  const pad = bio
    ? (tokenizer.token_to_id("[PAD]") ?? 0)
    : (tokenizer.token_to_id("<|endoftext|>") ?? 0);
  const specials = bio ? 2 : 0;
  const content = def.maxTokens - specials;
  const stride = Math.min(def.stride, Math.floor(content / 2));
  const step = content - stride;
  const batchSize = parts.batchSize ?? (bio ? 8 : 2);
  const specialSet = new Set<string>();
  for (const t of tokenizer.get_added_tokens_decoder?.().values() ?? []) specialSet.add(t.content);
  const labels = [...new Set(Object.values(def.labelMap))] as NerLabel[];
  const outputName = session.outputNames.includes("logits") ? "logits" : session.outputNames[0]!;

  async function runBatch(batch: Window[], prepared: Prepared[]): Promise<void> {
    const seqLen = Math.max(...batch.map((w) => w.end - w.start)) + specials;
    const b = batch.length;
    const ids = new BigInt64Array(b * seqLen).fill(BigInt(pad));
    const mask = new BigInt64Array(b * seqLen);
    batch.forEach((w, r) => {
      const src = prepared[w.text]!.ids;
      let o = r * seqLen;
      if (bio) {
        ids[o] = BigInt(cls!);
        mask[o++] = 1n;
      }
      for (let t = w.start; t < w.end; t++) {
        ids[o] = BigInt(src[t]!);
        mask[o++] = 1n;
      }
      if (bio) {
        ids[o] = BigInt(sep!);
        mask[o] = 1n;
      }
    });
    const feeds: Record<string, TensorLike> = {};
    for (const name of session.inputNames) {
      if (name === "input_ids") feeds[name] = tensor(ids, [b, seqLen]);
      else if (name === "attention_mask") feeds[name] = tensor(mask, [b, seqLen]);
      else if (name === "token_type_ids")
        feeds[name] = tensor(new BigInt64Array(b * seqLen), [b, seqLen]);
      else if (name === "position_ids") {
        const pos = new BigInt64Array(b * seqLen);
        for (let r = 0; r < b; r++)
          for (let k = 0; k < seqLen; k++) pos[r * seqLen + k] = BigInt(k);
        feeds[name] = tensor(pos, [b, seqLen]);
      } else throw new Error(`unsupported model input: ${name}`);
    }
    const out = (await session.run(feeds))[outputName];
    if (!out) throw new Error(`model output ${outputName} missing`);
    const [ob, os, oc] = out.dims;
    if (ob !== b || os !== seqLen || oc !== numLabels)
      throw new Error(`unexpected logits shape [${out.dims.join(",")}]`);
    const data = out.data as ArrayLike<number>;
    batch.forEach((w, r) => {
      const p = prepared[w.text]!;
      const n = p.ids.length;
      const len = w.end - w.start;
      for (let k = 0; k < len; k++) {
        const t = w.start + k;
        const left = w.start === 0 ? Infinity : k;
        const right = w.end === n ? Infinity : len - 1 - k;
        const cen = Math.min(left, right);
        if (cen <= p.centrality[t]!) continue;
        p.centrality[t] = cen;
        const srcOff = (r * seqLen + k + (bio ? 1 : 0)) * numLabels;
        for (let j = 0; j < numLabels; j++) p.logits[t * numLabels + j] = data[srcOff + j]!;
      }
    });
  }

  function toEntities(text: string, p: Prepared, spans: TokenSpan[]): NerEntity[] {
    const out: NerEntity[] = [];
    for (const s of spans) {
      const label = def.labelMap[s.category];
      if (!label) continue;
      let start = p.aligned.offsets[s.startTok]![0];
      let end = p.aligned.offsets[s.endTok]![1];
      while (start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /\s/.test(text[end - 1]!)) end--;
      if (end <= start) continue;
      out.push({ start, end, label, score: s.score });
    }
    return out;
  }

  return {
    name: def.displayName,
    labels,
    async detect(texts: string[]): Promise<NerEntity[][]> {
      const prepared: Prepared[] = [];
      const windows: Window[] = [];
      texts.forEach((text, i) => {
        const enc = text.trim()
          ? tokenizer.encode(text, { add_special_tokens: false })
          : { ids: [], tokens: [] };
        const n = enc.ids.length;
        const aligned = bio
          ? alignWordPiece(text, enc.tokens)
          : alignByteLevel(text, enc.tokens, specialSet);
        prepared.push({
          ids: enc.ids,
          aligned,
          logits: new Float32Array(n * numLabels),
          centrality: new Float32Array(n).fill(-1),
        });
        for (let s = 0; s < n; s += step) {
          const e = Math.min(n, s + content);
          windows.push({ text: i, start: s, end: e });
          if (e === n) break;
        }
      });
      // Similar lengths together keeps padding low.
      windows.sort((a, b) => b.end - b.start - (a.end - a.start));
      for (let i = 0; i < windows.length; i += batchSize)
        await runBatch(windows.slice(i, i + batchSize), prepared);
      return texts.map((text, i) => {
        const p = prepared[i]!;
        const n = p.ids.length;
        if (n === 0) return [];
        const probs = softmaxRows(p.logits, n, numLabels);
        const spans = bio
          ? decodeBio(probs, n, def.id2label, p.aligned.wordStart)
          : decodeBioes(probs, n, def.id2label, parts.biases ?? ZERO_BIASES);
        return toEntities(text, p, spans);
      });
    },
  };
}
