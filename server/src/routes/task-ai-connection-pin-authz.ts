import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { aiConnectionPools, toolConnections, type Db } from "@paperclipai/db";
import { aiRuntimeConnectionBindingSchema } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { accessService } from "../services/index.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { connectionManagementService } from "../services/connection-management.js";
import { readTaskAiConnectionPin } from "../services/task-ai-connection-pin.js";

/**
 * A task AI connection pin (`assigneeAdapterOverrides.adapterConfig.aiConnection`)
 * replaces the assignee's own AI connection for its runs, so setting, changing
 * or clearing it needs the same authority as setting the agent's
 * `runtimeConfig.aiConnection`: `agent_config:update` on the assignee and, for
 * an agent actor, `connections:profiles` for that agent and connection.
 */
export function taskAiConnectionPinAuthz(db: Db) {
  const access = accessService(db);

  async function connectionExists(companyId: string, binding: ReturnType<typeof aiRuntimeConnectionBindingSchema.parse>) {
    if (binding.mode === "responsible_user") return true;
    if (binding.mode === "router") {
      const [pool] = await db.select({ id: aiConnectionPools.id }).from(aiConnectionPools)
        .where(and(eq(aiConnectionPools.id, binding.connectionId), eq(aiConnectionPools.companyId, companyId)));
      return Boolean(pool);
    }
    const [connection] = await db.select({ id: toolConnections.id }).from(toolConnections)
      .where(and(eq(toolConnections.id, binding.connectionId), eq(toolConnections.companyId, companyId), eq(toolConnections.connectionPurpose, "ai")));
    return Boolean(connection);
  }

  /**
   * Checks one task write. `nextOverrides` is the request's value: `undefined`
   * leaves the overrides unchanged, `null` clears them.
   */
  async function assertPinWrite(req: Request, input: {
    companyId: string;
    existingOverrides: unknown;
    nextOverrides: unknown;
    /** The task's assignee after this write. */
    assigneeAgentId: string | null | undefined;
  }) {
    if (input.nextOverrides === undefined) return;
    const previous = readTaskAiConnectionPin(input.existingOverrides);
    const next = readTaskAiConnectionPin(input.nextOverrides);
    if (isDeepStrictEqual(previous, next)) return;

    const binding = next === undefined ? undefined : aiRuntimeConnectionBindingSchema.safeParse(next);
    if (binding && !binding.success) throw unprocessable("assigneeAdapterOverrides.adapterConfig.aiConnection must be a valid AI connection binding");

    if (!input.assigneeAgentId) {
      if (req.actor.type !== "board") throw forbidden("Only the board can pin an AI connection on a task without an agent assignee");
    } else {
      const decision = await access.decide({
        actor: req.actor,
        action: "agent_config:update",
        resource: { type: "agent", companyId: input.companyId, agentId: input.assigneeAgentId },
      });
      if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
      if (req.actor.type === "agent") {
        const pinned = binding?.success ? binding.data : aiRuntimeConnectionBindingSchema.safeParse(previous).data;
        await connectionManagementService(db).authorize(req.actor, "connections:profiles", {
          type: "connection_management", companyId: input.companyId, purpose: "ai", targetAgentId: input.assigneeAgentId,
          connectionId: pinned && "connectionId" in pinned ? pinned.connectionId : undefined,
          operation: "issue.ai-binding.update",
        });
      }
    }

    if (binding?.success && !(await connectionExists(input.companyId, binding.data))) {
      throw unprocessable("The pinned AI connection does not exist in this company");
    }
  }

  return { assertPinWrite };
}
