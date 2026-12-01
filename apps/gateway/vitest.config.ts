import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each test builds an in-memory Postgres with every migration (as core-server's tests do),
    // which can take well over vitest's 10 s default under a parallel `turbo run test`.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
