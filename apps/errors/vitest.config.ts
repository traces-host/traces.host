import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each test file builds an in-memory Postgres with the tracker's migrations.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
