import { z } from "zod";
import { readJsonFile, writeFileAtomic } from "../util/fs.js";
import { sha256Hex } from "../util/hash.js";
import { Strength } from "./config.js";

export const UploadRecord = z.object({
  traceId: z.string(),
  /** sha256 of the redacted canonical JSON that was uploaded. */
  contentSha256: z.string(),
  /**
   * sha256 of the unredacted canonical JSON (local only). The redactor replaces commit SHAs
   * with randomly salted fakes, so this is the stable "did the session change?" signal.
   */
  sourceSha256: z.string().optional(),
  /**
   * `PreparedTrace.redactionFingerprint` of the upload (local only). Missing in state written by
   * older CLIs, which counts as changed, so those sessions upload once more.
   */
  redactionFingerprint: z.string().optional(),
  sourceMtimeMs: z.number().optional(),
  sourceSizeBytes: z.number().optional(),
  uploadedAt: z.string(),
  published: z.boolean().optional(),
});
export type UploadRecord = z.infer<typeof UploadRecord>;

const LocalStateObject = z.object({
  version: z.literal(1).default(1),
  uploads: z.record(z.string(), UploadRecord).default({}),
  /** ISO time the use-at-your-own-risk + CC0 disclaimer was accepted. */
  disclaimerAcceptedAt: z.string().nullable().default(null),
  /** Last GitHub username seen from /me (lets offline previews use it as a redaction hint). */
  githubUsername: z.string().nullable().default(null),
  /**
   * Strengths whose NER model download the user declined; they are not offered again. Cleared
   * by `config set ner true`; `config set strength <s>` clears that strength.
   */
  nerDeclined: z.array(Strength).default([]),
});

/** Older CLIs stored declined models ("small"/"large"); each maps to the strength that needs it. */
const LEGACY_DECLINED: Record<string, Strength> = { small: "low", large: "high" };

/**
 * Older CLIs stored `nerDownload: "declined"` (there was only the small model then), and later
 * `nerDeclined` as model names rather than strengths.
 */
function migrateLegacy(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { nerDownload, ...rest } = raw as Record<string, unknown>;
  if (nerDownload === "declined" && !("nerDeclined" in rest))
    return { ...rest, nerDeclined: ["low"] };
  if (Array.isArray(rest.nerDeclined)) {
    const mapped = rest.nerDeclined.map((v) =>
      typeof v === "string" && Object.hasOwn(LEGACY_DECLINED, v) ? LEGACY_DECLINED[v] : v,
    );
    return { ...rest, nerDeclined: [...new Set(mapped)] };
  }
  return rest;
}

export const LocalState = z.preprocess(migrateLegacy, LocalStateObject);
export type LocalState = z.infer<typeof LocalStateObject>;

export function emptyState(): LocalState {
  return LocalState.parse({});
}

/** sha256(`${agent}:${sessionId}`): identifies a session to the server without revealing it. */
export function sourceKeyHash(agent: string, sessionId: string): string {
  return sha256Hex(`${agent}:${sessionId}`);
}

export type SessionUploadState = "new" | "uploaded" | "changed";

/**
 * Serialized read-modify-write access to `uploads.json` (atomic writes, so concurrent uploads in
 * one process and crashes never corrupt it).
 */
export class StateStore {
  #queue: Promise<unknown> = Promise.resolve();
  #cache: LocalState | null = null;

  constructor(readonly path: string) {}

  async read(): Promise<LocalState> {
    if (this.#cache) return this.#cache;
    const raw = await readJsonFile<unknown>(this.path);
    const parsed = LocalState.safeParse(raw ?? {});
    this.#cache = parsed.success ? parsed.data : emptyState();
    return this.#cache;
  }

  update(fn: (s: LocalState) => void): Promise<LocalState> {
    const run = this.#queue.then(async () => {
      this.#cache = null;
      const current = structuredClone(await this.read());
      fn(current);
      const next = current;
      await writeFileAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
      this.#cache = next;
      return next;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async recordUpload(keyHash: string, rec: UploadRecord): Promise<void> {
    await this.update((s) => {
      s.uploads[keyHash] = rec;
    });
  }
}

/** Cheap picker state from file metadata (no parsing). */
export function uploadStateFor(
  rec: UploadRecord | undefined,
  ref: { mtimeMs: number; sizeBytes: number },
): SessionUploadState {
  if (!rec) return "new";
  if (rec.sourceMtimeMs === undefined || rec.sourceSizeBytes === undefined) return "uploaded";
  return rec.sourceMtimeMs === ref.mtimeMs && rec.sourceSizeBytes === ref.sizeBytes
    ? "uploaded"
    : "changed";
}
