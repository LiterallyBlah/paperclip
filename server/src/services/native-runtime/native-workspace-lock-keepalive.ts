import { setTimeout } from "node:timers/promises";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

export async function withWorkspaceLockKeepalive<T>(
  lock: Pick<Db, "execute">,
  idleTimeoutMs: number,
  work: () => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return work();
  const stop = new AbortController();
  const interval = Math.max(1, Math.min(30_000, Math.floor(idleTimeoutMs / 3)));
  const keeper = (async () => {
    while (!stop.signal.aborted) {
      await setTimeout(interval, undefined, { signal: stop.signal, ref: false });
      await lock.execute(sql`select 1`);
    }
  })().catch(() => undefined);
  try {
    return await work();
  } finally {
    stop.abort();
    await keeper;
  }
}

/**
 * Keep a lock-holding transaction alive for its session's own
 * `idle_in_transaction_session_timeout`, read from the session (BLA-8017: the
 * server's connections carry it as a startup parameter). Use it on a dedicated
 * lock transaction whose work runs elsewhere, so the guard cannot end the
 * session and release the lock while the work still runs.
 */
export async function withTransactionKeepalive<T>(lock: Pick<Db, "execute">, work: () => Promise<T>): Promise<T> {
  const rows = await lock.execute(sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`);
  return withWorkspaceLockKeepalive(lock, Number((rows as unknown as Array<{ idle_timeout_ms?: unknown }>)[0]?.idle_timeout_ms), work);
}
