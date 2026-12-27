import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  DEFAULT_DATABASE_APPLICATION_NAME,
  applyPendingMigrations,
  createDb,
  inspectMigrations,
  resetPostgresDatabase,
} from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-client-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function migrationHash(migrationFile: string): Promise<string> {
  const content = await fs.promises.readFile(
    new URL(`./migrations/${migrationFile}`, import.meta.url),
    "utf8",
  );
  return createHash("sha256").update(content).digest("hex");
}

const userVisibleUpdatedAtTables = new Set([
  "companies",
  "heartbeat_runs",
  "issue_comments",
  "issues",
  "routine_runs",
  "routines",
]);

const migrationUpdatedAtUpdateAllowlist = new Map<string, ReadonlySet<string>>([
  [
    "0105_instance_scoped_environments.sql",
    new Set(["issues"]),
  ],
  [
    "0131_repair_run_responsible_user_context_refs.sql",
    new Set(["heartbeat_runs"]),
  ],
  [
    "0135_repair_run_responsible_user_updated_at_sweep.sql",
    new Set(["companies", "heartbeat_runs", "issues", "routine_runs", "routines"]),
  ],
]);

function findUserVisibleUpdatedAtBackfillViolations(
  migrationFile: string,
  content: string,
): string[] {
  const allowedTables = migrationUpdatedAtUpdateAllowlist.get(migrationFile) ?? new Set<string>();
  const violations: string[] = [];

  for (const statement of content.split("--> statement-breakpoint")) {
    const updateMatch = statement.match(/\bUPDATE\s+"([^"]+)"/i);
    if (!updateMatch) continue;

    const tableName = updateMatch[1];
    if (!userVisibleUpdatedAtTables.has(tableName)) continue;
    if (!/\bSET\b[\s\S]*"updated_at"\s*=/i.test(statement)) continue;
    if (allowedTables.has(tableName)) continue;

    violations.push(`${migrationFile}: UPDATE "${tableName}" sets updated_at`);
  }

  return violations;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres migration tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("createDb pool defaults", () => {
  it("names its backends and closes them once idle", async () => {
    const url = await createTempDatabase();
    const observer = postgres(url, { max: 1, onnotice: () => {} });
    cleanups.push(async () => {
      await observer.end({ timeout: 1 });
    });

    const backendsNamed = async (name: string) => {
      const rows = await observer`
        select count(*)::int as count from pg_stat_activity where application_name = ${name}
      `;
      return rows[0]?.count ?? 0;
    };

    const db = createDb(url);
    cleanups.push(async () => {
      await db.$client.end({ timeout: 1 });
    });
    const [self] = await db.$client`select application_name from pg_stat_activity where pid = pg_backend_pid()`;
    expect(self?.application_name).toBe(DEFAULT_DATABASE_APPLICATION_NAME);

    const shortLived = createDb(url, { applicationName: "paperclip-idle-test", idleTimeoutSeconds: 1 });
    cleanups.push(async () => {
      await shortLived.$client.end({ timeout: 1 });
    });
    await shortLived.$client`select 1`;
    expect(await backendsNamed("paperclip-idle-test")).toBe(1);

    // The driver closes the idle connection after `idle_timeout`; without the
    // option (the driver default) the backend would stay until the process
    // exits. Wait past the timeout, then poll PostgreSQL's own view.
    const deadline = Date.now() + 10_000;
    let remaining = await backendsNamed("paperclip-idle-test");
    while (remaining > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      remaining = await backendsNamed("paperclip-idle-test");
    }
    expect(remaining).toBe(0);
  }, 30_000);
});

describeEmbeddedPostgres("resetPostgresDatabase", () => {
  it("recreates an existing database so stale tables are removed", async () => {
    const connectionString = await createTempDatabase();
    const adminUrl = new URL(connectionString);
    const databaseName = adminUrl.pathname.replace(/^\//, "");
    adminUrl.pathname = "/postgres";

    const setupSql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      await setupSql.unsafe(`CREATE TABLE stale_reseed_target_only (id integer PRIMARY KEY)`);
    } finally {
      await setupSql.end();
    }

    await resetPostgresDatabase(adminUrl.toString(), databaseName);

    const verifySql = postgres(connectionString, { max: 1, onnotice: () => {} });
    try {
      const rows = await verifySql.unsafe<{ stale_table: string | null }[]>(
        `SELECT to_regclass('public.stale_reseed_target_only')::text AS stale_table`,
      );
      expect(rows[0]?.stale_table).toBeNull();
    } finally {
      await verifySql.end();
    }
  }, 30_000);
});

