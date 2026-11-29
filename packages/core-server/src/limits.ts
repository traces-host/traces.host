/** Size, count and time limits (PLAN §11, §14). Overridable through ServiceConfig for tests. */
export interface Limits {
  /** Max gzipped upload body. */
  maxUploadBytes: number;
  /** Max decompressed canonical JSON (decompression-bomb guard). */
  maxDecompressedBytes: number;
  /** Presigned PUT lifetime. */
  uploadUrlTtlSec: number;
  /** Pending/failed incoming uploads older than this are deleted by cleanup. */
  incomingOrphanHours: number;
  exportMaxTraces: number;
  /** Sum of canonical trace sizes allowed per export. */
  exportMaxBytes: number;
  /** Target uncompressed JSONL shard size. */
  exportShardBytes: number;
  exportTtlHours: number;
  /** Presigned GET lifetime for downloads (single traces). */
  downloadUrlTtlSec: number;
  collectionMaxItems: number;
  /** Target characters per search chunk (~8 KB). */
  searchChunkChars: number;
  /** Hard cap on chunks per trace (protects the index from pathological traces). */
  maxSearchChunks: number;
  /** Max characters of the first prompt indexed in the header vector (weight B). */
  headerPromptChars: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxUploadBytes: 50 * 1024 * 1024,
  maxDecompressedBytes: 200 * 1024 * 1024,
  uploadUrlTtlSec: 15 * 60,
  incomingOrphanHours: 24,
  exportMaxTraces: 10_000,
  exportMaxBytes: 2 * 1024 * 1024 * 1024,
  exportShardBytes: 100 * 1024 * 1024,
  exportTtlHours: 24,
  downloadUrlTtlSec: 15 * 60,
  collectionMaxItems: 10_000,
  searchChunkChars: 8_000,
  maxSearchChunks: 2_000,
  headerPromptChars: 4_000,
};

/** Redaction categories whose presence in the server pass means "new high-severity finding". */
export const HIGH_SEVERITY_CATEGORIES = [
  "secret",
  "file_content",
  "url_secret",
  "credit_card",
  "ssn",
  "iban",
] as const;
