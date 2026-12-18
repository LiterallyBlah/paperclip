// Fork feature (BLA-11625): a settled legacy run with no live execution does
// not hold a lifecycle stop.
//
// The stop gate scans every run in an agent's history. A cancelled legacy run
// with no recorded pid used to need its own executor's receipt; historical
// rows (for example conversation-adapter runs cancelled at startup on a boot
// that is long gone) never get one, so one old row wedged every later pause in
// `pausing` (BLA-11608). This predicate accepts such a run on real evidence
// only, and writes nothing:
// - it is terminal and its execution stage is `settled`;
// - its recorded adapter runs on this host, and no process on this host
//   carries the run's `PAPERCLIP_RUN_ID` marker; or its adapter is
//   `hermes_gateway` (remote, so a local scan proves nothing) and the gateway's
//   own terminal response is recorded: `exitCode` set, a terminal gateway
//   `resultJson.status` and the gateway `resultJson.run_id` (BLA-11699);
// - its controller boot is recorded and is not a current boot, and its
//   controller lease is not held;
// - every lease of the run is local and released (non-local leases keep their
//   remote-receipt rule, BLA-10627; the gate handles them before this check);
// The local marker scan uses the shared descendant matcher; if the host cannot
// be scanned the run keeps blocking.
// The caller only asks for runs with no recorded pid or process group, or
// whose recorded ones are absent. A run owned by the current boot keeps the
// strict receipt rule.
import fs from "node:fs";
import { findRunMarkedProcesses } from "@paperclipai/adapter-utils/run-descendants";
import { hasHermesGatewayTerminalStopProof } from "@paperclipai/hermes-paperclip-adapter/gateway/server";
import type { Db, environmentLeases, heartbeatRuns } from "@paperclipai/db";
import { historicalAdapterType, isConversationAdapter } from "./conversation-continuation.js";
import { legacyControllerBootId } from "./legacy-controller-lease.js";
import { leaseBlocksAsUnreleased } from "./ssh-remote-stop-proof.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Lease = typeof environmentLeases.$inferSelect;

const TERMINAL = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];

export type LocalRunMarkerCheck = (runId: string) => "gone" | "alive" | "unavailable";

/** Same-user process scan for the run marker; fails closed off Linux or without procfs. */
export const defaultLocalRunMarkerCheck: LocalRunMarkerCheck = (runId) => {
  if (process.platform !== "linux") return "unavailable";
  try { fs.accessSync("/proc/self/environ", fs.constants.R_OK); } catch { return "unavailable"; }
  return findRunMarkedProcesses(runId).length ? "alive" : "gone";
};

export type SettledLegacyStopOptions = {
  /** Controller boots that are live now. Defaults to this server's boot. */
  currentControllerBootIds?: readonly string[];
  localRunMarkerCheck?: LocalRunMarkerCheck;
  now?: Date;
};

export async function isSettledLegacyRunWithoutLiveExecution(
  db: Db,
  run: Run,
  runLeases: readonly Lease[],
  options: SettledLegacyStopOptions = {},
): Promise<boolean> {
  if (run.runtimeMode !== "legacy" || run.executionStage !== "settled" || !TERMINAL.includes(run.status)) return false;
  const currentBoots = options.currentControllerBootIds ?? [legacyControllerBootId];
  if (!run.controllerBootId || currentBoots.includes(run.controllerBootId)) return false;
  if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > (options.now ?? new Date())) return false;
  if (runLeases.some(lease => lease.heartbeatRunId !== run.id || (lease.provider && lease.provider !== "local")
      || leaseBlocksAsUnreleased(lease))) return false;
  // Only reached for conversation adapters (others clear through the plain settled rule).
  const adapterType = await historicalAdapterType(db, run);
  if (adapterType === "hermes_gateway") return hasRecordedGatewayTerminalResponse(run);
  if (!adapterType || !isConversationAdapter(adapterType)) return false;
  return (options.localRunMarkerCheck ?? defaultLocalRunMarkerCheck)(run.id) === "gone";
}

/** The gateway answered this run with its own terminal result (BLA-11699). Status only:
 * a configuration-failure marker without a gateway run is not a terminal response. */
function hasRecordedGatewayTerminalResponse(run: Run): boolean {
  const result = run.resultJson;
  return run.exitCode !== null && run.exitCode !== undefined
    && typeof result?.run_id === "string" && result.run_id.trim().length > 0
    && typeof result.status === "string" && hasHermesGatewayTerminalStopProof({ status: result.status });
}
