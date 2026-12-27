import { and, eq } from "drizzle-orm";
import { aiConnectionPools, toolConnections, type Db } from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema, type AiRuntimeConnectionBinding } from "@paperclipai/shared";
import { assigneeAdapterOverridesForAgent } from "./assignee-adapter-overrides.js";
import { aiConnectionService } from "./ai-connections.js";
import { readAiConnectionConfigurationFailure } from "../lib/ai-connection-configuration-failure.js";

/**
 * A task may pin the AI connection its assignee runs on with
 * `assigneeAdapterOverrides.adapterConfig.aiConnection`. The pin uses the same
 * binding shape as the agent's `runtimeConfig.aiConnection` and replaces it for
 * runs of the task's assignee only. It is never handed to the adapter.
 */
export const TASK_AI_CONNECTION_PIN_KEY = "aiConnection";

export type RunAiConnectionSource = "task_pin" | "agent";

export type RunAiConnectionPinIgnored = {
  reason: string;
  message: string;
  pin: unknown;
};

export type RunAiConnectionResolution = {
  /** The value the run treats as `runtimeConfig.aiConnection`. */
  binding: unknown;
  source: RunAiConnectionSource;
  /** Set when the task carries a pin for this agent that the run could not use. */
  pinIgnored?: RunAiConnectionPinIgnored;
};

type PinTask = { assigneeAgentId: string | null; assigneeAdapterOverrides: unknown } | null | undefined;

type RunAgent = {
  id: string;
  companyId: string;
  adapterType: string;
  adapterConfig: unknown;
  runtimeConfig: unknown;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The raw pin, or `undefined` when the overrides carry none (`null` clears). */
export function readTaskAiConnectionPin(overrides: unknown): unknown {
  const adapterConfig = record(record(overrides).adapterConfig);
  const value = Object.prototype.hasOwnProperty.call(adapterConfig, TASK_AI_CONNECTION_PIN_KEY)
    ? adapterConfig[TASK_AI_CONNECTION_PIN_KEY] : undefined;
  return value === null ? undefined : value;
}

/**
 * Which binding applies, from the task and agent alone. A pin applies only when
 * the run's agent is the task's assignee, the same rule as every other
 * assignee override.
 */
export function selectRunAiConnectionBinding(input: {
  agentId: string;
  agentRuntimeConfig: unknown;
  issue: PinTask;
}): RunAiConnectionResolution & { pin?: AiRuntimeConnectionBinding } {
  const fromAgent: RunAiConnectionResolution = { binding: record(input.agentRuntimeConfig).aiConnection, source: "agent" };
  if (!input.issue || input.issue.assigneeAgentId !== input.agentId) return fromAgent;
  const raw = readTaskAiConnectionPin(input.issue.assigneeAdapterOverrides);
  if (raw === undefined) return fromAgent;
  const parsed = aiRuntimeConnectionBindingSchema.safeParse(raw);
  if (!parsed.success) {
    return { ...fromAgent, pinIgnored: { reason: "ai_connection_invalid", message: "The task's AI connection pin is not a valid binding", pin: raw } };
  }
  return { binding: parsed.data, source: "task_pin", pin: parsed.data };
}

/**
 * Whether a pinned binding can run this agent: the connection exists in the
 * agent's company, is active, and fits the harness and model. Returns the
 * reason it cannot, or null.
 */
export async function checkTaskAiConnectionPin(db: Db, input: {
  agent: RunAgent;
  adapterConfig: Record<string, unknown>;
  responsibleUserId: string | null;
  binding: AiRuntimeConnectionBinding;
}): Promise<Omit<RunAiConnectionPinIgnored, "pin"> | null> {
  const { agent, binding } = input;
  if (binding.mode === "router") {
    const [row] = await db.select({ config: aiConnectionPools.config, status: toolConnections.status, enabled: toolConnections.enabled })
      .from(aiConnectionPools)
      .innerJoin(toolConnections, and(eq(toolConnections.id, aiConnectionPools.id), eq(toolConnections.companyId, aiConnectionPools.companyId)))
      .where(and(eq(aiConnectionPools.id, binding.connectionId), eq(aiConnectionPools.companyId, agent.companyId)));
    if (!row) return { reason: "ai_connection_missing", message: "The pinned connection pool does not exist in this company" };
    if (row.status !== "active" || !row.enabled || record(row.config).enabled === false) {
      return { reason: "ai_connection_unavailable", message: "The pinned connection pool is archived or disabled" };
    }
    return null;
  }
  try {
    await aiConnectionService(db).select({
      companyId: agent.companyId, agentId: agent.id, userId: input.responsibleUserId, adapterType: agent.adapterType,
      model: input.adapterConfig.model, runnerProvider: input.adapterConfig.provider, acpxAgent: input.adapterConfig.acpxAgent,
      binding,
    });
    return null;
  } catch (error) {
    return {
      reason: readAiConnectionConfigurationFailure(error) ?? "ai_connection_unavailable",
      message: error instanceof Error ? error.message : "The pinned AI connection is unavailable",
    };
  }
}

/**
 * The run's effective AI binding: the task pin when it applies and fits the
 * agent, otherwise the agent's own binding. A pin that does not fit is never
 * swapped for another account silently; the result says why it was ignored.
 */
export async function resolveRunAiConnection(db: Db, input: {
  agent: RunAgent;
  issue: (NonNullable<PinTask> & { executionState: unknown }) | null | undefined;
  responsibleUserId: string | null;
}): Promise<RunAiConnectionResolution> {
  const selected = selectRunAiConnectionBinding({ agentId: input.agent.id, agentRuntimeConfig: input.agent.runtimeConfig, issue: input.issue });
  if (selected.source !== "task_pin" || !selected.pin) return selected;
  const adapterConfig = { ...record(input.agent.adapterConfig), ...record(record(assigneeAdapterOverridesForAgent(input.agent.id, input.issue)).adapterConfig) };
  const problem = await checkTaskAiConnectionPin(db, {
    agent: input.agent, adapterConfig, responsibleUserId: input.responsibleUserId, binding: selected.pin,
  });
  if (problem) {
    return { binding: record(input.agent.runtimeConfig).aiConnection, source: "agent", pinIgnored: { ...problem, pin: selected.pin } };
  }
  return { binding: selected.binding, source: "task_pin" };
}

/** The agent as this run sees it: `runtimeConfig.aiConnection` is the effective binding. */
export function withRunAiConnection<T extends { runtimeConfig: unknown }>(agent: T, resolution: RunAiConnectionResolution): T {
  if (resolution.source !== "task_pin") return agent;
  return { ...agent, runtimeConfig: { ...record(agent.runtimeConfig), aiConnection: resolution.binding } } as T;
}
