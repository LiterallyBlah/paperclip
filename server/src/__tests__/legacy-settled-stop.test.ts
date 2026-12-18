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
import { isSettledLegacyRunWithoutLiveExecution } from "../services/legacy-settled-stop.js";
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

  // BLA-11699. Copies live Oracle run 179ba452 (17 Nov): a hermes_gateway legacy run cancelled
  // by controller lease loss after the gateway returned its own terminal response.
  describe("settled hermes_gateway run with a recorded gateway terminal response", () => {
    const gatewayBoot = "88d6bbbe-65da-4d99-8eb3-bb9c43c6c031";
    async function settledGatewayRun(companyId: string, agentId: string, extra: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
      const recordedAt = ago(30).toISOString();
      return settledLegacyRun(companyId, agentId, {
        controllerBootId: gatewayBoot, exitCode: 0, errorCode: "cancelled", sessionIdAfter: "session-1",
        runnerProfileJson: { adapterDispatch: { adapterType: "hermes_gateway" } },
        resultJson: {
          run_id: "run_4310a66e5b9e496eab3b7075d50b5af6", status: "completed", last_event: "run.completed",
          output: "done", usage: { inputTokens: 10, outputTokens: 2 }, stopReason: "cancelled",
          cancellation: { reason: "Legacy controller lease lost (renewal_deadline)", source: "controller_lease",
            expected: false, initiator: { type: "system" }, recordedAt },
        },
        ...extra });
    }
    const pause = (agentId: string) => agentExecutionStopBlocker(db, [agentId], { purpose: "pause" });
    // A marker on this host says nothing about a remote run, so even "alive" must not matter.
    const pauseIgnoringHost = (agentId: string) =>
      agentExecutionStopBlocker(db, [agentId], { purpose: "pause", localRunMarkerCheck: () => "unavailable" });

    it("no longer blocks a pause or stop, without consulting the local host", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId);
      expect(await pauseIgnoringHost(agentId)).toBeNull();
      expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
    });

    it.each(["completed", "cancelled", "failed"])("clears with gateway status %s", async (status) => {
      const { companyId, agentId } = await seed("Oracle");
      const runId = await settledGatewayRun(companyId, agentId);
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      await db.update(heartbeatRuns).set({ exitCode: status === "completed" ? 0 : 1,
        resultJson: { ...run!.resultJson, status } }).where(eq(heartbeatRuns.id, runId));
      expect(await pause(agentId)).toBeNull();
    });

    it("lifecycle: pausing reaches paused with that run in the agent's history", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await db.update(agents).set({ lifecycleState: "ready" }).where(eq(agents.id, agentId));
      await settledGatewayRun(companyId, agentId);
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

    it("still blocks with exitCode null", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { exitCode: null });
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
    });

    // The new rule never passes these. Note: the gate's older plain-settled rule (BLA-10627 era)
    // already clears a settled gateway run with no terminal proof on base a5e983b2, because
    // `runUsedConversationAdapter` treats it as not a conversation run; out of scope here.
    it("the new rule rejects a run without a terminal gateway status", async () => {
      const { companyId, agentId } = await seed("Oracle");
      for (const status of [undefined, "running", "queued", ""]) {
        await db.delete(heartbeatRuns);
        const runId = await settledGatewayRun(companyId, agentId);
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        const { status: _status, ...rest } = run!.resultJson as Record<string, unknown>;
        const [updated] = await db.update(heartbeatRuns).set({ resultJson: status === undefined ? rest : { ...rest, status } })
          .where(eq(heartbeatRuns.id, runId)).returning();
        expect(await isSettledLegacyRunWithoutLiveExecution(db, updated!, [], { localRunMarkerCheck: () => "gone" })).toBe(false);
      }
    });

    it("still blocks on a configuration-failure marker without a gateway status", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { resultJson: { run_id: "run_1",
        connectionFailure: { provider: "hermes_gateway", operation: "configuration" } } });
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
    });

    it("still blocks without the gateway run id", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { resultJson: { status: "completed", run_id: "  " } });
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
    });

    it("still blocks on the current boot or with no recorded boot", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { controllerBootId: legacyControllerBootId });
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
      await db.update(heartbeatRuns).set({ controllerBootId: gatewayBoot }).where(eq(heartbeatRuns.agentId, agentId));
      expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause", currentControllerBootIds: [gatewayBoot] }))
        .toBe("legacy_stop_unproven");
      await db.update(heartbeatRuns).set({ controllerBootId: null }).where(eq(heartbeatRuns.agentId, agentId));
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
    });

    it("still blocks with a held controller lease", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { controllerLeaseExpiresAt: new Date(Date.now() + 60_000) });
      expect(await pause(agentId)).toBe("run_controller_lease_held");
    });

    it("still blocks when not settled", async () => {
      const { companyId, agentId } = await seed("Oracle");
      await settledGatewayRun(companyId, agentId, { executionStage: "executing" });
      expect(await pause(agentId)).toBe("legacy_stop_unproven");
    });

    async function gatewayLease(companyId: string, agentId: string, runId: string, lease: Partial<typeof environmentLeases.$inferInsert>) {
      const environmentId = randomUUID();
      await db.insert(environments).values({ id: environmentId, name: `env ${environmentId}`,
        driver: lease.provider === "local" ? "local" : "sandbox", status: "active", config: {} });
      await db.insert(environmentLeases).values({ id: randomUUID(), companyId, environmentId, heartbeatRunId: runId,
        status: "released", leasePolicy: "ephemeral", provider: "local", acquiredAt: ago(31), releasedAt: ago(30),
        cleanupStatus: "success", metadata: { agentId }, lastUsedAt: ago(30), updatedAt: ago(30), createdAt: ago(31),
        ...lease });
    }

    it("a released local lease does not stop it clearing", async () => {
      const { companyId, agentId } = await seed("Oracle");
      const runId = await settledGatewayRun(companyId, agentId);
      await gatewayLease(companyId, agentId, runId, {});
      expect(await pause(agentId)).toBeNull();
    });

    it("still blocks with an unreleased local lease", async () => {
      const { companyId, agentId } = await seed("Oracle");
      const runId = await settledGatewayRun(companyId, agentId);
      await gatewayLease(companyId, agentId, runId, { status: "active", releasedAt: null, cleanupStatus: null });
      expect(await pause(agentId)).not.toBeNull();
    });

    it("still blocks with a non-local lease and no remote receipt", async () => {
      const { companyId, agentId } = await seed("Oracle");
      const runId = await settledGatewayRun(companyId, agentId);
      await gatewayLease(companyId, agentId, runId, { status: "expired", provider: "e2b", providerLeaseId: "sbx-1",
        metadata: { driver: "sandbox", agentId } });
      expect(await pause(agentId)).toBe("remote_stop_unconfirmed");
    });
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
