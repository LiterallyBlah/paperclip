import { measureRunPhase } from "./execution-preparation-timing.js";
import { agents, executionWorkspaces, heartbeatRuns, issues, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { and, eq, exists, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { conflict, forbidden, unprocessable } from "../errors.js";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { accessService } from "./access.js";
import { executionWorkspaceReadSqlCondition, type AuthorizationActor, type AuthorizationDecision } from "./authorization.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { assertSelectedWorkspaceTrust, runRetainsIssueIdentity, taskRepositoryRunColumns, taskRepositoryResponsibleUserMatches } from "./task-repository-acquisition.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { isDeepStrictEqual } from "node:util";
import { ProjectAccessDeniedError } from "./project-access-denial.js";
import { taskWorkspaceSelectionSchema, type TaskWorkspaceSelection } from "@paperclipai/shared";
import { taskWorkspaceSelectableCondition } from "./task-workspace-selection.js";
import { heartbeatRunIsControllerOnly } from "./heartbeat/external-provider.js";
import type { executionWorkspaceService } from "./execution-workspaces.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

type TaskWorkspaceBindingRow = {
  projectId: string | null; executionWorkspaceId: string | null; projectWorkspaceId: string | null;
  workspaceSelection: typeof issues.$inferSelect["workspaceSelection"];
  workspacePendingSelection: typeof issues.$inferSelect["workspacePendingSelection"];
  workspaceBindingRevision: number;
};

/** Read the project requirements of the next selected workspace, without
 * admitting execution or moving files. Batch only the tasks needing a denial
 * presentation; this adds at most three bounded reads, not queries per task. */
export async function taskWorkspaceProjectRequirements(db: Db, companyId: string, issueIds: string[]) {
  const result = new Map<string, { projectIds: string[]; available: boolean }>();
  if (!issueIds.length) return result;
  const tasks = await db.select({ id: issues.id, projectId: issues.projectId,
    executionWorkspaceId: issues.executionWorkspaceId, projectWorkspaceId: issues.projectWorkspaceId,
    workspaceSelection: issues.workspaceSelection, workspacePendingSelection: issues.workspacePendingSelection,
    workspaceBindingRevision: issues.workspaceBindingRevision,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)));
  const requirements = await resolveTaskWorkspaceProjects(db, companyId, tasks);
  tasks.forEach((task, index) => {
    const { projectIds, available } = requirements[index]!;
    result.set(task.id, { projectIds, available });
  });
  return result;
}

async function resolveTaskWorkspaceProjects(db: Db | DbTransaction, companyId: string, tasks: TaskWorkspaceBindingRow[]) {
  const selections = tasks.map(task => {
    const pending = task.workspacePendingSelection;
    const intent = pending?.intent ?? (!task.executionWorkspaceId ? task.workspaceSelection : null);
    const parsed = intent ? taskWorkspaceSelectionSchema.safeParse(intent.selection) : null;
    const selection = parsed?.success ? parsed.data : null;
    const available = (!pending || pending.expectedBindingRevision === task.workspaceBindingRevision)
      && (!parsed || parsed.success);
    const workspaceId = selection ? selection.kind === "existing" ? selection.workspaceId : null : task.executionWorkspaceId;
    return { task, selection, available, workspaceId };
  });
  const workspaceIds = [...new Set(selections.flatMap(row => row.workspaceId ? [row.workspaceId] : []))];
  const workspaces = workspaceIds.length ? await db.select({ id: executionWorkspaces.id,
    projectId: executionWorkspaces.projectId, projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
    selectable: sql<boolean>`${taskWorkspaceSelectableCondition()}`,
  }).from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, workspaceIds))) : [];
  const workspaceMap = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const sources = selections.map(row => {
    const workspace = row.workspaceId ? workspaceMap.get(row.workspaceId) : undefined;
    const sourceId = row.selection
      ? row.selection.kind === "configured_source" ? row.selection.projectWorkspaceId : workspace?.projectWorkspaceId
      : workspace?.projectWorkspaceId ?? row.task.projectWorkspaceId;
    return { ...row, workspace, sourceId };
  });
  const sourceIds = [...new Set(sources.flatMap(row => row.sourceId ? [row.sourceId] : []))];
  const sourceRows = sourceIds.length ? await db.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId })
    .from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, companyId), inArray(projectWorkspaces.id, sourceIds))) : [];
  const sourceMap = new Map(sourceRows.map(source => [source.id, source]));
  return sources.map(row => {
    const source = row.sourceId ? sourceMap.get(row.sourceId) : undefined;
    const boundProjectIds = [...new Set([row.workspace?.projectId, source?.projectId].filter((id): id is string => Boolean(id)))];
    return {
      bound: Boolean(row.workspace || source),
      boundProjectIds,
      projectIds: [...new Set([row.task.projectId, ...boundProjectIds].filter((id): id is string => Boolean(id)))],
      available: row.available && (!row.workspaceId || Boolean(row.workspace)) && (!row.sourceId || Boolean(source))
        && (row.selection?.kind !== "existing" || row.workspace?.selectable === true),
    };
  });
}

