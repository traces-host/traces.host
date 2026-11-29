import { emptyHints, redactTrace } from "@traces-host/redact";
import { describe, expect, it } from "vitest";
// Reuses @traces-host/redact's trace builders (format is not a direct dependency here).
import { trace as makeTrace, texts, user } from "../../redact/test/helpers.js";
import { createNerBackend } from "../src/backend.js";
import { MODELS } from "../src/specs.js";
import { byteLevelTokenizer, wordPieceTokenizer } from "./fixtures.js";
import { mockSession, tensor } from "./mock.js";

const BERT = MODELS["bert-base-ner"];
const PF = MODELS["privacy-filter"];

function bertBackend(
  maxTokens = 512,
  stride = 128,
  batchSize?: number,
  inputs = ["input_ids", "attention_mask", "token_type_ids"],
) {
  const tokenizer = wordPieceTokenizer();
  const id = (t: string) => tokenizer.token_to_id(t)!;
  const lab = (l: string) => BERT.id2label.indexOf(l);
  const map = new Map<number, number>([
    [id("Jamie"), lab("B-PER")],
    [id("Doak"), lab("I-PER")],
    [id("##es"), lab("I-PER")],
    [id("Acme"), lab("B-ORG")],
    [id("Paris"), lab("B-LOC")],
    [id("Berlin"), lab("B-LOC")],
    [id("bug"), lab("B-MISC")],
  ]);
  const session = mockSession(inputs, BERT.id2label.length, (i) => map.get(i) ?? 0);
  const backend = createNerBackend({
    def: { ...BERT, maxTokens, stride },
    tokenizer,
    session,
    tensor,
    batchSize,
  });
  return { backend, session };
}

const spans = (text: string, ents: { start: number; end: number; label: string }[]) =>
  ents.map((e) => [text.slice(e.start, e.end), e.label]);

describe("createNerBackend (bert-base-NER, mocked session)", () => {
  it("returns person/org/location entities with original-string offsets", async () => {
    const { backend, session } = bertBackend();
    const text = "  Jamie Doakes works at Acme in Paris. the bug";
    const [ents] = await backend.detect([text]);
    expect(spans(text, ents!)).toEqual([
      ["Jamie Doakes", "person"],
      ["Acme", "org"],
      ["Paris", "location"],
    ]);
    expect(ents![0]!.score).toBeGreaterThan(0.99);
    expect(backend.name).toBe("bert-base-NER@int8");
    expect(backend.labels.sort()).toEqual(["location", "org", "person"]);
    const call = session.calls[0]!;
    expect(call.inputs.sort()).toEqual(["attention_mask", "input_ids", "token_type_ids"]);
    expect(call.ids[0]![0]).toBe(2n); // [CLS]
  });

  it("feeds only the inputs the graph declares", async () => {
    const { backend, session } = bertBackend(512, 128, undefined, ["input_ids", "attention_mask"]);
    await backend.detect(["Jamie works"]);
    expect(session.calls[0]!.inputs.sort()).toEqual(["attention_mask", "input_ids"]);
  });

  it("stitches sliding windows so long texts decode like short ones", async () => {
    const unit = "Jamie Doakes works at Acme in Paris and met Jamie Doakes in Berlin today . ";
    const text = unit.repeat(40);
    const small = bertBackend(10, 3, 4);
    const [ents] = await small.backend.detect([text]);
    const big = bertBackend();
    const [ref] = await big.backend.detect([text]);
    expect(ents).toEqual(ref);
    expect(ents!.length).toBe(40 * 5);
    for (const c of small.session.calls) {
      expect(c.dims[0]).toBeLessThanOrEqual(4);
      expect(c.dims[1]).toBeLessThanOrEqual(10);
      for (const row of c.ids) {
        expect(row[0]).toBe(2n);
        // [SEP] sits right after the last real token; the rest is padding with mask 0.
        const m = c.mask[c.ids.indexOf(row)]!;
        const len = m.filter((x) => x === 1n).length;
        expect(row[len - 1]).toBe(3n);
      }
    }
    expect(small.session.calls.length).toBeGreaterThan(10);
  });

  it("handles batches of mixed texts, empty strings and whitespace", async () => {
    const { backend } = bertBackend(16, 4, 3);
    const texts = ["", "   ", "Acme", "Jamie Doakes in Paris", "the fix , the bug"];
    const out = await backend.detect(texts);
    expect(out.map((ents, i) => spans(texts[i]!, ents))).toEqual([
      [],
      [],
      [["Acme", "org"]],
      [
        ["Jamie Doakes", "person"],
        ["Paris", "location"],
      ],
      [],
    ]);
  });

  it("plugs into redactTrace as the NER stage", async () => {
    const { backend } = bertBackend();
    const trace = makeTrace([user("Ask Jamie Doakes at Acme about the bug in Paris.")]);
    const res = await redactTrace(trace, { hints: emptyHints(), mode: "client", ner: backend });
    const out = texts(res.trace).join("\n");
    expect(out).not.toContain("Jamie");
    expect(out).toContain("[REDACTED_PERSON_1]");
    expect(res.report.ner.backend).toBe("bert-base-NER@int8");
  });
});

describe("createNerBackend (privacy-filter, mocked session)", () => {
  it("decodes BIOES spans over byte-level tokens and trims leading spaces", async () => {
    const tokenizer = byteLevelTokenizer();
    const id = (t: string) => tokenizer.token_to_id(t)!;
    const lab = (l: string) => PF.id2label.indexOf(l);
    const map = new Map<number, number>([
      [id("Jamie"), lab("B-private_person")],
      [id("ĠDoakes"), lab("E-private_person")],
      [id("ĠAcme"), lab("S-account_number")],
    ]);
    const session = mockSession(
      ["input_ids", "attention_mask"],
      PF.id2label.length,
      (i) => map.get(i) ?? 0,
    );
    const backend = createNerBackend({
      def: { ...PF, maxTokens: 8, stride: 2 },
      tokenizer,
      session,
      tensor,
    });
    const text = "Jamie Doakes works at Acme, call me ☕ Zoë 😀 Jamie Doakes";
    const [ents] = await backend.detect([text]);
    expect(spans(text, ents!)).toEqual([
      ["Jamie Doakes", "person"],
      ["Acme", "account"],
      ["Jamie Doakes", "person"],
    ]);
    expect(backend.name).toBe("openai/privacy-filter@q4");
    // No special tokens are added for privacy-filter.
    const pad = BigInt(id("<|endoftext|>"));
    expect(session.calls[0]!.ids[0]![0]).not.toBe(2n);
    // Short windows are right-padded with <|endoftext|> under a zero attention mask.
    const padded = session.calls
      .flatMap((c) => c.ids.map((row, r) => row.map((x, k) => [x, c.mask[r]![k]!] as const)))
      .flat()
      .filter(([, m]) => m === 0n);
    expect(padded.every(([x]) => x === pad)).toBe(true);
  });

  it("rejects logits with an unexpected shape", async () => {
    const tokenizer = byteLevelTokenizer();
    const session = mockSession(["input_ids", "attention_mask"], 9, () => 0);
    const backend = createNerBackend({ def: PF, tokenizer, session, tensor });
    await expect(backend.detect(["Jamie"])).rejects.toThrow(/logits shape/);
  });
});
