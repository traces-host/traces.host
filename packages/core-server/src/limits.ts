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
  /** Days a moderator-removed trace keeps its content before cleanup purges it (unless on legal hold). */
  removedContentRetentionDays: number;
  /**
   * Largest canonical JSON the web process parses inside a request (download conversion on a
   * cache miss, owner edits, publishing a pending revision). Above it, conversions answer 409
   * and edits run one at a time. Owner value: 64 MiB by default (2026-12-02,
   * docs/plans/PRODUCTION_READINESS_PLAN.md § Owner values), overridable with MAX_SYNC_PARSE_BYTES
   * (docs/plans/BETA_READINESS_PLAN.md W1).
   */
  maxSyncParseBytes: number;
  /**
   * Days an anonymous reporter's contact address is kept while the report is still open. Cleanup
   * deletes it once the report is resolved in any case. Owner-set: 90, approved 2026-12-02;
   * `null` would keep it until the report is resolved. The Privacy page states this value
   * (docs/plans/BETA_READINESS_PLAN.md W8).
   */
  anonymousReportContactRetentionDays: number | null;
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
  removedContentRetentionDays: 90,
  maxSyncParseBytes: 64 * 1024 * 1024,
  anonymousReportContactRetentionDays: 90,
};
