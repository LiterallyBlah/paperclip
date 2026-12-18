// Fork feature (BLA-11625): read-only sweep for runs that would still block a
// lifecycle stop. Runs every agent of every company through
// `agentExecutionStopBlocker` in collect mode, inside a READ ONLY transaction,
// with the gate's coordinator release skipped. Run it on the server host as the
// server user: the gate checks recorded pids and the run marker on this host.
import { asc, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import { agentExecutionStopBlocker, type AgentExecutionStopFinding, type AgentExecutionStopPurpose } from "./agent-execution-stop.js";

export type StopBlockerSweepRow = {
  companyId: string;
  agentId: string;
  agentName: string;
  runId: string | null;
  blocker: string;
};

export type StopBlockerSweepResult = {
  purpose: AgentExecutionStopPurpose;
  currentControllerBootIds: string[];
  agentsScanned: number;
  rows: StopBlockerSweepRow[];
};

/** Boot ids of live server connections (`application_name = paperclip:<boot>`). */
export async function readLiveControllerBootIds(db: Db): Promise<string[]> {
  const rows = await db.execute<{ boot: string }>(sql`select distinct substr(application_name, 11) as boot
    from pg_stat_activity where application_name like 'paperclip:%' and pid <> pg_backend_pid()`);
  return [...rows].map(row => row.boot).filter(Boolean).sort();
}

export async function sweepAgentStopBlockers(db: Db, options: {
  purpose?: AgentExecutionStopPurpose;
  currentControllerBootIds?: string[];
} = {}): Promise<StopBlockerSweepResult> {
  const purpose = options.purpose ?? "pause";
  return db.transaction(async tx => {
    await tx.execute(sql`set transaction read only`);
    const scoped = tx as unknown as Db;
    const currentControllerBootIds = options.currentControllerBootIds?.length
      ? options.currentControllerBootIds : await readLiveControllerBootIds(scoped);
    // Without the live boot every run would look orphaned: refuse instead.
    if (!currentControllerBootIds.length) throw new Error("no_live_controller_boot: pass --current-boot-id");
    const list = await tx.select({ id: agents.id, companyId: agents.companyId, name: agents.name })
      .from(agents).orderBy(asc(agents.companyId), asc(agents.name), asc(agents.id));
    const rows: StopBlockerSweepRow[] = [];
    for (const agent of list) {
      const collect: AgentExecutionStopFinding[] = [];
      await agentExecutionStopBlocker(scoped, [agent.id], { purpose, readOnly: true, collect, currentControllerBootIds });
      for (const finding of collect) rows.push({ companyId: agent.companyId, agentId: agent.id, agentName: agent.name, ...finding });
    }
    return { purpose, currentControllerBootIds, agentsScanned: list.length, rows };
  });
}
