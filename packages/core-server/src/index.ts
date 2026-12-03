/**
 * @traces-host/core-server — all server-side domain logic for traces.host.
 *
 * Typical wiring (web or worker):
 *
 *   const config = loadConfig();
 *   const { db } = createDb(config.databaseUrl);
 *   const blobs = new S3BlobStore(config.s3);
 *   const queue = PgBossJobQueue.create(config.databaseUrl);   // await queue.boss.start() first
 *   const services = createServices({ db, blobs, queue, clock: systemClock, config: config.service,
 *                                     redact: await defaultRedactDeps(), logger: createLogger() });
 *   const card = toTraceDetail(await services.traces.get(id, viewer));
 *
 * Services throw `AppError` (code/status aligned with api-contract ERROR_CODES); use `toApiError`.
 */

// context, config, infra
export { type Clock, ManualClock, systemClock } from "./clock.js";
export { type AppConfig, loadConfig, type ServiceConfig, serviceConfig } from "./config.js";
export { defaultRedactDeps, type RedactDeps, type ServiceContext } from "./context.js";
export {
  type CreateDbOptions,
  createDb,
  type Database,
  type DbTimeouts,
  type Executor,
  pingDb,
  type Schema,
  type Transaction,
} from "./db/client.js";
export { MIGRATIONS_FOLDER } from "./db/migrations.js";
export {
  DB_PROFILES,
  DB_TIMEOUT_ENV,
  type DbProfile,
  type DbProfileName,
  dbProfileOptions,
} from "./db/profiles.js";
export type {
  AuditRow,
  CollectionRow,
  CreditEventKind,
  CreditEventRow,
  CreditFlagKind,
  CreditFlagRow,
  CreditFlagSeverity,
  CreditFlagStatus,
  CreditLotRow,
  CreditLotSource,
  DeviceClientInfo,
  DeviceRequestRow,
  DeviceRequestStatus,
  ExportRow,
  ReportRow,
  TraceRevisionRow,
  TraceRow,
  UploadRow,
  UserRow,
  VoteRow,
} from "./db/schema.js";
export * as schema from "./db/schema.js";
// error reporting (apps/errors is the tracker)
export {
  buildEvent,
  createErrorReporter,
  type ErrorReporter,
  type ErrorReporterOptions,
  errorReporterFromEnv,
  exitAfterFlush,
  type IngestEventInput,
  installProcessErrorHandlers,
  parseStack,
  type ReportContext,
} from "./errors/index.js";
export {
  AppError,
  badRequest,
  conflict,
  ERROR_STATUS,
  forbidden,
  isAppError,
  notFound,
  payloadTooLarge,
  rateLimited,
  toApiError,
  unauthorized,
} from "./errors.js";
export {
  type ExportManifest,
  planShards,
  renderDatasetCard,
  type ShardInfo,
  shardPath,
} from "./exports/dataset-card.js";
// exports (zip datasets)
export { CC0_LEGAL_CODE } from "./exports/license.js";
export {
  isPassthrough,
  type MaterializeOptions,
  materializeTrace,
  stripReasoning,
} from "./exports/materialize.js";
export { ID_PREFIXES, looksLikeId, newId } from "./ids.js";
export { createJobRunner, type JobRunContext, type JobRunner } from "./jobs.js";
export { hasAcceptedTerms, TERMS_VERSION } from "./legal.js";
export { DEFAULT_LIMITS, type Limits } from "./limits.js";
export {
  type CreateLoggerOptions,
  createLogger,
  type ErrorLogEntry,
  type Logger,
  safeError,
  scrubErrorMessage,
  scrubErrorText,
  silentLogger,
} from "./logger.js";
// api-contract mappers
export * from "./mappers.js";
export {
  CANARY_KEY,
  CanaryError,
  checkBucketCanary,
  writeCanarySentinel,
} from "./ops/canary.js";
export * from "./queue/index.js";
// ranking
export { RANKING, RATE_LIMITS, SEARCH_RANKING } from "./ranking/constants.js";
export { canUserVote, type VoteEligibility } from "./ranking/eligibility.js";
export * from "./ranking/formulas.js";
export { countsTowardRep, type RankingService, type VoteResult } from "./ranking/service.js";
export { buildSearchChunks, packChunks } from "./search/indexing.js";
export { toSearchResponse } from "./search/response.js";
// search
export {
  createPostgresSearchService,
  decodeCursor,
  encodeCursor,
  type MatchedTrace,
  type SearchResult,
  type SearchService,
  type SearchSort,
  SNIPPET_MARK_END,
  SNIPPET_MARK_START,
} from "./search/service.js";
export type { CleanupReport, CleanupService } from "./services/cleanup.js";
export {
  type BulkAddResult,
  type BulkSkipReason,
  COLLECTION_TRENDING,
  type CollectionAccess,
  type CollectionListItem,
  type CollectionService,
  type CollectionWithOwner,
  type CreateCollectionInput,
  canViewCollection,
  type UpdateCollectionInput,
} from "./services/collections.js";
export {
  bpsOf,
  type ClawbackKind,
  type CountedTokens,
  CREDIT_AGENT,
  CREDIT_FLAG_KINDS,
  CREDIT_FLAG_SEVERITY,
  CREDIT_FLAG_STATUSES,
  CREDIT_RULES,
  type CreditAdminService,
  type CreditCleanupReport,
  type CreditEarnTerms,
  type CreditFlagFilter,
  type CreditFlagListItem,
  type CreditLotStatus,
  type CreditRates,
  type CreditService,
  type CreditState,
  clawbackAmount,
  countedTokens,
  creditEarningOn,
  effectiveDebt,
  grossCredit,
  lotStatus,
  planEarn,
  takeFromLots,
} from "./services/credit.js";
export {
  DEVICE_FLOW,
  type DeviceRequestView,
  type DeviceService,
  deviceApiKeyName,
  deviceClientApp,
  generateUserCode,
  type MintApiKey,
  normalizeUserCode,
} from "./services/device.js";
export type {
  CreateExportInput,
  ExportService,
  ExportView,
} from "./services/exports.js";
export { type CreateServicesOptions, createServices, type Services } from "./services/index.js";
export {
  buildCatalog,
  costMicros,
  createInferenceRuntimeService,
  type EffectiveLimits,
  effectiveLimits,
  type GlobalSpendTotals,
  type InferenceAdminService,
  type InferenceRuntimeService,
  type InferenceSnapshot,
  inferenceBlocker,
  isNewAccount,
  isPriced,
  type KeyMeta,
  type ModelInput,
  type ModelPrices,
  normalizeBaseUrl,
  type ProviderInput,
  type RecordUsageInput,
  type RouteInput,
  routeIsPriced,
  type SettingsPatch,
  type TokenCounts,
  type UserInferenceState,
  type UserLimitsInput,
  WINDOW_KINDS,
  type WindowState,
  windowState,
} from "./services/inference.js";
// services
export { MAX_MANUAL_REDACTIONS } from "./services/manual-redactions.js";
export {
  type AdminOverview,
  type AdminUserFilter,
  type AdminUserListItem,
  type AdminUserPage,
  type AdminUserRef,
  AUDIT_CATEGORIES,
  type AuditCategory,
  type AuditEntry,
  type AuditPage,
  type ModerationService,
  type QuarantinedTrace,
  type RemovalReason,
  type ReportDetail,
  type ReportResult,
} from "./services/moderation.js";
export type { PricingService, RecomputeResult } from "./services/pricing.js";
export {
  checkTraceRedactorVersion,
  decideStatus,
  ProcessingError,
  type ProcessingService,
  type ProcessOutcome,
} from "./services/processing.js";
export type { BucketSpec, ConsumeResult, RateLimitService } from "./services/rate-limit.js";
export {
  isAdmin,
  requireAdmin,
  requireViewer,
  type StoredBlob,
  type Viewer,
} from "./services/shared.js";
export type { SiteStats, StatsService } from "./services/stats.js";
export { clientRiskFlags, extractTraceColumns } from "./services/trace-content.js";
export {
  canViewTrace,
  type DownloadLink,
  type ListOwnerOptions,
  type RemovedTraceInfo,
  type TraceService,
} from "./services/traces.js";
export { type ClientInfo, parseClientHeader, type UploadService } from "./services/uploads.js";
export { type ClerkSyncResult, ClerkUserEvent, type UserService } from "./services/users.js";
// storage & queue
export * from "./storage/index.js";
export { DecompressedTooLargeError, gunzipLimited } from "./util/gzip.js";
export { createSecretBox, parseSecretsKey, type SecretBox } from "./util/secret-box.js";
