import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./test/stubs/server-only.ts", import.meta.url)),
    },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Route handlers read env at call time; give them deterministic values.
    env: {
      APP_URL: "https://traces.test",
      MIN_CLI_VERSION: "0.2.0",
      MIN_REDACTOR_VERSION: "0.1.0",
      CLERK_FRONTEND_API: "https://clerk.traces.test",
      CLERK_OAUTH_CLIENT_ID: "oauth_client_test",
      CLERK_DEVICE_GRANT: "false",
      ADMIN_GITHUB_IDS: "",
      TRUSTED_PROXY_HOPS: "1",
    },
  },
});