async function projectReadDenial(
  db: Db | DbTransaction,
  companyId: string,
  projectId: string,
  decision: AuthorizationDecision,
  options: { taskContainerOnly?: boolean } = {},
) {
  if (decision.allowed) return null;
  // A person's "My private tasks" project only parks their private tasks. An
  // issue-level grant exposes the task without its project, so when that
  // project supplies no workspace files, task access is enough to run it.
  if (options.taskContainerOnly && decision.reason === "deny_project_private"
    && await personalProjectHasNoWorkspaceFiles(db, companyId, projectId)) return null;
  return decision;
}

export async function taskWorkspaceProjectAccessDenial(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, projectId: string,
  options: { taskContainerOnly?: boolean } = {},
) {
  const decision = await measureRunPhase("workspace.access.authorization", () => accessService(db as Db).decide({
    actor, action: "project:read", resource: { type: "project", companyId, projectId },
  }));
  return projectReadDenial(db, companyId, projectId, decision, options);
}

export function projectSuppliesWorkspaceFiles(db: Db | DbTransaction, companyId: string, projectId: SQLWrapper) {
  return exists(db.select({ id: projectWorkspaces.id }).from(projectWorkspaces).where(and(
    eq(projectWorkspaces.projectId, projectId), eq(projectWorkspaces.companyId, companyId),
    sql`(nullif(btrim(${projectWorkspaces.cwd}), '') is not null
      or nullif(btrim(${projectWorkspaces.repoUrl}), '') is not null)`,
  )));
}

export type TaskProjectBinding = {
  companyId: string; projectId?: string | null;
  executionWorkspaceId?: string | null; projectWorkspaceId?: string | null;
  workspaceSelection?: TaskWorkspaceBindingRow["workspaceSelection"];
  workspacePendingSelection?: TaskWorkspaceBindingRow["workspacePendingSelection"];
  workspaceBindingRevision?: number | null;
};

/** The one rule for "can this agent's runs open this task's project?", shared
 * by assignment, reviewer selection and wake admission. It asks for the same
 * projects run setup will ask for. Returns the private project that refuses
 * the agent, or null. Low-trust refusals need the run's own identity, so they
 * stay with run setup. `responsibleUserId` is read only when a project is
 * private: the person a run acts for needs access too. */
export async function agentTaskProjectDenial(
  db: Db | DbTransaction,
  task: TaskProjectBinding,
  agentId: string,
  responsibleUserId?: () => Promise<string | null>,
): Promise<{ projectId: string; lacking: "agent" | "responsible_user" } | null> {
  const { companyId } = task;
  const projectId = task.projectId ?? null;
  if (await assigneeRunsAreControllerOnly(db, companyId, agentId)) return null;
  const [requirement] = await resolveTaskWorkspaceProjects(db, companyId, [{
    projectId, executionWorkspaceId: task.executionWorkspaceId ?? null, projectWorkspaceId: task.projectWorkspaceId ?? null,
    workspaceSelection: task.workspaceSelection ?? null, workspacePendingSelection: task.workspacePendingSelection ?? null,
    workspaceBindingRevision: task.workspaceBindingRevision ?? 0,
  }]);
  const checks = requirement!.boundProjectIds.map(id => ({ projectId: id, taskContainerOnly: false }));
  if (projectId && !requirement!.boundProjectIds.includes(projectId)) {
    const checkContainer = requirement!.bound || Boolean(task.workspaceSelection || task.workspacePendingSelection)
      || ((await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.id, projectId), eq(projects.companyId, companyId),
        projectSuppliesWorkspaceFiles(db, companyId, projects.id),
      ))).length > 0);
    if (checkContainer) checks.push({ projectId, taskContainerOnly: true });
  }
  const refusal = async (onBehalfOfUserId?: string) => {
    const actor = { type: "agent" as const, agentId, companyId, ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}) };
    for (const check of checks) {
      const denial = await taskWorkspaceProjectAccessDenial(db, actor, companyId, check.projectId,
        { taskContainerOnly: check.taskContainerOnly });
      if (denial?.reason === "deny_project_private") return check.projectId;
    }
    return null;
  };
  const agentRefusedBy = await refusal();
  if (agentRefusedBy) return { projectId: agentRefusedBy, lacking: "agent" };
  if (!responsibleUserId || checks.length === 0) return null;
  const [privateProject] = await db.select({ id: projects.id }).from(projects).where(and(
    eq(projects.companyId, companyId), inArray(projects.id, checks.map(check => check.projectId)),
    eq(projects.visibility, "private"))).limit(1);
  const userId = privateProject ? await responsibleUserId() : null;
  // Run setup acts for no person when the local board is responsible.
  if (!userId || userId === "local-board") return null;
  const userRefusedBy = await refusal(userId);
  return userRefusedBy ? { projectId: userRefusedBy, lacking: "responsible_user" } : null;
}

