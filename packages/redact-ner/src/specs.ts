import type { NerLabel } from "@traces-host/redact";

export interface NerModelFile {
  path: string;
  /** Expected SHA-256 (hex). LFS files use the pinned `lfs.oid` from the Hugging Face API. */
  sha256: string | null;
  bytes: number | null;
}

export interface NerModelSpec {
  id: "bert-base-ner" | "privacy-filter";
  /** Hugging Face repo, e.g. "Xenova/bert-base-NER". */
  repo: string;
  /** Pinned commit; files are fetched from `/resolve/<revision>/` so hashes never drift. */
  revision: string;
  files: NerModelFile[];
}

export interface ModelDefinition extends NerModelSpec {
  /** Backend display name (NerBackend.name). */
  displayName: string;
  /** Token-label scheme of the classifier head. */
  scheme: "bio" | "bioes";
  /** Model file (ONNX graph) inside `files`. */
  model: string;
  tokenizer: string;
  tokenizerConfig: string;
  /** Optional Viterbi calibration (privacy-filter). */
  calibration?: string;
  /** Raw label (without B-/I-/E-/S-) -> NerLabel; unmapped labels are ignored. */
  labelMap: Record<string, NerLabel>;
  /** id2label of the classifier head (index = class id). */
  id2label: string[];
  /** Max tokens per window (including special tokens). */
  maxTokens: number;
  /** Tokens of overlap between windows. */
  stride: number;
}

const BERT_LABELS = ["O", "B-MISC", "I-MISC", "B-PER", "I-PER", "B-ORG", "I-ORG", "B-LOC", "I-LOC"];

const PF_CATEGORIES = [
  "account_number",
  "private_address",
  "private_date",
  "private_email",
  "private_person",
  "private_phone",
  "private_url",
  "secret",
];
const PF_LABELS = [
  "O",
  ...PF_CATEGORIES.flatMap((c) => ["B", "I", "E", "S"].map((p) => `${p}-${c}`)),
];

export const MODELS: Record<NerModelSpec["id"], ModelDefinition> = {
  "bert-base-ner": {
    id: "bert-base-ner",
    repo: "Xenova/bert-base-NER",
    revision: "8e892123e8b7c2c0c2bd1dcb598b7d244c4e53aa",
    displayName: "bert-base-NER@int8",
    files: [
      {
        path: "config.json",
        sha256: "a73a2eccc921bbdea95a94b49a157d3694b5c2abbae7a6f3000e14404a9c31a8",
        bytes: 999,
      },
      {
        path: "tokenizer.json",
        sha256: "343989712a36cd8b253efeaf8baf6a08b9d2583f78e395e83832e8ee9f8d8ee1",
        bytes: 668923,
      },
      {
        path: "tokenizer_config.json",
        sha256: "5be1a180e9badb4811a6c31502d70fb35a085af5457982937419c42d7530bae6",
        bytes: 385,
      },
      {
        path: "onnx/model_quantized.onnx",
        sha256: "caaee70a5518ec7f9e46e5308fcc9263a8c227703a9ce46cf61c69a552349648",
        bytes: 108952255,
      },
    ],
    scheme: "bio",
    model: "onnx/model_quantized.onnx",
    tokenizer: "tokenizer.json",
    tokenizerConfig: "tokenizer_config.json",
    labelMap: { PER: "person", ORG: "org", LOC: "location" },
    id2label: BERT_LABELS,
    maxTokens: 512,
    stride: 128,
  },
  "privacy-filter": {
    id: "privacy-filter",
    repo: "openai/privacy-filter",
    revision: "7ffa9a043d54d1be65afb281eddf0ffbe629385b",
    displayName: "openai/privacy-filter@q4",
    files: [
      {
        path: "config.json",
        sha256: "b2b26a4a4a000639ad30b0c264adbefe365bdb567fbd7bb27303b8c438375bd1",
        bytes: 3039,
      },
      {
        path: "tokenizer.json",
        sha256: "0614fe83cadab421296e664e1f48f4261fa8fef6e03e63bb75c20f38e37d07d3",
        bytes: 27868174,
      },
      {
        path: "tokenizer_config.json",
        sha256: "6c14af9ce1a284d3c3c5146b26efe4cd589c68e1dd4e9d94455606ec911ba774",
        bytes: 234,
      },
      {
        path: "viterbi_calibration.json",
        sha256: "bbc8611ef08a55ed72d64856cbbbb9a91db8dfa881f0a92e2afbad6e4bbc775a",
        bytes: 372,
      },
      {
        path: "onnx/model_q4.onnx",
        sha256: "8f7dee8b46d096f052b359375dfba5d983cc4d18c44a783bf548615c472f8dea",
        bytes: 160219,
      },
      {
        path: "onnx/model_q4.onnx_data",
        sha256: "f30998e28c71c5374cc7e8b7de8f0f83e981592c0c2d652d2ad4928454dbb496",
        bytes: 917120144,
      },
    ],
    scheme: "bioes",
    model: "onnx/model_q4.onnx",
    tokenizer: "tokenizer.json",
    tokenizerConfig: "tokenizer_config.json",
    calibration: "viterbi_calibration.json",
    labelMap: {
      account_number: "account",
      private_address: "address",
      private_date: "date",
      private_email: "email",
      private_person: "person",
      private_phone: "phone",
      private_url: "url",
      secret: "secret",
    },
    id2label: PF_LABELS,
    maxTokens: 2048,
    stride: 128,
  },
};

/** Public spec (repo + files) for a model id. */
export function modelSpec(id: NerModelSpec["id"]): NerModelSpec {
  const m = MODELS[id];
  return { id: m.id, repo: m.repo, revision: m.revision, files: m.files.map((f) => ({ ...f })) };
}
