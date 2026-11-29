import type { SessionLike, TensorLike } from "../src/backend.js";

export interface MockCall {
  inputs: string[];
  dims: number[];
  ids: bigint[][];
  mask: bigint[][];
}

/** Session whose logits favour `labelFor(id)` (index into id2label) for every token. */
export function mockSession(
  inputNames: string[],
  numLabels: number,
  labelFor: (id: number) => number,
  opts: { margin?: number } = {},
): SessionLike & { calls: MockCall[] } {
  const calls: MockCall[] = [];
  const margin = opts.margin ?? 8;
  return {
    inputNames,
    outputNames: ["logits"],
    calls,
    async run(feeds: Record<string, TensorLike>) {
      const idsT = feeds.input_ids!;
      const [b, s] = idsT.dims as [number, number];
      const ids = idsT.data as BigInt64Array;
      const mask = feeds.attention_mask!.data as BigInt64Array;
      const rows = (a: BigInt64Array) =>
        Array.from({ length: b }, (_, r) => Array.from(a.slice(r * s, (r + 1) * s)));
      calls.push({ inputs: Object.keys(feeds), dims: [b, s], ids: rows(ids), mask: rows(mask) });
      const data = new Float32Array(b * s * numLabels);
      for (let i = 0; i < b * s; i++) data[i * numLabels + labelFor(Number(ids[i]))] = margin;
      return { logits: { dims: [b, s, numLabels], data } };
    },
  };
}

export const tensor = (data: BigInt64Array, dims: number[]): TensorLike => ({ data, dims });
