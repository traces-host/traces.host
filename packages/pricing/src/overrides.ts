import type { PriceEntry } from "./types.js";

/**
 * Hand-maintained prices that take precedence over the generated list (same provider + id
 * replaces the generated entry; anything else is added). Use this for corrections or new models
 * that upstream has not picked up yet, without regenerating the data file.
 *
 * Bump PRICING_REVISION in estimate.ts after editing so stored traces are recomputed.
 * Prices are USD per 1M tokens.
 */
export const PRICE_OVERRIDES: readonly PriceEntry[] = [];
