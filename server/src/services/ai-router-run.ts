/**
 * A run that an AI connection pool routed. Its provider quota belongs to one
 * pool member's account, not to the task: the next attempt routes again and
 * the router moves the task off a capped member. So a pooled task must not
 * wait for that one account's reset (BLA-6714).
 */
export function isAiRouterPooledRun(input: {
  contextSnapshot?: unknown;
  agentRuntimeConfig?: unknown;
}): boolean {
  const context = asRecord(input.contextSnapshot);
  const selection = asRecord(context.aiRouterSelection);
  if (typeof selection.poolId === "string" && selection.poolId.length > 0) return true;
  if (typeof context.aiRouterTaskKey === "string" && context.aiRouterTaskKey.length > 0) return true;
  return asRecord(asRecord(input.agentRuntimeConfig).aiConnection).mode === "router";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
