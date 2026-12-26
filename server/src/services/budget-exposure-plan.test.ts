/** Budget exposure runs while policy and agent rows are locked, so it must not
 * read usage_json of every run or charge the agent ever had (real PostgreSQL). */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { computeObservedSpend, type SpendPolicy } from "./budget-exposure.js";

const support = await getEmbeddedPostgresTestSupport();
const now = new Date("2026-06-15T12:00:00Z");

describe.skipIf(!support.supported)("budget exposure of runs and unpriced charges", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("budget-exposure-plan-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function fixture() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Exposure lab", issuePrefix: `E${companyId.slice(0, 5)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" });
    const policy: SpendPolicy = { companyId, scopeType: "agent", scopeId: agentId, windowKind: "calendar_month_utc", metric: "billed_cents" };
    return { companyId, agentId, policy };
  }

  it("counts late receipts, and treats a missing, null or false flag as settled", async () => {
    const f = await fixture();
    const lastMonth = new Date("2026-05-10T12:00:00Z"), thisMonth = new Date("2026-06-10T12:00:00Z");
    // Each run costs a distinct power of two, so a total names its runs.
    const run = (cents: number, pending: boolean, flag: Record<string, unknown>, finishedAt: Date | null, status = "succeeded") => ({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment" as const, status, finishedAt,
      costAccountingPending: pending, usageJson: { costUsd: cents / 100, billingType: "metered_api", ...flag } });
    const late = (value: unknown) => ({ accountingLateReceiptPending: value });
    await db.insert(heartbeatRuns).values([
      run(1, false, late(true), thisMonth),
      run(2, false, late("true"), lastMonth),
      run(4, false, {}, thisMonth),
      run(8, false, late(false), thisMonth),
      run(16, false, late(null), thisMonth),
      run(32, true, {}, thisMonth),
      run(64, true, late(false), thisMonth),
      run(128, true, late(null), lastMonth),
      run(256, true, late(true), thisMonth),
      run(512, true, {}, null, "running"),
      { ...run(1024, false, {}, thisMonth), usageJson: null },
    ]);
    const spend = await computeObservedSpend(db, f.policy, now);
    // In this month's window: 1 + 32 + 64 + 256 + 512.
    expect(Number(spend.liveObservedCents)).toBe(865);
    // Exposure carries over months: also 2 and 128.
    expect(Number(spend.effectiveHeldCents)).toBe(995);
    // Terminal, and in the window or owed a late receipt.
    expect(spend.pendingRunCount).toBe(5);
  });

  it("exempts only final charges whose run lost its receipt", async () => {
    const f = await fixture();
    const charge = async (usageJson: Record<string, unknown> | null, overrides: Partial<typeof costEvents.$inferInsert> = {}, final = true) => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment",
        status: "succeeded", finishedAt: now, usageJson }).returning({ id: heartbeatRuns.id });
      await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.agentId, heartbeatRunId: run.id, provider: "test", model: "test",
        billingType: "metered_api", costStatus: "unpriced", costCents: "0", inputTokens: 10, occurredAt: now,
        idempotencyKey: `heartbeat:${run.id}:${final ? "final" : "late"}`, ...overrides });
    };
    for (const lost of [{ accountingReceiptUnavailable: true }, { accountingClosureTimedOut: "true" }, { accountingCaptureFailed: true },
      { pricingProvenance: { evidence: "usage lost on restore of the instance" } }]) await charge(lost);
    await charge({}, { costCents: "1" });
    await charge({}, { inputTokens: 0 });
    await charge({}, { billingType: "subscription_included" });
    expect((await computeObservedSpend(db, f.policy, now)).unpricedEventCount).toBe(0);
    // Everything below is usage from a complete receipt with no price.
    await charge({});
    await charge(null);
    await charge({ accountingReceiptUnavailable: false, pricingProvenance: { evidence: "price list" } });
    await charge({ accountingReceiptUnavailable: true }, {}, false);
    await charge({}, { billingType: "unknown", inputTokens: 0 });
    expect((await computeObservedSpend(db, f.policy, now)).unpricedEventCount).toBe(5);
  });

  it("reads neither the agent's finished runs nor their usage once per charge", async () => {
    const f = await fixture();
    await db.execute(sql`insert into heartbeat_runs (company_id, agent_id, invocation_source, status, finished_at, cost_accounting_pending, usage_json)
      select ${f.companyId}::uuid, ${f.agentId}::uuid, 'assignment', 'succeeded', ${now.toISOString()}::timestamptz, g % 500 = 0,
        jsonb_build_object('billingType', 'metered_api', 'pad', (select string_agg(md5(g::text || x::text), '') from generate_series(1, 100) x))
          || case when g % 500 = 1 then '{"accountingLateReceiptPending":true}'::jsonb else '{}'::jsonb end
      from generate_series(1, 2000) g`);
    await db.execute(sql`insert into cost_events (company_id, agent_id, heartbeat_run_id, provider, model, billing_type, cost_status, cost_cents, input_tokens, occurred_at, idempotency_key)
      select company_id, agent_id, id, 'test', 'test', 'metered_api', 'unpriced', 0, 10, finished_at, 'heartbeat:' || id || ':final'
      from heartbeat_runs where agent_id = ${f.agentId}::uuid`);
    await db.execute(sql`vacuum analyze heartbeat_runs`);
    await db.execute(sql`analyze cost_events`);
    let plan = "";
    const explained = new Proxy(db, { get(target, key) {
      if (key !== "execute") return Reflect.get(target, key);
      return async (query: SQL) => {
        plan = (await target.execute<{ "QUERY PLAN": string }>(sql`explain (analyze, buffers) ${query}`)).map(row => row["QUERY PLAN"]).join("\n");
        return target.execute(query);
      };
    } });
    expect(await computeObservedSpend(explained, f.policy, now)).toMatchObject({ pendingRunCount: 8, unpricedEventCount: 2000 });
    expect(plan).toContain("heartbeat_runs_company_late_receipt_pending_idx");
    expect(plan).toContain("heartbeat_runs_company_lost_receipt_idx");
    expect(plan).not.toMatch(/Seq Scan on heartbeat_runs/);
    // Unpacking usage_json takes several buffers per run; an index answer two or three.
    expect(Number(/Buffers: shared hit=(\d+)/.exec(plan)?.[1])).toBeLessThan(2000 * 4);
  });
});
