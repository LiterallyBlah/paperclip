import { parseObject } from "../adapters/utils.js";
import { parseIssueExecutionState } from "./issue-execution-policy.js";

/**
 * Override settings that describe the task rather than its assignee: where the
 * work happens and which AI account pays for it. Everyone who runs on the task
 * shares them, including review and approval participants.
 */
const TASK_SCOPED_ADAPTER_CONFIG_KEYS = ["aiConnection", "workspaceStrategy", "workspaceRuntime"];

/**
 * The task's `assigneeAdapterOverrides` as they apply to one agent's run.
 *
 * A pending review or approval stage makes its participant the task's assignee
 * until they decide. The overrides were chosen for the agent the work returns
 * to, so a participant runs with their own model, effort and other adapter
 * settings and keeps only the task-scoped ones.
 */
export function assigneeAdapterOverridesForAgent(
  agentId: string,
  issue: { assigneeAgentId: string | null; assigneeAdapterOverrides: unknown; executionState: unknown } | null | undefined,
): unknown {
  if (!issue || issue.assigneeAgentId !== agentId) return null;
  const state = parseIssueExecutionState(issue.executionState);
  const isStageParticipant = state?.status === "pending"
    && state.currentParticipant?.type === "agent"
    && state.currentParticipant.agentId === agentId
    && state.returnAssignee?.agentId !== agentId;
  if (!isStageParticipant) return issue.assigneeAdapterOverrides;
  const overrides = parseObject(issue.assigneeAdapterOverrides);
  const adapterConfig = Object.fromEntries(
    Object.entries(parseObject(overrides.adapterConfig)).filter(([key]) => TASK_SCOPED_ADAPTER_CONFIG_KEYS.includes(key)),
  );
  return { ...overrides, adapterConfig };
}
