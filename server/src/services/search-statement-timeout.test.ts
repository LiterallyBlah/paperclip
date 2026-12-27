import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, executionWorkspaces, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { OWNABLE_KINDS } from "./recovery/ownership-registry.js";
import { withSearchStatementTimeout } from "./search-statement-timeout.js";
import { parseTaskSearch, taskSearchTermMatch, taskSearchTermProbe } from "./task-search.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("bounded slow reads", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("bounded-slow-reads-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });
  const limit = async (on: Db) => (await on.execute<{ ms: string }>(sql`select current_setting('statement_timeout') as ms`))[0]!.ms;

  it("stops a search at its limit with a clear error", async () => {
    await expect(withSearchStatementTimeout(db, (tx) => tx.execute(sql`select pg_sleep(20)`), 50))
      .rejects.toMatchObject({ status: 503, details: { code: "search_timeout" } });
    await expect(withSearchStatementTimeout(db, (tx) => tx.execute(sql`select 1 / 0`))).rejects.not.toMatchObject({ status: 503 });
  });

  it("keeps a shorter limit and gives a caller's transaction its own limit back", async () => {
    await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      await tx.execute(sql`set local statement_timeout = '30s'`);
      expect(await withSearchStatementTimeout(tx, limit)).toBe("10s");
      expect(await limit(tx)).toBe("30s");
      await tx.execute(sql`set local statement_timeout = '5s'`);
      expect(await withSearchStatementTimeout(tx, limit)).toBe("5s");
    });
  });

  it("finds the same text with the indexable two-letter form", async () => {
    const texts = ["UI", "ui", "the ui.", "build", "quick", "uix", "a-ui-b", "x_ui", "é ui", "ui9", "9ui", "(UI)", "line\nui", "pui ui", "uiuiui", "u i", "", "—ui—",
      `${"filler words here ".repeat(400)}uighur ${"more text ".repeat(400)}`];
    for (const term of ["ui", "u", "uix", "u9"]) {
      const search = parseTaskSearch(term);
      const rows = await db.execute<{ t: string; plain: boolean; probe: boolean }>(sql`
        select t, ${taskSearchTermMatch(sql`t`, search, 0)} as plain, ${taskSearchTermProbe(sql`t`, search, 0)} as probe
        from unnest(array[${sql.join(texts.map((text) => sql`${text}`), sql`, `)}]::text[]) t`);
      expect(rows.filter((row) => row.plain !== row.probe)).toEqual([]);
      if (term === "ui") expect(rows.filter((row) => row.plain).length).toBeGreaterThan(8);
    }
  });

  it("lists only workspaces whose metadata says files are unsaved", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Unsaved", issuePrefix: "UNSV" });
    const add = async (metadata: Record<string, unknown> | null) => (await db.insert(executionWorkspaces)
      .values({ companyId, mode: "isolated", strategyType: "git_worktree", name: "w", metadata }).returning({ id: executionWorkspaces.id }))[0]!.id;
    const dirty = await add({ remoteWorkspace: { dirty: true } });
    await add({ remoteWorkspace: { dirty: false } });
    await add(null);
    const kind = OWNABLE_KINDS.find((entry) => entry.id === "remote_workspace_unsaved_files")!;
    expect((await kind.listInProgress!(db, 10, 0)).records.map((record) => record.recordId)).toEqual([dirty]);
  });
});
