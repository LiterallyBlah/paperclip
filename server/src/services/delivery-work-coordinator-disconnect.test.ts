import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

const support = await getEmbeddedPostgresTestSupport();

// BLA-8017: on 4 Dec, terminating two stuck backends ended the server. Each
// stuck transaction's callback resumed on its dead connection, the driver's
// queued write threw inside setImmediate, and Node exited on the uncaught
// TypeError. A closed connection must only fail that pass, which is logged and
// retried.
describe.skipIf(!support.supported)("delivery reconciliation survives a terminated database backend", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => { database = await startEmbeddedPostgresTestDatabase("delivery-disconnect-"); }, 120_000);
  afterAll(async () => { await database?.cleanup(); });

  it("logs the CONNECTION_CLOSED pass, keeps the process up and recovers the queue", async () => {
    const control = createDb(database.connectionString, { maxConnections: 1 });
    const db = createDb(database.connectionString, { maxConnections: 2 });
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => { uncaught.push(error); };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    const errors: Array<{ error: unknown; queue: string }> = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db, canRun: () => true, canReconcile: () => true,
      onError: (error, queue) => { errors.push({ error, queue }); },
    });
    try {
      await control.execute(sql`create table delivery_probe (id integer primary key, runs integer not null)`);
      await control.execute(sql`insert into delivery_probe values (1, 0)`);
      let pass = 0;
      let backendPid = 0;
      let resume!: () => void;
      const resumed = new Promise<void>(resolve => { resume = resolve; });
      const worker = coordinator.register(DELIVERY_QUEUES.agentTimers, {
        retryMs: 25,
        hasPending: async () => false,
        run: async () => {
          pass++;
          await db.transaction(async tx => {
            const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid from delivery_probe where id = 1 for no key update`);
            if (pass === 1) {
              backendPid = row!.pid;
              await resumed; // The stuck await of the incident.
            }
            // Pass 1 resumes here after its backend is gone: this write used to crash the process.
            await tx.execute(sql`update delivery_probe set runs = runs + 1 where id = 1`);
          });
        },
      });
      await expect.poll(() => backendPid, { timeout: 5_000 }).toBeGreaterThan(0);

      await control.execute(sql`select pg_terminate_backend(${backendPid})`);
      resume();
      await expect.poll(() => errors.length, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(errors[0]).toMatchObject({ queue: DELIVERY_QUEUES.agentTimers });
      expect(String((errors[0]!.error as { code?: string }).code ?? errors[0]!.error)).toMatch(/CONNECTION_|57P01/);

      // The failed pass reschedules itself; the next one commits on a fresh connection.
      worker.wake();
      await expect.poll(async () => (await control.execute<{ runs: number }>(sql`select runs from delivery_probe where id = 1`))[0]!.runs, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(uncaught).toEqual([]);
      const [alive] = await db.execute<{ ok: number }>(sql`select 1 as ok`);
      expect(alive).toEqual({ ok: 1 });
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
      await coordinator.stop();
      await db.$client.end({ timeout: 1 });
      await control.$client.end({ timeout: 1 });
    }
  }, 30_000);
});
