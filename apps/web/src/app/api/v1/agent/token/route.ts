import { mintToken, type TokenResponse } from "@traces-host/agent-protocol";
import { AppError, RATE_LIMITS } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { webEnv } from "@/server/env";
import { json, route } from "@/server/http";

/**
 * Traces Code only (not a public API): exchanges the agent's traces.host credential for a
 * short-lived inference gateway token plus its request-signing secret.
 */
export const POST = route(async (req) => {
  const { user } = await requireUser(req);
  const env = webEnv();
  if (!env.AGENT_TOKEN_SECRET || !env.GATEWAY_URL) {
    throw new AppError(
      "service_unavailable",
      "Traces Code inference is not configured on this server",
    );
  }
  const services = await getServices();
  await services.rateLimit.consumeOrThrow(`agent-token:${user.id}`, 1, RATE_LIMITS.agentToken);
  const minted = await mintToken(env.AGENT_TOKEN_SECRET, user.id);
  const body: TokenResponse = {
    token: minted.token,
    signingSecret: minted.signingSecret,
    expiresAt: minted.expiresAt.toISOString(),
    gatewayUrl: env.GATEWAY_URL,
  };
  return json(body, { headers: { "cache-control": "no-store" } });
});
