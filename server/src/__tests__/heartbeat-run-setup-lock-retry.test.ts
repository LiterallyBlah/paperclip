/**
 * Run setup while another session holds the agent row (real PostgreSQL).
 *
 * Budget evaluation locks agent rows. A setup write that waits on one gives up
 * at the pool's lock timeout with 55P03, and a single lost wait used to fail
 * the whole run before its provider started.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const setup = vi.hoisted(() => ({ afterTrustPreset: async (_agentId: string) => {} }));
vi.mock("../services/run-trust-preset.js", async original => {
  const actual = await original<typeof import("../services/run-trust-preset.js")>();
  return { ...actual, resolveAndRetainRunTrustPreset: async (...args: Parameters<typeof actual.resolveAndRetainRunTrustPreset>) => {
    const result = await actual.resolveAndRetainRunTrustPreset(...args);
    await setup.afterTrustPreset(args[1].agentId);
    return result;
  } };
});
const { heartbeatService } = await import("../services/heartbeat.js");
const { companySkillService } = await import("../services/company-skills.js");

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("run setup under a held agent row", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>, observer: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "heartbeat-run-setup-lock-retry-test-secret");
    database = await startEmbeddedPostgresTestDatabase("heartbeat-run-setup-lock-retry-");
    db = createDb(database.connectionString, { lockTimeoutMs: 1_000 });
    observer = createDb(database.connectionString);
    heartbeat = heartbeatService(db);
  }, 120_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await db?.$client.end(); await observer?.$client.end(); await database?.cleanup();
    vi.unstubAllEnvs();
  });

  /** Hold the agent row like a budget fence, from the end of the trust-preset
   * step until setup's agent update has lost `lostWaits` lock waits. */
  async function runWhileHeld(lostWaits: number) {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lock lab", issuePrefix: `L${companyId.slice(0, 5)}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    // First use of a company writes its bundled skills. Do it on the ordinary
    // pool, so only the agent row can cost setup a lock wait.
    await companySkillService(observer).list(companyId);
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] }, runtimeConfig: {}, permissions: {} });
    const waits = new Set<string>();
    let holder: Promise<unknown> = Promise.resolve();
    setup.afterTrustPreset = async id => {
      if (id !== agentId) return;
      setup.afterTrustPreset = async () => {};
      await new Promise<void>(locked => {
        holder = observer.$client.begin(async tx => {
          await tx`select id from agents where id = ${agentId} for no key update`;
          locked();
          for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
            const waiting = await observer.$client<{ wait: string }[]>`select pid || ':' || query_start as wait from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock' and query like 'update "agents" set "status"%'`;
            for (const { wait } of waiting) waits.add(wait);
            // The row is still held, so a wait that ended has timed out.
            if (waits.size >= lostWaits && !waiting.length) return;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        });
      });
    };
    const queued = await heartbeat.invoke(agentId, "on_demand", {}, "manual");
    await vi.waitFor(async () => {
      const row = await heartbeat.getRun(queued!.id);
      expect(["queued", "running"]).not.toContain(row?.status);
    }, { timeout: 60_000, interval: 50 });
    await holder;
    await heartbeat.drainActiveRunExecutions();
    const [run] = await observer.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    const events = await observer.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, run.id));
    return { run, waits: waits.size, started: events.filter(event => event.message === "run started").length };
  }

  it.each([1, 2])("continues after %i lost lock wait(s) once the row is released", async lostWaits => {
    const { run, waits, started } = await runWhileHeld(lostWaits);
    expect(run).toMatchObject({ status: "succeeded", errorCode: null });
    expect(waits).toBeGreaterThanOrEqual(lostWaits);
    expect(started).toBe(1);
  }, 100_000);

  it("fails with the lock timeout as its cause once both retries are lost, before any provider starts", async () => {
    const { run, waits, started } = await runWhileHeld(3);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("55P03");
    expect(waits).toBe(3);
    expect(started).toBe(0);
    expect(run.processPid).toBeNull();
  }, 100_000);
});
