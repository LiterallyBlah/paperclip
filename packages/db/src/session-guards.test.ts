import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  databaseClientOptionsFromEnv,
  postgresJsOptions,
  SERVER_DATABASE_SESSION_GUARDS,
  withDedicatedDbConnection,
} from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

type Settings = { idle: string; lock: string; statement: string };
const readSettings = async (db: ReturnType<typeof createDb>): Promise<Settings> => {
  const [idle] = await db.execute<{ idle_in_transaction_session_timeout: string }>(sql`SHOW idle_in_transaction_session_timeout`);
  const [lock] = await db.execute<{ lock_timeout: string }>(sql`SHOW lock_timeout`);
  const [statement] = await db.execute<{ statement_timeout: string }>(sql`SHOW statement_timeout`);
  return { idle: idle!.idle_in_transaction_session_timeout, lock: lock!.lock_timeout, statement: statement!.statement_timeout };
};

describe("database session guard options (BLA-8017)", () => {
  it("sends the guards as startup parameters and reads overrides from the environment", () => {
    expect(postgresJsOptions(SERVER_DATABASE_SESSION_GUARDS)).toEqual({
      connection: { idle_in_transaction_session_timeout: "300000", lock_timeout: "120000", statement_timeout: "600000" },
    });
    expect(databaseClientOptionsFromEnv({
      DATABASE_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS: "0",
      DATABASE_LOCK_TIMEOUT_MS: "5000",
      DATABASE_STATEMENT_TIMEOUT_MS: "60000",
    })).toEqual({ idleInTransactionSessionTimeoutMs: 0, lockTimeoutMs: 5000, statementTimeoutMs: 60000 });
    expect(() => databaseClientOptionsFromEnv({ DATABASE_LOCK_TIMEOUT_MS: "1s" })).toThrow(/non-negative integer/);
  });
});

describe.skipIf(!support.supported)("database session guards on a real PostgreSQL (BLA-8017)", () => {
  let database: EmbeddedPostgresTestDatabase;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-session-guards-");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await database?.cleanup(); });

  it("applies the guards to app sessions and exempts the long advisory-lock connections", async () => {
    const db = createDb(database.connectionString, { ...SERVER_DATABASE_SESSION_GUARDS });
    try {
      expect(await readSettings(db)).toEqual({ idle: "5min", lock: "2min", statement: "10min" });
      // Inside a transaction too: the guard is a session setting, not a per-query one.
      expect(await db.transaction(async tx => readSettings(tx as unknown as typeof db)))
        .toEqual({ idle: "5min", lock: "2min", statement: "10min" });
      // Dedicated lock connections keep the idle guard (their keepalive honours it)
      // but may wait for, or hold, a lock longer than an app statement.
      expect(await withDedicatedDbConnection(db, dedicated => readSettings(dedicated)))
        .toEqual({ idle: "5min", lock: "0", statement: "0" });
    } finally {
      await db.$client.end({ timeout: 1 });
    }
    // Clients without the guards (migrations, CLIs, backups) keep PostgreSQL's defaults.
    const plain = createDb(database.connectionString);
    try {
      expect(await readSettings(plain)).toEqual({ idle: "0", lock: "0", statement: "0" });
    } finally {
      await plain.$client.end({ timeout: 1 });
    }
  });

  it("ends a transaction that holds a row lock and goes idle, so other writers proceed and the pool recovers", async () => {
    const control = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const db = createDb(database.connectionString, { idleInTransactionSessionTimeoutMs: 500, maxConnections: 2 });
    try {
      await control.unsafe("drop table if exists guard_agents");
      await control.unsafe("create table guard_agents (id integer primary key, status text)");
      await control.unsafe("insert into guard_agents values (1, 'idle')");

      // The freeze: a transaction locks the agent row, then awaits work that never settles.
      let resume!: () => void;
      const stuck = new Promise<void>(resolve => { resume = resolve; });
      let lockedPid = 0;
      const holder = db.transaction(async tx => {
        const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid from guard_agents where id = 1 for no key update`);
        lockedPid = row!.pid;
        await stuck;
        await tx.execute(sql`update guard_agents set status = 'running' where id = 1`);
      });
      const holderOutcome = holder.then(() => "committed", (error: { code?: string }) => error?.code ?? "rejected");
      await expect.poll(() => lockedPid, { timeout: 5_000 }).toBeGreaterThan(0);

      // While it holds the row, the budget fence's NOWAIT lock fails, as on 4 Dec.
      await expect(control.begin(tx => tx.unsafe("select id from guard_agents where id = 1 for no key update nowait")))
        .rejects.toMatchObject({ code: "55P03" });

      // PostgreSQL ends the idle session; the holder's transaction rejects instead of hanging.
      expect(await holderOutcome).not.toBe("committed");
      const [after] = await control.begin(tx => tx.unsafe("select id from guard_agents where id = 1 for no key update nowait"));
      expect(after).toEqual({ id: 1 });
      const [terminated] = await control.unsafe("select count(*)::int as n from pg_stat_activity where pid = $1", [lockedPid]);
      expect(terminated).toEqual({ n: 0 });

      // The suspended callback resumes on the dead connection without crashing the process.
      resume();
      await new Promise(resolve => setTimeout(resolve, 50));
      // The pool replaces the connection and keeps serving queries.
      const [row] = await db.execute<{ status: string }>(sql`select status from guard_agents where id = 1`);
      expect(row).toEqual({ status: "idle" });
    } finally {
      await db.$client.end({ timeout: 1 });
      await control.end({ timeout: 1 });
    }
  }, 20_000);
});
