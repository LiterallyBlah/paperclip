import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  costEvents,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));
vi.mock("../middleware/logger.js", () => ({
  logger: {
    child: vi.fn(function child(this: unknown) { return this; }),
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
  },
  httpLogger: vi.fn(),
}));

import { agentExecutionStopBlocker } from "../services/agent-execution-stop.js";
import { createAgentLifecycle, configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { legacyControllerBootId } from "../services/legacy-controller-lease.js";
import { sweepAgentStopBlockers } from "../services/legacy-stop-blocker-sweep.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// BLA-11625 / BLA-11608. Fixtures copy the live Developer run 62736965 (23 Nov):
// a claude_local legacy run cancelled at startup by the control plane, settled,
// no pid, no executor receipt, on a controller boot that is long gone.
describeEmbeddedPostgres("settled legacy runs in an agent's history do not wedge a stop", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-legacy-settled-stop-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(nativeRunFinalizations);
    await db.delete(environmentLeases);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const goneBoot = "bf1f4686-781c-4652-9e2d-aed81ba853c3";

  async function seed(name = "Developer") {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name, role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, agentId };
  }

  /** Shape of run 62736965: settled, cancelled at startup, no pid, no receipt. */
  async function settledLegacyRun(companyId: string, agentId: string, extra: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const id = randomUUID();
    const recordedAt = ago(30).toISOString();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "automation",
      status: "cancelled", runtimeMode: "legacy", executionStage: "settled", nextEventSeq: 1,
      startedAt: ago(31), finishedAt: ago(30), controllerBootId: goneBoot, controllerLeaseExpiresAt: null,
      errorCode: "continuation_task_ownership_changed",
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: {
        stopReason: "cancelled",
        cancellation: { reason: "continuation_task_ownership_changed", source: "control_plane", expected: true,
          initiator: { type: "system" }, recordedAt },
        startupCancellation: { errorCode: "continuation_task_ownership_changed", requestedAt: recordedAt, beforeNativeSelection: false },
      },
      ...extra });
    return id;
  }

  it("old-boot settled conversation-adapter run: the gate returns null for pause and stop", async () => {
    const { companyId, agentId } = await seed();
    await settledLegacyRun(companyId, agentId);
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBeNull();
    expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
  });

  it("lifecycle: pausing reaches paused with that run in the agent's history", async () => {
    const { companyId, agentId } = await seed();
    await db.update(agents).set({ lifecycleState: "ready" }).where(eq(agents.id, agentId));
    await settledLegacyRun(companyId, agentId);
    const work = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never, {}).runHost,
    });
    try {
      await createAgentLifecycle(db).pauseAgent(agentId);
      await work.process(agentId);
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(agent).toMatchObject({ lifecycleState: "paused", status: "paused" });
    } finally { await work.stop(); }
  });

  it("a run whose controller boot is the current boot still blocks", async () => {
    const { companyId, agentId } = await seed();
    await settledLegacyRun(companyId, agentId, { controllerBootId: legacyControllerBootId });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("legacy_stop_unproven");
  });

  it("a run with no recorded controller boot still blocks", async () => {
    const { companyId, agentId } = await seed();
    await settledLegacyRun(companyId, agentId, { controllerBootId: null });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("legacy_stop_unproven");
  });

  it("an unreadable host keeps the run blocking", async () => {
    const { companyId, agentId } = await seed();
    await settledLegacyRun(companyId, agentId);
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause", localRunMarkerCheck: () => "unavailable" }))
      .toBe("legacy_stop_unproven");
  });

  it.runIf(process.platform === "linux")("a live process carrying the run marker blocks until it exits", async () => {
    const { companyId, agentId } = await seed();
    const runId = await settledLegacyRun(companyId, agentId);
    const child = spawn("sleep", ["30"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PAPERCLIP_RUN_ID: runId }, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("legacy_stop_unproven");
    } finally {
      child.kill("SIGKILL");
      await new Promise(resolve => child.once("exit", resolve));
    }
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBeNull();
  });

  it("regression: a non-settled legacy cancelled run is still legacy_stop_unproven", async () => {
    const { companyId, agentId } = await seed();
    await settledLegacyRun(companyId, agentId, { executionStage: "executing" });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("legacy_stop_unproven");
    await db.update(heartbeatRuns).set({ executionStage: null }).where(eq(heartbeatRuns.agentId, agentId));
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("legacy_stop_unproven");
  });

  it("regression: a non-local lease keeps its remote-receipt rule", async () => {
    const { companyId, agentId } = await seed();
    const runId = await settledLegacyRun(companyId, agentId);
    const environmentId = randomUUID();
    await db.insert(environments).values({ id: environmentId, name: `env ${environmentId}`, driver: "sandbox",
      status: "active", config: { provider: "e2b" } });
    await db.insert(environmentLeases).values({ id: randomUUID(), companyId, environmentId, heartbeatRunId: runId,
      status: "expired", leasePolicy: "ephemeral", provider: "e2b", providerLeaseId: "sbx-1",
      acquiredAt: ago(31), releasedAt: ago(30), cleanupStatus: "success",
      metadata: { driver: "sandbox", agentId }, lastUsedAt: ago(30), updatedAt: ago(30), createdAt: ago(31) });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("remote_stop_unconfirmed");
  });

  it("a released local lease does not stop the settled run from clearing", async () => {
    const { companyId, agentId } = await seed();
    const runId = await settledLegacyRun(companyId, agentId);
    const environmentId = randomUUID();
    await db.insert(environments).values({ id: environmentId, name: `env ${environmentId}`, driver: "local",
      status: "active", config: {} });
    await db.insert(environmentLeases).values({ id: randomUUID(), companyId, environmentId, heartbeatRunId: runId,
      status: "released", leasePolicy: "ephemeral", provider: "local",
      acquiredAt: ago(31), releasedAt: ago(30), cleanupStatus: "success",
      metadata: { agentId }, lastUsedAt: ago(30), updatedAt: ago(30), createdAt: ago(31) });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBeNull();
  });

  describe("sweep", () => {
    it("lists each run that still blocks, with agent and blocker, and writes nothing", async () => {
      const dev = await seed("Developer");
      const cmo = await seed("CMO");
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId: dev.companyId, title: "Coordinator", assigneeAgentId: dev.agentId });
      const cleared = await settledLegacyRun(dev.companyId, dev.agentId, { nativeIssueId: issueId });
      const blocking = await settledLegacyRun(cmo.companyId, cmo.agentId, { executionStage: "executing" });
      const live = "11111111-2222-4333-8444-555555555555";
      const ownedByLive = await settledLegacyRun(cmo.companyId, cmo.agentId, { controllerBootId: live });
      // An expired owner the gate would release on a real stop; the sweep must not.
      await db.insert(nativeRunFinalizations).values({ runId: cleared, companyId: dev.companyId, issueId,
        phase: "committed", leaseOwner: "owner-1", leaseExpiresAt: ago(5) });

      const result = await sweepAgentStopBlockers(db, { currentControllerBootIds: [live] });
      expect(result.agentsScanned).toBe(2);
      expect(result.rows).toHaveLength(2);
      expect(result.rows).toEqual(expect.arrayContaining([
        { companyId: cmo.companyId, agentId: cmo.agentId, agentName: "CMO", runId: blocking, blocker: "legacy_stop_unproven" },
        { companyId: cmo.companyId, agentId: cmo.agentId, agentName: "CMO", runId: ownedByLive, blocker: "legacy_stop_unproven" },
      ]));
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, cleared));
      expect(coordinator!.leaseOwner).toBe("owner-1");
      // Contrast: a real stop of that agent releases it.
      expect(await agentExecutionStopBlocker(db, [dev.agentId], { purpose: "pause" })).toBeNull();
      const [released] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, cleared));
      expect(released!.leaseOwner).toBeNull();
    });

    it("refuses without a live controller boot", async () => {
      await seed();
      await expect(sweepAgentStopBlockers(db)).rejects.toThrow("no_live_controller_boot");
    });
  });
});