export async function assertAssigneeCanAccessTaskProject(
  db: Db | DbTransaction,
  task: TaskProjectBinding & { assigneeAgentId: string | null | undefined },
  caller?: AuthorizationActor,
) {
  const { companyId, assigneeAgentId } = task;
  if (!assigneeAgentId) return;
  const denial = await agentTaskProjectDenial(db, task, assigneeAgentId);
  if (!denial) return;
  const callerCanReadProject = caller ? (await accessService(db as Db).decide({
    actor: caller, action: "project:read", resource: { type: "project", companyId, projectId: denial.projectId },
  })).allowed : false;
  throw conflict(
    callerCanReadProject
      ? "Cannot assign this task to that agent: the agent is not a project access member of the task's private project, "
        + "so its runs cannot open the project's workspace. Ask someone who manages the project's access to add the agent "
        + "as a project access member, or choose another assignee or project."
      : "The selected assignee cannot be given this task. Choose another assignee or project.",
    { code: "agent_not_assignable", reason: "assignee_lacks_project_access", companyId, assigneeAgentId },
  );
}

/** Agents a task's policy still has to hand a stage to. */
function pendingStageAgentIds(policy: unknown, state: unknown) {
  const completed = new Set(parseIssueExecutionState(state)?.completedStageIds ?? []);
  return new Set((normalizeIssueExecutionPolicy(policy ?? null)?.stages ?? []).filter(stage => !completed.has(stage.id))
    .flatMap(stage => stage.participants.flatMap(participant =>
      participant.type === "agent" && participant.agentId ? [participant.agentId] : [])));
}

/** Refuse a review or approval participant whose runs could not open the
 * task's private project. With `previous`, only participants this save adds
 * are checked, so an unrelated edit to an older task still works. */
export async function assertStageParticipantsCanAccessTaskProject(
  db: Db | DbTransaction,
  task: TaskProjectBinding & { executionPolicy?: unknown; executionState?: unknown },
  previous?: { executionPolicy?: unknown; executionState?: unknown },
) {
  const existing = previous ? pendingStageAgentIds(previous.executionPolicy, previous.executionState) : new Set<string>();
  for (const agentId of pendingStageAgentIds(task.executionPolicy, task.executionState)) {
    if (existing.has(agentId) || !(await agentTaskProjectDenial(db, task, agentId))) continue;
    const [agent] = await db.select({ name: agents.name }).from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, task.companyId)));
    throw unprocessable(
      `${agent?.name ?? "The selected agent"} cannot review or approve this task: the agent is not a project access member `
        + "of the task's private project. Choose another participant, or ask someone who manages the project's access to add the agent.",
      { code: "execution_participant_not_eligible", reason: "participant_lacks_project_access", companyId: task.companyId, agentId },
    );
  }
}

export async function assertTaskWorkspaceSourceProjectAccess(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, projectId: string | null,
  options: { taskContainerOnly?: boolean } = {},
) {
  if (!projectId) return;
  const denial = await taskWorkspaceProjectAccessDenial(db, actor, companyId, projectId, options);
  if (!denial) return;
  if (actor.type === "agent" && denial.reason === "deny_low_trust_boundary") throw new ProjectAccessDeniedError(projectId);
  if (actor.type === "agent" && denial.reason === "deny_project_private") {
    throw new ProjectAccessDeniedError(projectId, denial.explanation, "private_project");
  }
  throw forbidden(denial.explanation);
}

