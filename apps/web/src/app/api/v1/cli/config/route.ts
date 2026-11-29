import type { CliConfig } from "@traces-host/api-contract";
import { DEFAULT_LIMITS } from "@traces-host/core-server";
import { webEnv } from "@/server/env";
import { json, route } from "@/server/http";

/** CLI bootstrap: public values only (never secrets). Reachable by outdated CLIs on purpose. */
export const GET = route(
  async () => {
    const env = webEnv();
    const body: CliConfig = {
      clerkFrontendApi: env.CLERK_FRONTEND_API,
      oauthClientId: env.CLERK_OAUTH_CLIENT_ID,
      deviceGrant: env.CLERK_DEVICE_GRANT,
      minCliVersion: env.MIN_CLI_VERSION,
      minRedactorVersion: env.MIN_REDACTOR_VERSION,
      maxUploadBytes: DEFAULT_LIMITS.maxUploadBytes,
    };
    return json(body, { headers: { "cache-control": "public, max-age=300" } });
  },
  { skipVersionCheck: true },
);
