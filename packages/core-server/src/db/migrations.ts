import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Absolute path of the generated SQL migrations (packages/core-server/drizzle).
 * Built with path.join rather than `new URL("../../drizzle", import.meta.url)`: bundlers
 * (webpack in apps/web) treat that URL form as an asset import and fail on a directory.
 * Only meaningful when running from source (tests, scripts); the web app never reads it.
 */
export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
