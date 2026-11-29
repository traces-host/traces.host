import { Tokenizer } from "@huggingface/tokenizers";

const special = (id: number, content: string) => ({
  id,
  content,
  single_word: false,
  lstrip: false,
  rstrip: false,
  normalized: false,
  special: true,
});

/** Tiny cased WordPiece tokenizer shaped like bert-base-NER's tokenizer.json. */
export function wordPieceTokenizer(): Tokenizer {
  const words = [
    "Jamie",
    "Doak",
    "##es",
    "works",
    "at",
    "Acme",
    "in",
    "Paris",
    ".",
    ",",
    "the",
    "fix",
    "bug",
    "and",
    "met",
    "Berlin",
    "##s",
    "today",
    "Caf",
    "##é",
    "-",
  ];
  const vocab: Record<string, number> = { "[PAD]": 0, "[UNK]": 1, "[CLS]": 2, "[SEP]": 3 };
  for (const w of words) vocab[w] = Object.keys(vocab).length;
  const json = {
    version: "1.0",
    truncation: null,
    padding: null,
    added_tokens: [
      special(0, "[PAD]"),
      special(1, "[UNK]"),
      special(2, "[CLS]"),
      special(3, "[SEP]"),
    ],
    normalizer: {
      type: "BertNormalizer",
      clean_text: true,
      handle_chinese_chars: true,
      strip_accents: null,
      lowercase: false,
    },
    pre_tokenizer: { type: "BertPreTokenizer" },
    post_processor: {
      type: "TemplateProcessing",
      single: [
        { SpecialToken: { id: "[CLS]", type_id: 0 } },
        { Sequence: { id: "A", type_id: 0 } },
        { SpecialToken: { id: "[SEP]", type_id: 0 } },
      ],
      pair: [
        { SpecialToken: { id: "[CLS]", type_id: 0 } },
        { Sequence: { id: "A", type_id: 0 } },
        { SpecialToken: { id: "[SEP]", type_id: 0 } },
        { Sequence: { id: "B", type_id: 1 } },
        { SpecialToken: { id: "[SEP]", type_id: 1 } },
      ],
      special_tokens: {
        "[CLS]": { id: "[CLS]", ids: [2], tokens: ["[CLS]"] },
        "[SEP]": { id: "[SEP]", ids: [3], tokens: ["[SEP]"] },
      },
    },
    decoder: { type: "WordPiece", prefix: "##", cleanup: true },
    model: {
      type: "WordPiece",
      unk_token: "[UNK]",
      continuing_subword_prefix: "##",
      max_input_chars_per_word: 100,
      vocab,
    },
  };
  return new Tokenizer(json, {
    cls_token: "[CLS]",
    sep_token: "[SEP]",
    pad_token: "[PAD]",
    unk_token: "[UNK]",
    do_lower_case: false,
  });
}

/** GPT-2 bytes_to_unicode table. */
export function byteChars(): string[] {
  const bs: number[] = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = [...bs];
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  const out: string[] = [];
  bs.forEach((b, i) => {
    out[b] = String.fromCharCode(cs[i]!);
  });
  return out;
}

/** Tiny byte-level BPE tokenizer shaped like privacy-filter's (o200k-style, no normalizer). */
export function byteLevelTokenizer(): Tokenizer {
  const chars = byteChars();
  const vocab: Record<string, number> = {};
  for (const c of chars) vocab[c] = Object.keys(vocab).length;
  const merges: [string, string][] = [];
  const addWord = (w: string) => {
    let cur = w[0]!;
    for (const ch of w.slice(1)) {
      merges.push([cur, ch]);
      cur += ch;
      if (vocab[cur] === undefined) vocab[cur] = Object.keys(vocab).length;
    }
  };
  for (const w of ["Jamie", "ĠDoakes", "Ġworks", "Ġat", "ĠAcme", "Ġcall", "Ġme"]) addWord(w);
  vocab["<|endoftext|>"] = Object.keys(vocab).length;
  const json = {
    version: "1.0",
    truncation: null,
    padding: null,
    added_tokens: [special(vocab["<|endoftext|>"]!, "<|endoftext|>")],
    normalizer: null,
    pre_tokenizer: {
      type: "ByteLevel",
      add_prefix_space: false,
      trim_offsets: true,
      use_regex: true,
    },
    post_processor: null,
    decoder: { type: "ByteLevel", add_prefix_space: true, trim_offsets: true, use_regex: true },
    model: {
      type: "BPE",
      dropout: null,
      unk_token: null,
      continuing_subword_prefix: null,
      end_of_word_suffix: null,
      fuse_unk: false,
      byte_fallback: false,
      ignore_merges: false,
      vocab,
      merges,
    },
  };
  return new Tokenizer(json, { eos_token: "<|endoftext|>", pad_token: "<|endoftext|>" });
}
