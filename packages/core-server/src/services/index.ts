import type { ServiceContext } from "../context.js";
import { createRankingService } from "../ranking/service.js";
import { createPostgresSearchService, type SearchService } from "../search/service.js";
import { createCleanupService } from "./cleanup.js";
import { createCollectionService } from "./collections.js";
import { createCreditAdminService, createCreditService } from "./credit.js";
import { createDeviceService, type MintApiKey } from "./device.js";
import { createExportService } from "./exports.js";
import { createInferenceAdminService, createInferenceRuntimeService } from "./inference.js";
import { createModerationService } from "./moderation.js";
import { createPricingService } from "./pricing.js";
import { createProcessingService } from "./processing.js";
import { createRateLimitService } from "./rate-limit.js";
import { createStatsService } from "./stats.js";
import { createTraceService } from "./traces.js";
import { createUploadService } from "./uploads.js";
import { createUserService } from "./users.js";

export interface CreateServicesOptions {
  /** Swap the search backend (defaults to Postgres FTS). */
  search?: SearchService;
  /** Mints the CLI credential for the fallback device flow (apps/web injects Clerk API keys). */
  mintApiKey?: MintApiKey;
}

/** Wires every service against one context. Cheap: call once per process. */
export function createServices(ctx: ServiceContext, opts: CreateServicesOptions = {}) {
  const rateLimit = createRateLimitService(ctx);
  const ranking = createRankingService(ctx, { rateLimit });
  const search = opts.search ?? createPostgresSearchService(ctx);
  const users = createUserService(ctx, { ranking });
  const uploads = createUploadService(ctx, { rateLimit });
  const processing = createProcessingService(ctx, { ranking });
  const traces = createTraceService(ctx, { ranking, rateLimit });
  const collections = createCollectionService(ctx);
  const exports = createExportService(ctx, { search, collections, rateLimit });
  const moderation = createModerationService(ctx, { ranking, rateLimit });
  const cleanup = createCleanupService(ctx, { processing });
  const device = createDeviceService(ctx, { mintApiKey: opts.mintApiKey });
  const stats = createStatsService(ctx);
  const pricing = createPricingService(ctx);
  const inference = createInferenceRuntimeService(ctx);
  const inferenceAdmin = createInferenceAdminService(ctx);
  const credit = createCreditService(ctx);
  const creditAdmin = createCreditAdminService(ctx);
  return {
    ctx,
    rateLimit,
    ranking,
    search,
    users,
    uploads,
    processing,
    traces,
    collections,
    exports,
    moderation,
    cleanup,
    device,
    stats,
    pricing,
    inference,
    inferenceAdmin,
    credit,
    creditAdmin,
  };
}

export type Services = ReturnType<typeof createServices>;