describeEmbeddedPostgres("applyPendingMigrations", () => {
  it("rejects unallowlisted migration backfills that bump updated_at on user-visible tables", async () => {
    const entries = await fs.promises.readdir(new URL("./migrations", import.meta.url), {
      withFileTypes: true,
    });
    const violations: string[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
      const content = await fs.promises.readFile(
        new URL(`./migrations/${entry.name}`, import.meta.url),
        "utf8",
      );
      violations.push(...findUserVisibleUpdatedAtBackfillViolations(entry.name, content));
    }

    expect(violations).toEqual([]);
    expect(
      findUserVisibleUpdatedAtBackfillViolations(
        "9999_bad_backfill.sql",
        `
          UPDATE "issues" AS i
          SET "responsible_user_id" = 'owner-user',
              "updated_at" = now()
          WHERE i."responsible_user_id" IS NULL;
        `,
      ),
    ).toEqual(['9999_bad_backfill.sql: UPDATE "issues" sets updated_at']);
  });

  it(
    "applies an inserted earlier migration without replaying later legacy migrations",
    async () => {
      const connectionString = await createTempDatabase();

      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const richMagnetoHash = await migrationHash("0030_rich_magneto.sql");

        await sql.unsafe(
          `DELETE FROM "drizzle"."__drizzle_migrations" WHERE hash = '${richMagnetoHash}'`,
        );
        await sql.unsafe(`DROP TABLE "company_logos"`);
      } finally {
        await sql.end();
      }

      const pendingState = await inspectMigrations(connectionString);
      expect(pendingState).toMatchObject({
        status: "needsMigrations",
        pendingMigrations: ["0030_rich_magneto.sql"],
        reason: "pending-migrations",
      });

      await applyPendingMigrations(connectionString);

      const finalState = await inspectMigrations(connectionString);
      expect(finalState.status).toBe("upToDate");

      const verifySql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        const rows = await verifySql.unsafe<{ table_name: string }[]>(
          `
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN ('company_logos', 'execution_workspaces')
            ORDER BY table_name
          `,
        );
        expect(rows.map((row) => row.table_name)).toEqual([
          "company_logos",
          "execution_workspaces",
        ]);
      } finally {
        await verifySql.end();
      }
    },
    20_000,
  );
});