type TaskUpdateWorkspaces = Pick<ReturnType<typeof executionWorkspaceService>,
  "prepareTaskWorkspaceUpdate" | "reconcileProjectWorkspaceForProjectMove">;

export async function assertAssigneeCanAccessTaskUpdate(
  db: Db,
  input: {
    companyId: string; issueId: string; assigneeAgentId: string; caller?: AuthorizationActor;
    update: Partial<Pick<typeof issues.$inferInsert, "projectId" | "executionWorkspaceId" | "projectWorkspaceId"
      | "executionWorkspacePreference" | "executionWorkspaceSettings" | "assigneeAdapterOverrides" | "executionPolicy">>;
  },
  deps: {
    workspaces: TaskUpdateWorkspaces;
    isolatedWorkspacesEnabled: () => Promise<boolean>;
    resolveStoppingRun: () => Promise<{ id: string; runtimeMode?: string | null } | null>;
  },
) {
  const { projectId, assigneeAdapterOverrides, executionPolicy, ...workspaceUpdate } = input.update;
  const changesBinding = projectId !== undefined || Object.values(workspaceUpdate).some(value => value !== undefined);
  const isolatedWorkspacesEnabled = changesBinding && await deps.isolatedWorkspacesEnabled();
  const stoppingRun = changesBinding ? await deps.resolveStoppingRun() : null;
  const workspaceFields = Object.fromEntries(Object.entries(isolatedWorkspacesEnabled
    ? workspaceUpdate : { projectWorkspaceId: workspaceUpdate.projectWorkspaceId })
    .filter(([, value]) => value !== undefined)) as typeof workspaceUpdate;
  const explicitWorkspaceFieldsChanged = Object.keys(workspaceFields).length > 0;
  const excludeRunIds = stoppingRun?.runtimeMode === "native" ? [stoppingRun.id, null] : [stoppingRun?.id ?? null];
  await db.transaction(async tx => {
    const [task] = await tx.select().from(issues)
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
    if (!task) return;
    const nextProjectId = projectId === undefined ? task.projectId : projectId;
    for (const [index, excludeRunId] of excludeRunIds.entries()) {
      let binding: Partial<typeof issues.$inferInsert>;
      try {
        binding = explicitWorkspaceFieldsChanged
          ? await deps.workspaces.prepareTaskWorkspaceUpdate({
            companyId: task.companyId, issueId: task.id, patch: workspaceFields, excludeRunId,
          }, tx)
          : nextProjectId !== task.projectId
            ? await deps.workspaces.reconcileProjectWorkspaceForProjectMove({
              companyId: task.companyId, task, nextProjectId, assigneeAgentId: input.assigneeAgentId,
              assigneeAdapterOverrides: assigneeAdapterOverrides !== undefined ? assigneeAdapterOverrides : task.assigneeAdapterOverrides,
              executionPolicy: executionPolicy !== undefined ? executionPolicy : task.executionPolicy,
              isolatedWorkspacesEnabled, excludeRunId,
            }, tx)
            : {};
      } catch (error) {
        if (index > 0) continue;
        throw error;
      }
      await assertAssigneeCanAccessTaskProject(tx, {
        ...task, ...workspaceFields, ...binding, projectId: nextProjectId, assigneeAgentId: input.assigneeAgentId,
      } as typeof issues.$inferSelect, input.caller);
    }
  });
}

async function assigneeRunsAreControllerOnly(db: Db | DbTransaction, companyId: string, agentId: string) {
  const [agent] = await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
  if (!agent) return false;
  try {
    return heartbeatRunIsControllerOnly({ run: { runtimeMode: null, runnerProfileJson: null }, agent });
  } catch {
    return false;
  }
}

