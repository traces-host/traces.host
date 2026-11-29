import { type SQL, sql } from "drizzle-orm";
import type { Executor } from "./client.js";

/** Runs raw SQL and returns rows for both postgres-js (array result) and PGlite ({ rows }). */
export async function queryRows<T>(db: Executor, query: SQL): Promise<T[]> {
  const r = (await db.execute(query)) as unknown;
  if (Array.isArray(r)) return r as T[];
  return ((r as { rows?: T[] }).rows ?? []) as T[];
}

/** Removes characters Postgres text cannot store (NUL) and replaces lone surrogates. */
export function pgSafeText(s: string): string {
  return s.replaceAll("\0", "").toWellFormed();
}

/** Postgres text[] literal parameter (works for both drivers). */
export function textArray(values: readonly string[]): SQL {
  return sql`${`{${values.map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`}::text[]`;
}

/** Splits an array into chunks of `size`. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Escapes LIKE/ILIKE wildcards. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
