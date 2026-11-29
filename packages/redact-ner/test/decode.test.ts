import { describe, expect, it } from "vitest";
import { decodeBio, decodeBioes, parseCalibration, softmaxRows } from "../src/decode.js";
import { MODELS } from "../src/specs.js";

const BERT = MODELS["bert-base-ner"].id2label;
const PF = MODELS["privacy-filter"].id2label;

function onehot(labels: string[], id2label: readonly string[], margin = 6): Float32Array {
  const c = id2label.length;
  const logits = new Float32Array(labels.length * c);
  labels.forEach((l, i) => {
    const k = id2label.indexOf(l);
    if (k < 0) throw new Error(l);
    logits[i * c + k] = margin;
  });
  return softmaxRows(logits, labels.length, c);
}

describe("softmaxRows", () => {
  it("normalises each row", () => {
    const p = softmaxRows(new Float32Array([1, 2, 3, 0, 0, 0]), 2, 3);
    expect(p[0]! + p[1]! + p[2]!).toBeCloseTo(1, 6);
    expect(p[3]).toBeCloseTo(1 / 3, 6);
  });
});

describe("decodeBio (first aggregation)", () => {
  it("groups B/I words and uses the first sub-token's label", () => {
    // Jamie Doak ##es works at New York
    const labels = ["B-PER", "I-PER", "O", "O", "O", "B-LOC", "I-LOC"];
    const wordStart = [true, true, false, true, true, true, true];
    const spans = decodeBio(onehot(labels, BERT), labels.length, BERT, wordStart);
    expect(spans.map((s) => [s.startTok, s.endTok, s.category])).toEqual([
      [0, 2, "PER"],
      [5, 6, "LOC"],
    ]);
    expect(spans[0]!.score).toBeGreaterThan(0.95);
  });

  it("starts a new entity on B- or a type change", () => {
    const labels = ["B-PER", "B-PER", "I-ORG", "I-ORG"];
    const spans = decodeBio(onehot(labels, BERT), 4, BERT, [true, true, true, true]);
    expect(spans.map((s) => [s.startTok, s.endTok, s.category])).toEqual([
      [0, 0, "PER"],
      [1, 1, "PER"],
      [2, 3, "ORG"],
    ]);
  });
});

describe("decodeBioes (constrained Viterbi)", () => {
  it("decodes well-formed spans", () => {
    const labels = ["O", "B-private_person", "E-private_person", "O", "S-private_email", "O"];
    const spans = decodeBioes(onehot(labels, PF), labels.length, PF);
    expect(spans.map((s) => [s.startTok, s.endTok, s.category])).toEqual([
      [1, 2, "private_person"],
      [4, 4, "private_email"],
    ]);
  });

  it("repairs invalid argmax sequences into coherent spans", () => {
    // Argmax says B I I O (span never closes) -> Viterbi must end it with E or drop it.
    const c = PF.length;
    const labels = ["B-private_phone", "I-private_phone", "I-private_phone", "O"];
    const e = PF.indexOf("E-private_phone");
    // Give E a reasonable second-best score on token 2.
    const logits = new Float32Array(4 * c);
    labels.forEach((l, i) => {
      logits[i * c + PF.indexOf(l)] = 4;
    });
    logits[2 * c + e] = 3.5;
    const spans = decodeBioes(softmaxRows(logits, 4, c), 4, PF);
    expect(spans.map((s) => [s.startTok, s.endTok, s.category])).toEqual([[0, 2, "private_phone"]]);
  });

  it("applies calibration biases", () => {
    // A weak single-token span disappears when background_stay is strongly favoured.
    const c = PF.length;
    const logits = new Float32Array(3 * c);
    logits[1 * c + PF.indexOf("S-secret")] = 1;
    const probs = softmaxRows(logits, 3, c);
    expect(decodeBioes(probs, 3, PF).length).toBe(1);
    const biased = parseCalibration({
      operating_points: {
        default: {
          biases: { transition_bias_background_stay: 5, transition_bias_background_to_start: -5 },
        },
      },
    });
    expect(biased.backgroundStay).toBe(5);
    expect(decodeBioes(probs, 3, PF, biased).length).toBe(0);
  });

  it("handles empty input and parses missing calibration as zeros", () => {
    expect(decodeBioes(new Float32Array(0), 0, PF)).toEqual([]);
    expect(parseCalibration(null).insideToEnd).toBe(0);
  });
});