describeEmbeddedPostgres("flag columns copied from stored JSON", () => {
  const migration = fs.readFileSync(new URL("./migrations/0539_aberrant_the_santerians.sql", import.meta.url), "utf8")
    .split("--> statement-breakpoint");
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sql: ReturnType<typeof postgres>;
  const companyId = randomUUID(), agentId = randomUUID();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("json-flag-columns-");
    sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    await sql`insert into companies (id, name, issue_prefix) values (${companyId}, 'Flags', 'FLAG')`;
    await sql`insert into agents (id, company_id, name, role, status, adapter_type) values (${agentId}, ${companyId}, 'Worker', 'engineer', 'idle', 'process')`;
  }, 120_000);
  afterAll(async () => { await sql?.end(); await database?.cleanup(); });

  const usages: Array<[string | null, boolean, boolean]> = [
    [null, false, false], ["{}", false, false], ["[]", false, false], ['"text"', false, false],
    ['{"accountingLateReceiptPending":true}', true, false], ['{"accountingLateReceiptPending":"true"}', true, false],
    ['{"accountingLateReceiptPending":false}', false, false], ['{"accountingLateReceiptPending":null}', false, false],
    ['{"accountingReceiptUnavailable":true}', false, true], ['{"accountingClosureTimedOut":"true"}', false, true],
    ['{"accountingCaptureFailed":true,"accountingLateReceiptPending":true}', true, true],
    ['{"pricingProvenance":{"evidence":"usage lost on restore of x"}}', false, true],
    ['{"pricingProvenance":{"evidence":"price list"}}', false, false],
  ];
  const metadatas: Array<[string | null, boolean]> = [
    [null, false], ["{}", false], ["[]", false], ['{"remoteWorkspace":null}', false], ['{"remoteWorkspace":{"dirty":true}}', true],
    ['{"remoteWorkspace":{"dirty":false}}', false], ['{"remoteWorkspace":{"dirty":"unexpected"}}', false],
  ];
  const addRun = async (usage: string | null) => (await sql`insert into heartbeat_runs (company_id, agent_id, invocation_source, status, usage_json)
    values (${companyId}, ${agentId}, 'assignment', 'succeeded', ${usage}::text::jsonb) returning id, accounting_late_receipt_pending as late, accounting_receipt_lost as lost`)[0]!;
  const addWorkspace = async (metadata: string | null) => (await sql`insert into execution_workspaces (company_id, mode, strategy_type, name, metadata)
    values (${companyId}, 'isolated', 'git_worktree', 'w', ${metadata}::text::jsonb) returning id, remote_workspace_dirty as dirty`)[0]!;

  it("follows every write of the JSON, and ignores a direct write", async () => {
    for (const [usage, late, lost] of usages) expect(await addRun(usage), String(usage)).toMatchObject({ late, lost });
    for (const [metadata, dirty] of metadatas) expect(await addWorkspace(metadata), String(metadata)).toMatchObject({ dirty });
    const run = await addRun("{}"), read = async () => (await sql`select accounting_late_receipt_pending as late, accounting_receipt_lost as lost from heartbeat_runs where id = ${run.id}`)[0];
    await sql`update heartbeat_runs set usage_json = usage_json || '{"accountingLateReceiptPending":true}'::jsonb where id = ${run.id}`;
    expect(await read()).toEqual({ late: true, lost: false });
    await sql`update heartbeat_runs set status = 'failed' where id = ${run.id}`;
    expect(await read()).toEqual({ late: true, lost: false });
    await sql`update heartbeat_runs set accounting_late_receipt_pending = false, accounting_receipt_lost = true where id = ${run.id}`;
    expect(await read()).toEqual({ late: true, lost: false });
    await sql`update heartbeat_runs set usage_json = usage_json - 'accountingLateReceiptPending' where id = ${run.id}`;
    expect(await read()).toEqual({ late: false, lost: false });
    const workspace = await addWorkspace('{"remoteWorkspace":{"dirty":true}}');
    await sql`update execution_workspaces set metadata = jsonb_set(metadata, '{remoteWorkspace,dirty}', 'false') where id = ${workspace.id}`;
    expect((await sql`select remote_workspace_dirty as dirty from execution_workspaces where id = ${workspace.id}`)[0]).toEqual({ dirty: false });
  });

  it("lets ANALYZE skip the stored usage JSON", async () => {
    // Random text does not compress, so every usage_json is stored out of line.
    await sql`insert into heartbeat_runs (company_id, agent_id, invocation_source, status, usage_json)
      select ${companyId}, ${agentId}, 'assignment', 'succeeded',
        jsonb_build_object('filler', (select string_agg(md5(random()::text || n || i), '') from generate_series(1, 200) i))
      from generate_series(1, 100) n`;
    const storedReads = async () => {
      await sql`select pg_stat_force_next_flush()`;
      return Number((await sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as blocks
        from pg_statio_all_tables where relid = 'heartbeat_runs'::regclass`)[0]!.blocks);
    };
    const analyzeReads = async () => {
      const before = await storedReads();
      await sql`analyze heartbeat_runs`;
      return await storedReads() - before;
    };
    await sql`drop index if exists old_late_receipt_idx`;
    expect(await analyzeReads()).toBe(0);
    // The index this migration replaced, to show the count does see such reads:
    // at least one for each stored value.
    await sql.unsafe(`create index old_late_receipt_idx on heartbeat_runs (company_id) where (usage_json->>'accountingLateReceiptPending') = 'true'`);
    expect(await analyzeReads()).toBeGreaterThanOrEqual(100);
    await sql`drop index old_late_receipt_idx`;
  });

  it("backfills rows written before the columns existed, and can run again", async () => {
    // Put the tables back as 0538 left them, then add rows with no trigger.
    await sql.unsafe(`alter table heartbeat_runs drop column accounting_late_receipt_pending cascade, drop column accounting_receipt_lost cascade;
      alter table execution_workspaces drop column remote_workspace_dirty cascade;
      drop trigger if exists heartbeat_runs_set_accounting_flags on heartbeat_runs;
      drop trigger if exists execution_workspaces_set_remote_dirty on execution_workspaces;
      delete from heartbeat_runs; delete from execution_workspaces;`);
    for (const statement of fs.readFileSync(new URL("./migrations/0537_budget_exposure_pending_indexes.sql", import.meta.url), "utf8").split("--> statement-breakpoint")) await sql.unsafe(statement);
    await sql`insert into heartbeat_runs (company_id, agent_id, invocation_source, status, usage_json)
      select ${companyId}, ${agentId}, 'assignment', 'succeeded', u::jsonb from unnest(${sql.array(usages.map(([usage]) => usage))}::text[]) u, generate_series(1, 120)`;
    await sql`insert into execution_workspaces (company_id, mode, strategy_type, name, metadata)
      select ${companyId}, 'isolated', 'git_worktree', 'w', m::jsonb from unnest(${sql.array(metadatas.map(([metadata]) => metadata))}::text[]) m, generate_series(1, 120)`;
    for (let pass = 0; pass < 2; pass += 1) {
      for (const statement of migration) await sql.unsafe(statement);
      expect((await sql`select count(*) filter (where accounting_late_receipt_pending)::int as late,
        count(*) filter (where accounting_receipt_lost)::int as lost, count(*)::int as all from heartbeat_runs`)[0])
        .toEqual({ late: 3 * 120, lost: 4 * 120, all: usages.length * 120 });
      expect((await sql`select count(*) filter (where remote_workspace_dirty)::int as dirty,
        count(*) filter (where remote_workspace_dirty and metadata->'remoteWorkspace'->>'dirty' = 'true')::int as right from execution_workspaces`)[0])
        .toEqual({ dirty: 120, right: 120 });
    }
    const indexes = (await sql`select indexname from pg_indexes where tablename in ('heartbeat_runs', 'execution_workspaces', 'cost_events')`).map(row => row.indexname);
    expect(indexes).toEqual(expect.arrayContaining(["execution_workspaces_remote_dirty_idx", "heartbeat_runs_company_late_receipt_flag_idx",
      "heartbeat_runs_company_receipt_lost_flag_idx", "cost_events_company_agent_occurred_cost_idx"]));
    expect(indexes).not.toContain("heartbeat_runs_company_lost_receipt_idx");
  });
});
