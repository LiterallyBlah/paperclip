import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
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
import { hasRemoteTerminationReceipt } from "../services/remote-execution-termination.js";
import {
  settleSshRemoteStopProof,
  sshRunMarkerScript,
  SSH_REMOTE_STOP_PROBE_KEY,
  type SshRemoteProcessCheck,
} from "../services/ssh-remote-stop-proof.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// BLA-10627. Synthetic fixtures: no SSH connection is made; the remote check
// is injected. Shapes match the 14 Dec live cases (Kali SSH environment).
describeEmbeddedPostgres("SSH remote-stop proof: pause completes, resume proves", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ssh-remote-stop-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const sshLeaseId = "ssh://kali@kali.invalid:22/home/kali/work";

  async function seed(driver: "ssh" | "sandbox" = "ssh") {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "PT", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(environments).values({ id: environmentId, name: `env ${environmentId}`, driver, status: "active",
      config: driver === "ssh"
        ? { host: "kali.invalid", port: 22, username: "kali", remoteWorkspacePath: "/home/kali/work" }
        : { provider: "e2b" } });
    return { companyId, agentId, environmentId };
  }

  /** A cancelled legacy run whose local ssh client is gone (no pid recorded). */
  async function cancelledLegacyRun(companyId: string, agentId: string, extra: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "on_demand",
      status: "cancelled", runtimeMode: "legacy", nextEventSeq: 1, startedAt: ago(60), finishedAt: ago(40), ...extra });
    return id;
  }

  async function lease(input: { companyId: string; agentId: string; environmentId: string; runId: string;
    status: "pending_cleanup" | "expired"; provider?: string; providerLeaseId?: string }) {
    const id = randomUUID();
    const pending = input.status === "pending_cleanup";
    await db.insert(environmentLeases).values({ id, companyId: input.companyId, environmentId: input.environmentId,
      heartbeatRunId: input.runId, status: input.status, leasePolicy: "ephemeral", provider: input.provider ?? "ssh",
      providerLeaseId: input.providerLeaseId ?? sshLeaseId, acquiredAt: ago(55), releasedAt: ago(39),
      cleanupStatus: pending ? "failed" : "success",
      failureReason: pending ? "orphaned_active_lease_recovered" : null,
      metadata: { driver: input.provider && input.provider !== "ssh" ? "sandbox" : "ssh", agentId: input.agentId },
      lastUsedAt: ago(39), updatedAt: ago(39), createdAt: ago(55) });
    return id;
  }

  const readLease = async (id: string) => (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0]!;
  const checkReturning = (...outcomes: Array<"gone" | "alive" | "unavailable">) => {
    const calls: string[] = [];
    const check: SshRemoteProcessCheck = async ({ runId }) => { calls.push(runId); return outcomes.shift() ?? "gone"; };
    return { check, calls };
  };

  it("cancelled legacy run, SSH lease pending_cleanup, no receipt: pause completes", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId, status: "pending_cleanup" });

    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBeNull();
    // Terminate and other stops keep the strict gate.
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("environment_lease_unreleased");
  });

  it("cancelled legacy run, SSH lease expired, no receipt: pause completes", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId, status: "expired" });

    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBeNull();
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("remote_stop_unconfirmed");
  });

  it("an active SSH lease of a finished run still blocks pause until its release runs", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await cancelledLegacyRun(companyId, agentId);
    const id = await lease({ companyId, agentId, environmentId, runId, status: "pending_cleanup" });
    await db.update(environmentLeases).set({ status: "active", releasedAt: null, cleanupStatus: null })
      .where(eq(environmentLeases.id, id));
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("environment_lease_unreleased");
    const none = checkReturning();
    expect(await settleSshRemoteStopProof(db, [agentId], none.check)).toBeNull();
    expect(none.calls).toEqual([]);
  });

  it("pause still waits while the local ssh client is alive", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await cancelledLegacyRun(companyId, agentId, { processPid: process.pid });
    await lease({ companyId, agentId, environmentId, runId, status: "pending_cleanup" });

    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("run_process_alive");
  });

  it("resume refuses while remote execution is unproven, then settles with a bound receipt", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const pendingRun = await cancelledLegacyRun(companyId, agentId);
    const pendingLease = await lease({ companyId, agentId, environmentId, runId: pendingRun, status: "pending_cleanup" });
    const expiredRun = await cancelledLegacyRun(companyId, agentId);
    const expiredLease = await lease({ companyId, agentId, environmentId, runId: expiredRun, status: "expired" });

    // Remote marker still present, then host unreachable: resume stays pending, named, recorded.
    const alive = checkReturning("alive", "alive");
    expect(await settleSshRemoteStopProof(db, [agentId], alive.check)).toBe("ssh_remote_stop_unproven:remote_process_alive");
    expect(alive.calls.sort()).toEqual([pendingRun, expiredRun].sort());
    const unreachable = checkReturning("unavailable", "unavailable");
    expect(await settleSshRemoteStopProof(db, [agentId], unreachable.check)).toBe("ssh_remote_stop_unproven:remote_check_unavailable");
    const held = await readLease(pendingLease);
    expect(held.status).toBe("pending_cleanup");
    expect(held.metadata?.remoteExecutionTermination).toBeUndefined();
    expect((held.metadata?.[SSH_REMOTE_STOP_PROBE_KEY] as Record<string, unknown>).outcome).toBe("unavailable");
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("environment_lease_unreleased");

    // The marker scan finds nothing: both leases get bound receipts and settle.
    const gone = checkReturning("gone", "gone");
    expect(await settleSshRemoteStopProof(db, [agentId], gone.check)).toBeNull();
    for (const id of [pendingLease, expiredLease]) {
      const row = await readLease(id);
      expect(row.status).toBe("expired");
      expect(row.cleanupStatus).toBe("success");
      expect(hasRemoteTerminationReceipt(row)).toBe(true);
      expect((row.metadata?.remoteExecutionTermination as Record<string, unknown>).schema).toBe("paperclip.remote-termination.v1");
    }
    expect((await readLease(pendingLease)).failureReason).toBe("orphaned_active_lease_recovered");
    // The strict gate now passes too, and a later resume has nothing to probe.
    expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
    const again = checkReturning();
    expect(await settleSshRemoteStopProof(db, [agentId], again.check)).toBeNull();
    expect(again.calls).toEqual([]);
  });

  it("lifecycle: pausing reaches paused, resuming waits for the remote proof, then becomes ready", async () => {
    const { companyId, agentId, environmentId } = await seed();
    await db.update(agents).set({ lifecycleState: "ready" }).where(eq(agents.id, agentId));
    const pendingRun = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId: pendingRun, status: "pending_cleanup" });
    const expiredRun = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId: expiredRun, status: "expired" });
    const outcomes: Array<"gone" | "alive" | "unavailable"> = ["unavailable", "unavailable"];
    const sshRemoteProcessCheck: SshRemoteProcessCheck = async () => outcomes.shift() ?? "gone";
    const work = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runPlugin: async () => "complete",
      runHost: createLifecycleDriver(db, {} as never, { sshRemoteProcessCheck }).runHost,
    });
    const read = async () => (await db.select().from(agents).where(eq(agents.id, agentId)))[0]!;
    try {
      await createAgentLifecycle(db).pauseAgent(agentId);
      await work.process(agentId);
      expect(await read()).toMatchObject({ lifecycleState: "paused", status: "paused" });

      await createAgentLifecycle(db).resumeAgent(agentId);
      await work.process(agentId);
      const waiting = await read();
      expect(waiting.lifecycleState).toBe("resuming");
      expect(waiting.lifecycleOperation).toMatchObject({ pendingReason: "ssh_remote_stop_unproven:remote_check_unavailable" });

      // The next lifecycle pass (after its backoff) gets the proof and finishes.
      await db.update(agents).set({ lifecycleOperation: { ...waiting.lifecycleOperation!, retryAt: undefined } })
        .where(eq(agents.id, agentId));
      await work.process(agentId);
      expect((await read()).lifecycleState).toBe("ready");
      expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
    } finally { await work.stop(); }
  });

  it("non-SSH sandbox providers keep their receipt requirement on pause (regression)", async () => {
    const { companyId, agentId, environmentId } = await seed("sandbox");
    const expiredRun = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId: expiredRun, status: "expired",
      provider: "e2b", providerLeaseId: "sbx-1" });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("remote_stop_unconfirmed");

    const pendingRun = await cancelledLegacyRun(companyId, agentId);
    await lease({ companyId, agentId, environmentId, runId: pendingRun, status: "pending_cleanup",
      provider: "e2b", providerLeaseId: "sbx-2" });
    expect(await agentExecutionStopBlocker(db, [agentId], { purpose: "pause" })).toBe("environment_lease_unreleased");
    // Resume's SSH proof ignores them.
    const none = checkReturning();
    expect(await settleSshRemoteStopProof(db, [agentId], none.check)).toBeNull();
    expect(none.calls).toEqual([]);
  });
});

describe("SSH run-marker scan script", () => {
  const execFileAsync = promisify(execFile);
  const runScript = async (runId: string) => (await execFileAsync("sh", ["-c", sshRunMarkerScript(runId)], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  })).stdout.trim();

  it("refuses anything but a run UUID", () => {
    expect(() => sshRunMarkerScript("x'; rm -rf / #")).toThrow("invalid run id");
  });

  it.runIf(process.platform === "linux")("reports ALIVE while a process carries the marker and GONE after it exits", async () => {
    const runId = randomUUID();
    const child = spawn("sleep", ["30"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PAPERCLIP_RUN_ID: runId }, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(await runScript(runId)).toBe("ALIVE");
      expect(await runScript(randomUUID())).toBe("GONE");
    } finally {
      child.kill("SIGKILL");
      await new Promise(resolve => child.once("exit", resolve));
    }
    expect(await runScript(runId)).toBe("GONE");
  });
});