async function personalProjectHasNoWorkspaceFiles(db: Db | DbTransaction, companyId: string, projectId: string) {
  const [project] = await db.select({ personalOwnerUserId: projects.personalOwnerUserId }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
  if (!project?.personalOwnerUserId) return false;
  const [source] = await db.select({ id: projectWorkspaces.id }).from(projectWorkspaces)
    .where(and(eq(projectWorkspaces.projectId, projectId), eq(projectWorkspaces.companyId, companyId))).limit(1);
  return !source;
}

export async function assertExecutionWorkspaceRecordAccess(
  db: Db | DbTransaction, actor: AuthorizationActor, companyId: string, workspaceId: string,
) {
  const [workspace] = await measureRunPhase("workspace.access.inventory", async () => db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, companyId),
    await measureRunPhase("workspace.access.privacy", () => executionWorkspaceReadSqlCondition(db, actor)),
  )));
  if (!workspace) throw forbidden("Task workspace access is no longer available");
  await assertTaskWorkspaceSourceProjectAccess(db, actor, companyId, workspace.projectId);
  const retainedIssueIds = Object.keys(workspace.metadata?._issuePrivacySources ?? {});
  if (workspace.sourceIssueId) retainedIssueIds.push(workspace.sourceIssueId);
  const sources = await measureRunPhase("workspace.access.inventory", async () => db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    or(eq(issues.executionWorkspaceId, workspaceId), retainedIssueIds.length > 0
      ? inArray(sql`${issues.id}`, retainedIssueIds.map(id => canonicalExecutionUuid(sql`${id}::text`))) : undefined),
  )));
  const sourceIds = new Set(sources.map(source => source.id));
  if (retainedIssueIds.some(id => !sourceIds.has(id))) throw forbidden("Task workspace source is no longer accessible");
  const access = accessService(db as Db);
  if (sources.length === 0 && !workspace.projectId) {
    const decision = await measureRunPhase("workspace.access.authorization", () => access.decide({ actor, action: "company_scope:read", resource: { type: "company", companyId } }));
    if (!decision.allowed) throw forbidden("An unscoped workspace is outside this actor's authorization boundary");
  }
  for (const source of sources) {
    const decision = await measureRunPhase("workspace.access.authorization", () => access.decide({ actor, action: "issue:read", resource: { type: "issue", companyId, issueId: source.id } }));
    if (!decision.allowed) throw forbidden("Workspace record contains task data outside this actor's authorization boundary");
  }
}

