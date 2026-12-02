import { defineConfig } from "drizzle-kit";

// `drizzle-kit generate` needs no database. Migrations are applied by scripts/migrate.ts.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL ?? "postgres://localhost/traces_errors" },
  strict: true,
  verbose: true,
});
