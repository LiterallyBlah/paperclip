import { channel } from "node:diagnostics_channel";

/** How long an application transaction may stay open before it is reported. */
export const LONG_TRANSACTION_REPORT_MS = 60_000;
const MAX_QUERY_LENGTH = 2_000;

export type LongTransactionReport = {
  applicationName: string;
  ageMs: number;
  /** The same two states `pg_stat_activity` shows for an open transaction. */
  state: "active" | "idle in transaction";
  /** Parameterized text of the current statement, or of the last one when idle. Never bound values. */
  query: string | null;
};
type Reporter = (report: LongTransactionReport) => void;
type QueryObject = object & { strings?: readonly unknown[] };
type LifecycleEvent = { query?: QueryObject; state?: string };

let reporter: Reporter | null = null;
let thresholdMs = LONG_TRANSACTION_REPORT_MS;
const lifecycle = channel("paperclip.postgres.query.v1");
const owners = new WeakMap<object, TransactionWatch>();

function settled(value: unknown) {
  const { query, state } = value as LifecycleEvent;
  if (!query || (state !== "resolved" && state !== "rejected")) return;
  owners.get(query)?.settle(query);
}

/** Reports each transaction that is still open after `afterMs`, once. Without a
 * reporter, transactions are not watched. Returns a function that stops it. */
export function reportLongTransactions(report: Reporter, afterMs = LONG_TRANSACTION_REPORT_MS): () => void {
  if (!reporter) lifecycle.subscribe(settled);
  reporter = report;
  thresholdMs = afterMs;
  return () => {
    if (reporter !== report) return;
    reporter = null;
    lifecycle.unsubscribe(settled);
  };
}

/** Watches one open transaction. One unreferenced timer per transaction, so an
 * idle process does no work for it. */
export class TransactionWatch {
  private startedAt = 0;
  private readonly running = new Set<object>();
  private text: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(private readonly applicationName: string) {}

  static create(applicationName: string): TransactionWatch | null {
    return reporter ? new TransactionWatch(applicationName) : null;
  }

  /** Called with the transaction, and with each savepoint in it. The clock starts
   * here, after `BEGIN`: a wait for a pool connection is not an open transaction.
   *
   * Records statements sent on this transaction's own connection. A statement
   * that code inside the transaction sends through the pool is not one of them:
   * the transaction is idle while it runs. */
  observe(tx: unknown): void {
    if (!this.timer) {
      this.startedAt = performance.now();
      this.timer = setTimeout(() => this.report(), thresholdMs);
      this.timer.unref?.();
    }
    const client = (tx as { _?: { session?: { client?: { unsafe?: unknown } } } })?._?.session?.client;
    const unsafe = client?.unsafe;
    if (!client || typeof unsafe !== "function") return;
    client.unsafe = (...args: unknown[]) => {
      const query = Reflect.apply(unsafe, client, args) as object;
      if (typeof args[0] === "string") this.text = args[0];
      owners.set(query, this);
      this.running.add(query);
      return query;
    };
  }

  settle(query: object): void {
    this.running.delete(query);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private report(): void {
    try {
      reporter?.({
        applicationName: this.applicationName,
        ageMs: Math.round(performance.now() - this.startedAt),
        state: this.running.size > 0 ? "active" : "idle in transaction",
        query: this.text === null ? null : this.text.replace(/\s+/g, " ").trim().slice(0, MAX_QUERY_LENGTH),
      });
    } catch {
      // Reporting must never affect the transaction.
    }
  }
}
