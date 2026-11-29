/** Stand-in for `@clerk/nextjs/webhooks`: tests decide what `verifyWebhook` returns or throws. */
import { vi } from "vitest";

export const verifyWebhook = vi.fn(async (_req: Request, _opts?: unknown): Promise<unknown> => {
  throw new Error("verifyWebhook not configured for this test");
});
