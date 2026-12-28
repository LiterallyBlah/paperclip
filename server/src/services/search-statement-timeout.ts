import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";

/** The longest one search statement may run. A search reads issues, comments
 * and documents; past this it costs the database more than the answer is worth. */
export const SEARCH_STATEMENT_TIMEOUT_MS = 10_000;

function isStatementTimeout(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === "57014") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Runs `search` with a limit on each statement. A shorter limit already in
 * force is kept, and a caller's own transaction gets its limit back. */
export async function withSearchStatementTimeout<T>(
  db: Db,
  search: (db: Db) => Promise<T>,
  timeoutMs = SEARCH_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  try {
    return await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const [current] = await tx.execute<{ ms: number }>(
        sql`select setting::int as ms from pg_settings where name = 'statement_timeout'`);
      const previous = Number(current?.ms ?? 0);
      if (previous > 0 && previous <= timeoutMs) return search(tx);
      await tx.execute(sql`select set_config('statement_timeout', ${String(timeoutMs)}, true)`);
      const result = await search(tx);
      await tx.execute(sql`select set_config('statement_timeout', ${String(previous)}, true)`);
      return result;
    });
  } catch (error) {
    if (isStatementTimeout(error)) {
      throw new HttpError(503, "Search took too long. Try a longer or more specific search.", { code: "search_timeout" });
    }
    throw error;
  }
}