/** Authorize this task's selected execution inputs without classifying disk contents. */
export async function assertTaskWorkspaceExecutionAccess(
  db: Db | DbTransaction,
  actor: AuthorizationActor,
  companyId: string,
  input: { issueId: string; workspaceId?: string | null; projectWorkspaceId?: string | null; persistedSelection?: TaskWorkspaceSelection },
) {
  return measureRunPhase("workspace.access.execution", async () => {
    if (actor.companyId && actor.companyId !== companyId) throw forbidden("Task workspace belongs to another company");
    const [task] = await measureRunPhase("workspace.access.task_read", async () => db.select({
      id: issues.id, companyId: issues.companyId, projectId: issues.projectId,
      executionPolicy: issues.executionPolicy, executionWorkspaceId: issues.executionWorkspaceId,
      projectWorkspaceId: issues.projectWorkspaceId, workspaceSelection: issues.workspaceSelection,
      workspacePendingSelection: issues.workspacePendingSelection, workspaceBindingRevision: issues.workspaceBindingRevision,
    }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, companyId))));
    if (!task) throw forbidden("Task workspace task is unavailable");
    const access = accessService(db as Db);
    const [agent] = actor.type === "agent" && actor.agentId
      ? await measureRunPhase("workspace.access.agent_read", async () => db.select({ id: agents.id, companyId: agents.companyId, permissions: agents.permissions })
        .from(agents).where(and(eq(agents.id, actor.agentId!), eq(agents.companyId, companyId)))) : [];
    if (actor.type === "agent" && !agent) throw forbidden("Task workspace agent is unavailable");
    const [run] = actor.runId ? await measureRunPhase("workspace.access.run_read", async () => db.select(taskRepositoryRunColumns).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, actor.runId!), eq(heartbeatRuns.companyId, companyId)))) : [];
    if ((actor.source === "agent_jwt" && !actor.runId) || (actor.runId && (!run
      || run.agentId !== actor.agentId || !runRetainsIssueIdentity(run, task.id)))) {
      throw forbidden("Task workspace run identity is unavailable");
    }
    if (run && !taskRepositoryResponsibleUserMatches(actor.onBehalfOfUserId, run.responsibleUserId)) {
      throw forbidden("Task workspace responsible user changed");
    }
    const decision = await measureRunPhase("workspace.access.task_authorization", () => access.decide({ actor, action: "issue:read", resource: { type: "issue", companyId, issueId: task.id } }));
    if (!decision.allowed) {
      // Losing the project also loses the task. Report the project as the
      // cause, so setup records an access denial and not a broken agent.
      if (actor.type === "agent") await assertTaskWorkspaceSourceProjectAccess(db, actor, companyId, task.projectId);
      throw forbidden(decision.explanation);
    }
    const selection = task.workspaceSelection?.selection;
    const pending = task.workspacePendingSelection;
    const pendingSelection = pending?.expectedBindingRevision === task.workspaceBindingRevision ? pending.intent.selection : undefined;
    const effectiveSelection = input.persistedSelection !== undefined
      ? taskWorkspaceSelectionSchema.parse(input.persistedSelection) : undefined;
    if (effectiveSelection && (input.workspaceId != null || input.projectWorkspaceId != null
      || (!isDeepStrictEqual(effectiveSelection, selection) && !isDeepStrictEqual(effectiveSelection, pendingSelection)))) {
      throw forbidden("Task workspace selection is not a current persisted intent");
    }
    const workspaceId = effectiveSelection
      ? effectiveSelection.kind === "existing" ? effectiveSelection.workspaceId : null
      : input.workspaceId;
    const [workspace] = workspaceId ? await measureRunPhase("workspace.access.workspace_read", async () => db.select({
      id: executionWorkspaces.id, companyId: executionWorkspaces.companyId,
      projectId: executionWorkspaces.projectId, projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
    }).from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, companyId)))) : [];
    if (workspaceId && (!workspace || (task.executionWorkspaceId !== workspace.id
      && !(selection?.kind === "existing" && selection.workspaceId === workspace.id)
      && !(pendingSelection?.kind === "existing" && pendingSelection.workspaceId === workspace.id)))) {
      throw forbidden("Task workspace binding is unavailable");
    }
    const selectedSourceId = effectiveSelection
      ? effectiveSelection.kind === "configured_source" ? effectiveSelection.projectWorkspaceId : workspace?.projectWorkspaceId ?? null
      : input.projectWorkspaceId ?? workspace?.projectWorkspaceId ?? task.projectWorkspaceId;
    if (input.projectWorkspaceId && input.projectWorkspaceId !== task.projectWorkspaceId
      && input.projectWorkspaceId !== workspace?.projectWorkspaceId
      && !(selection?.kind === "configured_source" && selection.projectWorkspaceId === input.projectWorkspaceId)
      && !(pendingSelection?.kind === "configured_source" && pendingSelection.projectWorkspaceId === input.projectWorkspaceId)) {
      throw forbidden("Task workspace source binding is unavailable");
    }
    const [source] = selectedSourceId ? await measureRunPhase("workspace.access.source_read", async () => db.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.id, selectedSourceId), eq(projectWorkspaces.companyId, companyId)))) : [];
    if (selectedSourceId && !source) throw forbidden("Task workspace source is unavailable");
    const projectIds = [...new Set([task.projectId, workspace?.projectId, source?.projectId].filter((id): id is string => Boolean(id)))];
    const selectedProjects = projectIds.length ? await measureRunPhase("workspace.access.projects_read", async () => db.select({ id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds)))) : [];
    if (selectedProjects.length !== projectIds.length) throw forbidden("Task workspace project is unavailable");
    for (const projectId of projectIds) await assertTaskWorkspaceSourceProjectAccess(db, actor, companyId, projectId, {
      // issue:read was authorized above; the containing project gives no files.
      taskContainerOnly: projectId === task.projectId && projectId !== workspace?.projectId && projectId !== source?.projectId,
    });
    const sourceProjectId = source?.projectId ?? workspace?.projectId;
    const trust = resolveCoreTrustPreset({ companyId, agent, issue: task,
      project: selectedProjects.find(project => project.id === task.projectId),
      workspaceSourceProject: selectedProjects.find(project => project.id === sourceProjectId),
      run: run ? { companyId: run.companyId, executionPolicy: run.contextSnapshot?.executionPolicy } : null });
    if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
    await measureRunPhase("workspace.access.trust", () => assertSelectedWorkspaceTrust(db, { companyId, actor, issueId: task.id,
      sourceProjectId: sourceProjectId ?? null, sourceWorkspaceId: effectiveSelection ? workspace?.id ?? null : workspace?.id }));
    return { task, workspace, source };
  });
}
