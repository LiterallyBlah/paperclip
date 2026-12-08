import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { createFullDatabaseResponseCapture, installDatabaseResponseCapture } from "./helpers/full-database-response-capture.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  assets,
  budgetIncidents,
  budgetPolicies,
  companies,
  createDb,
  decisionQueueItems,
  decisionQueues,
  decisions,
  decisionTriage,
  documents,
  heartbeatRunEvents,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issueApprovals,
  issueAttachments,
  issueDocuments,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  joinRequests,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { attentionService } from "../services/attention.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { decisionHistoryService } from "../services/decision-history.js";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { agentService } from "../services/agents.js";
import { ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";

import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

describeAttentionEmbeddedPostgres("attention service", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue, pendingUserExecutionState, pendingAgentExecutionState } = h;

  it("excludes internal harness reviews from items, counts, and decision queues", async () => {
    const { companyId, workerId } = await seedCompany("ATH");
    const harnessIssueId = await insertIssue({
      companyId,
      identifier: "ATH-1",
      title: "Internal harness review",
      status: "in_review",
      assigneeAgentId: workerId,
      harnessKind: "skill_test",
    });
    const queueId = randomUUID();
    await db.insert(decisionQueues).values({
      id: queueId,
      companyId,
      key: "internal-review",
      title: "Internal review",
      createdByType: "user",
      createdByUserId: "board-user",
    });
    await db.insert(decisionQueueItems).values({
      companyId,
      queueId,
      sourceKind: "review",
      sourceId: harnessIssueId,
      addedByType: "user",
      addedByUserId: "board-user",
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.items.some((item) => item.subject.id === harnessIssueId)).toBe(false);
    expect(feed.countsBySourceKind.review ?? 0).toBe(0);
    expect(feed.items.flatMap((item) => item.queues).some((queue) => queue.key === "internal-review")).toBe(false);
  });

  it("includes existing pending chat questions and confirmations, then retains answered questions in history", async () => {
    const { companyId, workerId } = await seedCompany("CHQ");
    const issueId = randomUUID(), questionId = randomUUID(), confirmationId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, identifier: "CHQ-1", title: "Chat with Worker", status: "in_review",
      conversationAgentId: workerId, conversationUserId: "board-user", conversationState: "waiting", assigneeAgentId: workerId,
    });
    await db.insert(issueThreadInteractions).values([
      { id: questionId, companyId, issueId, kind: "ask_user_questions", status: "pending", title: "Choose the screen",
        createdByAgentId: workerId, addresseeUserId: "board-user", effectiveResolverPolicy: "human_only",
        payload: { version: 1, questions: [{ id: "screen", prompt: "Which screen should we redesign?", options: [], selectionMode: "single", required: true, allowOther: true }] } },
      { id: confirmationId, companyId, issueId, kind: "request_confirmation", status: "pending", title: "Approve the plan",
        createdByAgentId: workerId, addresseeUserId: "board-user", payload: { version: 1, prompt: "Approve this plan?" } },
    ]);
    const actor = { type: "board" as const, source: "session" as const, userId: "board-user", companyIds: [companyId] };
    const options = { userId: actor.userId, actor };
    const service = attentionService(db);
    const feed = await service.list(companyId, options);
    expect(feed.items.filter((item) => item.sourceKind === "issue_thread_interaction").map((item) => item.subject.id).sort())
      .toEqual([questionId, confirmationId].sort());
    expect(feed.items.find((item) => item.subject.id === questionId)).toMatchObject({
      inlineResolvable: true,
      relatedIssue: { id: issueId, identifier: "CHQ-1", href: "/CHQ/issues/CHQ-1" },
      subject: { href: `/CHQ/issues/CHQ-1#interaction-${questionId}`, metadata: { kind: "ask_user_questions", issueId } },
      detail: { kind: "questions", questionCount: 1, firstQuestionText: "Which screen should we redesign?" },
      resolverAudience: { effectiveResolverPolicy: "human_only" },
    });
    expect(feed.countsBySourceKind.issue_thread_interaction).toBe(2);
    expect(feed.countsBySourceKind.review).toBe(0);

    await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: new Date(), resolvedByUserId: actor.userId,
      result: { version: 1, answers: [{ questionId: "screen", optionIds: [], otherText: "Agent detail" }] } }).where(eq(issueThreadInteractions.id, questionId));
    const after = await service.list(companyId, options);
    expect(after.items.some((item) => item.subject.id === questionId)).toBe(false);
    expect(after.countsBySourceKind.issue_thread_interaction).toBe(1);
    const history = await decisionHistoryService(db).list(companyId, options);
    expect(history.items).toEqual([expect.objectContaining({ sourceId: questionId, issueId, outcome: "answered", label: "Answers recorded" })]);
  });

  it("keeps chat attention company, issue visibility, and addressee filters while ignoring idle chats without requests", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("CHA");
    const other = await seedCompany("CHB");
    const scenarios = [
      { user: "board-user", allowed: true },
      { user: "other-user", addresseeUserId: "other-user" },
      { user: "private-owner", visibility: "private", createdByUserId: "private-owner" },
      { user: "hidden-owner", hiddenAt: new Date() },
      { user: "harness-owner", harnessKind: "skill_test" },
      { user: "agent-addressee", addresseeAgentId: reviewerId },
      { user: "idle-owner", idle: true },
      { user: "other-company", companyId: other.companyId, agentId: other.workerId },
    ];
    const expected: string[] = [];
    for (const [index, scenario] of scenarios.entries()) {
      const issueId = randomUUID(), interactionId = randomUUID();
      const scopedCompanyId = scenario.companyId ?? companyId, agentId = scenario.agentId ?? workerId;
      await db.insert(issues).values({
        id: issueId, companyId: scopedCompanyId, identifier: `CH-${index}`, title: `Chat ${scenario.user}`, status: "in_review",
        conversationAgentId: agentId, conversationUserId: scenario.user, conversationState: "waiting", assigneeAgentId: agentId,
        visibility: scenario.visibility ?? "open", createdByUserId: scenario.createdByUserId,
        hiddenAt: scenario.hiddenAt, harnessKind: scenario.harnessKind,
      });
      if (scenario.idle) continue;
      await db.insert(issueThreadInteractions).values({
        id: interactionId, companyId: scopedCompanyId, issueId, kind: "ask_user_questions", status: "pending",
        title: `Question ${scenario.user}`, createdByAgentId: agentId,
        addresseeUserId: scenario.addresseeUserId ?? (scenario.addresseeAgentId ? null : "board-user"),
        addresseeAgentId: scenario.addresseeAgentId,
        payload: { version: 1, questions: [] },
      });
      if (scenario.allowed) expected.push(interactionId);
    }
    const actor = { type: "board" as const, source: "session" as const, userId: "board-user", companyIds: [companyId], ignoreInstanceAdmin: true };
    const feed = await attentionService(db).list(companyId, { actor, userId: actor.userId });
    expect(feed.items.filter((item) => item.sourceKind === "issue_thread_interaction").map((item) => item.subject.id)).toEqual(expected);
    expect(feed.countsBySourceKind.review).toBe(0);
  });

  it("resolves a user-held native review stage in place and names the participant on drifted stages (BLA-180)", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATR");
    // The review-round cap handed the pending stage to the responsible user.
    const escalatedId = await insertIssue({
      companyId,
      identifier: "ATR-1",
      title: "Escalated native review",
      status: "in_review",
      assigneeUserId: "board-user",
      executionState: {
        ...pendingUserExecutionState("board-user"),
        returnAssignee: { type: "agent", agentId: workerId },
        changesRequestedCount: 3,
      },
    });
    // Drifted: assigned to the user, but the stage still waits on the agent.
    const driftedId = await insertIssue({
      companyId,
      identifier: "ATR-2",
      title: "Drifted native review",
      status: "in_review",
      assigneeUserId: "board-user",
      executionState: pendingAgentExecutionState(reviewerId),
    });

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const escalated = feed.items.find((item) => item.sourceKind === "review" && item.subject.id === escalatedId);
    expect(escalated).toMatchObject({
      inlineResolvable: true,
      decisionVerbs: [
        expect.objectContaining({ id: "approve", label: "Approve" }),
        expect.objectContaining({ id: "request_changes", label: "Request changes" }),
      ],
      subject: expect.objectContaining({
        metadata: expect.objectContaining({
          reviewStage: {
            stageType: "review",
            participant: { type: "user", agentId: null, userId: "board-user" },
          },
        }),
      }),
    });

    const drifted = feed.items.find((item) => item.sourceKind === "review" && item.subject.id === driftedId);
    expect(drifted).toMatchObject({
      // The user cannot decide an agent-held stage, so it is not offered in-row.
      inlineResolvable: false,
      whyNow: expect.stringContaining("Only that participant can approve or request changes"),
      subject: expect.objectContaining({
        metadata: expect.objectContaining({
          reviewStage: {
            stageType: "review",
            participant: { type: "agent", agentId: reviewerId, userId: null },
          },
        }),
      }),
    });
  });

  it("returns ranked decision-only items for every active source and excludes non-human or transient rows", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ATN");
    const baseTime = new Date("2026-07-09T12:00:00.000Z");
    const interactionIssueId = await insertIssue({
      companyId,
      identifier: "ATN-1",
      title: "Needs interaction",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: baseTime,
    });
    const recoverySourceIssueId = await insertIssue({
      companyId,
      identifier: "ATN-2",
      title: "Needs recovery",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: baseTime,
    });
    const agentRecoverySourceIssueId = await insertIssue({
      companyId,
      identifier: "ATN-21",
      title: "Agent-owned recovery source",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: baseTime,
    });
    const productivitySourceIssueId = await insertIssue({
      companyId,
      identifier: "ATN-3",
      title: "Needs productivity review source",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: baseTime,
    });
    const agentProductivitySourceIssueId = await insertIssue({
      companyId,
      identifier: "ATN-31",
      title: "Agent productivity review source",
      status: "in_progress",
      assigneeAgentId: workerId,
      updatedAt: baseTime,
    });
    const blockerParentId = await insertIssue({
      companyId,
      identifier: "ATN-4",
      title: "Blocked parent",
      status: "blocked",
      blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
      updatedAt: new Date("2026-07-09T12:04:00.000Z"),
    });
    const blockerLeafId = await insertIssue({
      companyId,
      identifier: "ATN-5",
      title: "Stalled review blocker",
      status: "in_review",
      assigneeAgentId: reviewerId,
      // PAP-16506: the /decisions review card states who may give the verdict,
      // so the subject has to carry the issue's opt-in constraint.
      reviewPolicy: "human_only",
      updatedAt: new Date("2026-07-09T12:05:00.000Z"),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerLeafId,
      relatedIssueId: blockerParentId,
      type: "blocks",
    });
    const reviewUserIssueId = await insertIssue({
      companyId,
      identifier: "ATN-6",
      title: "Human review",
      status: "in_review",
      executionState: pendingUserExecutionState(),
      updatedAt: new Date("2026-07-09T12:06:00.000Z"),
    });
    await insertIssue({
      companyId,
      identifier: "ATN-7",
      title: "Agent review excluded",
      status: "in_review",
      executionState: pendingAgentExecutionState(reviewerId),
      updatedAt: new Date("2026-07-09T12:07:00.000Z"),
    });

    const pendingApprovalId = randomUUID();
    await db.insert(approvals).values([
      {
        id: pendingApprovalId,
        companyId,
        type: "hire_agent",
        status: "pending",
        payload: { title: "Hire Designer" },
        createdAt: new Date("2026-07-09T12:01:00.000Z"),
        updatedAt: new Date("2026-07-09T12:01:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        type: "hire_agent",
        status: "revision_requested",
        payload: { title: "Revision requested" },
        createdAt: new Date("2026-07-09T12:02:00.000Z"),
        updatedAt: new Date("2026-07-09T12:02:00.000Z"),
      },
    ]);

    await db.insert(issueThreadInteractions).values([
      {
        id: randomUUID(),
        companyId,
        issueId: interactionIssueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        title: "Pick a launch date",
        payload: { version: 1, questions: [] },
        createdAt: new Date("2026-07-09T12:03:00.000Z"),
        updatedAt: new Date("2026-07-09T12:03:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        issueId: interactionIssueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        addresseeAgentId: reviewerId,
        title: "Ask the reviewer privately",
        payload: { version: 1, questions: [] },
        createdAt: new Date("2026-07-09T12:03:15.000Z"),
        updatedAt: new Date("2026-07-09T12:03:15.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        issueId: interactionIssueId,
        kind: "request_confirmation",
        status: "accepted",
        continuationPolicy: "wake_assignee",
        title: "Already accepted",
        payload: { version: 1, prompt: "Already done" },
        createdAt: new Date("2026-07-09T12:03:30.000Z"),
        updatedAt: new Date("2026-07-09T12:03:30.000Z"),
      },
    ]);

    const inviteId = randomUUID();
    await db.insert(invites).values({
      id: inviteId,
      companyId,
      tokenHash: `hash-${inviteId}`,
      allowedJoinTypes: "both",
      expiresAt: new Date("2026-07-10T00:00:00.000Z"),
    });
    await db.insert(joinRequests).values({
      id: randomUUID(),
      inviteId,
      companyId,
      requestType: "human",
      status: "pending_approval",
      requestIp: "127.0.0.1",
      requestEmailSnapshot: "new@paperclip.test",
      createdAt: new Date("2026-07-09T12:04:00.000Z"),
      updatedAt: new Date("2026-07-09T12:04:00.000Z"),
    });

    await db.insert(issueRecoveryActions).values([
      {
        id: randomUUID(),
        companyId,
        sourceIssueId: recoverySourceIssueId,
        kind: "missing_disposition",
        status: "escalated",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        cause: "missing_disposition",
        fingerprint: "human-recovery",
        evidence: {},
        nextAction: "Choose the final disposition.",
        createdAt: new Date("2026-07-09T12:05:00.000Z"),
        updatedAt: new Date("2026-07-09T12:05:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        sourceIssueId: agentRecoverySourceIssueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "agent",
        ownerAgentId: workerId,
        ownerUserId: null,
        cause: "stranded",
        fingerprint: "agent-recovery",
        evidence: {},
        nextAction: "Agent should self-heal.",
        createdAt: new Date("2026-07-09T12:05:30.000Z"),
        updatedAt: new Date("2026-07-09T12:05:30.000Z"),
      },
    ]);

    await insertIssue({
      companyId,
      identifier: "ATN-8",
      title: "Human productivity review",
      status: "todo",
      priority: "high",
      parentId: productivitySourceIssueId,
      assigneeUserId: "board-user",
      originKind: "issue_productivity_review",
      originId: productivitySourceIssueId,
      originFingerprint: `productivity-review:${productivitySourceIssueId}`,
      updatedAt: new Date("2026-07-09T12:08:00.000Z"),
    });
    await insertIssue({
      companyId,
      identifier: "ATN-9",
      title: "Agent productivity review excluded",
      status: "todo",
      priority: "high",
      parentId: agentProductivitySourceIssueId,
      assigneeAgentId: workerId,
      originKind: "issue_productivity_review",
      originId: agentProductivitySourceIssueId,
      originFingerprint: `productivity-review-agent:${agentProductivitySourceIssueId}`,
      updatedAt: new Date("2026-07-09T12:08:30.000Z"),
    });

    const exhaustedRunId = randomUUID();
    const transientRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: exhaustedRunId,
        companyId,
        agentId: workerId,
        invocationSource: "automation",
        status: "failed",
        error: "adapter failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: reviewUserIssueId },
        scheduledRetryAttempt: 4,
        scheduledRetryReason: "transient_failure",
        createdAt: new Date("2026-07-09T12:09:00.000Z"),
        updatedAt: new Date("2026-07-09T12:09:00.000Z"),
        finishedAt: new Date("2026-07-09T12:09:00.000Z"),
      },
      {
        id: transientRunId,
        companyId,
        agentId: reviewerId,
        invocationSource: "automation",
        status: "failed",
        error: "will retry",
        errorCode: "provider_quota",
        contextSnapshot: { issueId: interactionIssueId },
        createdAt: new Date("2026-07-09T12:09:30.000Z"),
        updatedAt: new Date("2026-07-09T12:09:30.000Z"),
        finishedAt: new Date("2026-07-09T12:09:30.000Z"),
      },
    ]);
    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId: exhaustedRunId,
      agentId: workerId,
      seq: 1,
      eventType: "lifecycle",
      message: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
      payload: { retryReason: "transient_failure", maxAttempts: 4 },
      createdAt: new Date("2026-07-09T12:09:01.000Z"),
    });

    const softPolicy85Id = randomUUID();
    const softPolicy84Id = randomUUID();
    const hardPolicyId = randomUUID();
    await db.insert(budgetPolicies).values([
      {
        id: softPolicy85Id,
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 100,
      },
      {
        id: softPolicy84Id,
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "lifetime",
        amount: 100,
      },
      {
        id: hardPolicyId,
        companyId,
        scopeType: "agent",
        scopeId: workerId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 100,
      },
    ]);
    await db.insert(budgetIncidents).values([
      {
        companyId,
        policyId: softPolicy85Id,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: new Date("2026-07-01T00:00:00.000Z"),
        windowEnd: new Date("2026-08-01T00:00:00.000Z"),
        thresholdType: "soft",
        amountLimit: 100,
        amountObserved: 85,
        status: "open",
        createdAt: new Date("2026-07-09T12:10:00.000Z"),
        updatedAt: new Date("2026-07-09T12:10:00.000Z"),
      },
      {
        companyId,
        policyId: softPolicy84Id,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "lifetime",
        windowStart: new Date("1970-01-01T00:00:00.000Z"),
        windowEnd: new Date("9999-01-01T00:00:00.000Z"),
        thresholdType: "soft",
        amountLimit: 100,
        amountObserved: 84,
        status: "open",
        createdAt: new Date("2026-07-09T12:10:30.000Z"),
        updatedAt: new Date("2026-07-09T12:10:30.000Z"),
      },
      {
        companyId,
        policyId: hardPolicyId,
        scopeType: "agent",
        scopeId: workerId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: new Date("2026-07-01T00:00:00.000Z"),
        windowEnd: new Date("2026-08-01T00:00:00.000Z"),
        thresholdType: "hard",
        amountLimit: 100,
        amountObserved: 100,
        status: "open",
        createdAt: new Date("2026-07-09T12:11:00.000Z"),
        updatedAt: new Date("2026-07-09T12:11:00.000Z"),
      },
    ]);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });

    expect(feed.totalCount).toBe(11);
    expect(feed.countsBySourceKind).toMatchObject({
      approval: 1,
      issue_thread_interaction: 1,
      join_request: 1,
      recovery_action: 1,
      productivity_review: 0,
      blocker_attention: 1,
      review: 2,
      failed_run: 1,
      budget_alert: 2,
      agent_error_alert: 1,
    });
    expect(feed.items.map((item) => item.sourceKind)).toEqual(expect.arrayContaining([
      "approval",
      "issue_thread_interaction",
      "join_request",
      "recovery_action",
      "blocker_attention",
      "review",
      "failed_run",
      "budget_alert",
      "agent_error_alert",
    ]));
    for (const item of feed.items) {
      expect(item.dedupKey).toBeTruthy();
      expect(item.dismissalKey).toBe(`attention:${item.dedupKey}`);
      expect(item.whyNow).toBeTruthy();
      expect(item.entryRule).toBeTruthy();
      expect(item.exitRule).toBeTruthy();
      expect(item.decisionVerbs.length).toBeGreaterThan(0);
      expect(item.rank).toBeGreaterThan(0);
    }
    expect(feed.items.some((item) => item.subject.title === "Revision requested")).toBe(false);
    expect(feed.items.some((item) => item.sourceKind === "productivity_review")).toBe(false);
    expect(feed.items.some((item) => item.subject.title === "Agent productivity review excluded")).toBe(false);
    const legacyReviews = await db.select().from(issues).where(eq(issues.originKind, "issue_productivity_review"));
    expect(legacyReviews).toHaveLength(2);
    expect(legacyReviews).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Human productivity review", status: "todo", assigneeUserId: "board-user", parentId: productivitySourceIssueId }),
      expect.objectContaining({ title: "Agent productivity review excluded", status: "todo", assigneeAgentId: workerId, parentId: agentProductivitySourceIssueId }),
    ]));
    expect(feed.items.some((item) => item.subject.title === "Agent review excluded")).toBe(false);
    expect(feed.items.some((item) =>
      item.sourceKind === "failed_run" && item.subject.metadata?.errorCode === "provider_quota"
    )).toBe(false);
    expect(feed.items.find((item) => item.sourceKind === "approval")?.detail).toMatchObject({
      kind: "approval",
      approvalType: "hire_agent",
      summaryExcerpt: "Hire Designer",
    });
    expect(feed.items.find((item) => item.sourceKind === "issue_thread_interaction")?.detail).toMatchObject({
      kind: "questions",
      questionCount: 0,
    });
    expect(feed.items.find((item) => item.sourceKind === "blocker_attention")?.detail).toMatchObject({
      kind: "blocker",
      blockingIssue: null,
      blockedTaskCount: 1,
    });
    expect(feed.items.find((item) => item.sourceKind === "blocker_attention")?.subject.id).toBe(blockerLeafId);
    expect(feed.items.find((item) =>
      item.sourceKind === "review" && item.subject.title === "Stalled review blocker"
    )).toMatchObject({
      whyNow: expect.stringContaining("without a maintained"),
      // A stalled review resolves in-row on the /decisions card (PAP-16080 §4.4).
      inlineResolvable: true,
      subject: expect.objectContaining({
        metadata: expect.objectContaining({
          reviewAttentionState: "stalled",
          reviewPolicy: "human_only",
        }),
      }),
      decisionVerbs: expect.arrayContaining([
        expect.objectContaining({ id: "choose_review_path", label: "Choose review path" }),
      ]),
    });
    expect(feed.items.find((item) => item.sourceKind === "failed_run")?.detail).toMatchObject({
      kind: "failed_run",
      agentName: "Worker",
      failureReasonExcerpt: "adapter failed",
    });
    expect(feed.items.find((item) =>
      item.sourceKind === "budget_alert" && item.detail?.kind === "budget" && item.detail.observedPercent === 100
    )).toBeTruthy();
    expect(feed.items.find((item) => item.sourceKind === "agent_error_alert")?.detail).toMatchObject({
      kind: "agent_error",
      agentName: "Broken Agent",
      failureReasonExcerpt: "adapter config missing",
    });
    // PAP-749 Rule 7: cards offer only actions they can complete; hiding a
    // card is the Close… menu, and withdraw only where a request exists.
    const verbIds = (kind: string) => feed.items.find((item) => item.sourceKind === kind)?.decisionVerbs.map((verb) => verb.id);
    expect(verbIds("failed_run")).toEqual(["retry", "inspect"]);
    expect(verbIds("recovery_action")).toEqual(["open_recovery"]);
    expect(verbIds("agent_error_alert")).toEqual(["inspect"]);
    expect(verbIds("budget_alert")).toEqual(["raise_budget_and_resume", "keep_paused"]);
    expect(feed.items.find((item) => item.sourceKind === "budget_alert")?.closeModes).toEqual(["archive", "snooze"]);
    expect(feed.items.find((item) => item.sourceKind === "issue_thread_interaction")?.closeModes).toEqual(["withdraw", "archive", "snooze"]);
  });

  it("returns addressed interactions to board attention after addressee pause or termination", async () => {
    const { companyId, reviewerId } = await seedCompany("ATF");
    const pausedReviewerId = randomUUID();
    const terminatedReviewerId = randomUUID();
    await db.insert(agents).values([
      {
        id: pausedReviewerId,
        companyId,
        name: "Paused Reviewer",
        role: "qa",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: terminatedReviewerId,
        companyId,
        name: "Terminated Reviewer",
        role: "qa",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    const issueId = await insertIssue({
      companyId,
      identifier: "ATF-1",
      title: "Needs a decision",
      status: "in_progress",
    });
    await db.insert(issueThreadInteractions).values([
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        title: "Board question",
        payload: { version: 1, questions: [] },
      },
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        addresseeAgentId: reviewerId,
        title: "Active reviewer question",
        payload: { version: 1, questions: [] },
      },
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        addresseeAgentId: pausedReviewerId,
        title: "Paused reviewer question",
        payload: { version: 1, questions: [] },
      },
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        continuationPolicy: "wake_assignee",
        addresseeAgentId: terminatedReviewerId,
        title: "Terminated reviewer question",
        payload: { version: 1, questions: [] },
      },
    ]);

    await createAgentLifecycle(db).pauseAgent(pausedReviewerId);
    await createAgentLifecycle(db).terminateAgent(terminatedReviewerId);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const interactionTitles = feed.items
      .filter((item) => item.sourceKind === "issue_thread_interaction")
      .map((item) => item.subject.title);

    expect(interactionTitles).toEqual(expect.arrayContaining([
      "Board question",
      "Paused reviewer question",
      "Terminated reviewer question",
    ]));
    expect(interactionTitles).not.toContain("Active reviewer question");
  });

  // PAP-17287: a collapsed queue row offers Accept/Reject before anything fetches
  // the interaction, so the audience the resolution routes will enforce has to
  // ship with the feed item.
  it("ships the effective resolver audience with each interaction row", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("ARA");
    const issueId = await insertIssue({
      companyId,
      identifier: "ARA-1",
      title: "Needs a decision",
      status: "in_progress",
    });
    await db.insert(issueThreadInteractions).values([
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Open question",
        createdByAgentId: workerId,
        payload: { version: 1, questions: [] },
      },
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Creator-excluded question",
        createdByAgentId: workerId,
        requestedResolverPolicy: "not_creator",
        effectiveResolverPolicy: "not_creator",
        resolverPolicyProvenance: "explicit",
        payload: { version: 1, questions: [] },
      },
      {
        id: randomUUID(),
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "pending",
        title: "Capped question",
        createdByAgentId: workerId,
        requestedResolverPolicy: "anyone",
        effectiveResolverPolicy: "human_only",
        effectiveResolverPolicySource: "company_cap",
        payload: { version: 1, questions: [] },
      },
    ]);
    // An addressed card only reaches board attention once its addressee cannot
    // act, which is exactly when naming the addressee matters most.
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      title: "Addressed question",
      createdByAgentId: workerId,
      addresseeAgentId: reviewerId,
      payload: { version: 1, questions: [] },
    });
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      title: "User-addressed question",
      createdByAgentId: workerId,
      addresseeUserId: "board-user",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      payload: { version: 1, questions: [] },
    });
    await createAgentLifecycle(db).pauseAgent(reviewerId);

    const feed = await attentionService(db).list(companyId, { userId: "board-user" });
    const otherUserFeed = await attentionService(db).list(companyId, { userId: "other-user" });
    const audienceByTitle = new Map(feed.items
      .filter((item) => item.sourceKind === "issue_thread_interaction")
      .map((item) => [item.subject.title, item.resolverAudience]));

    expect(audienceByTitle.get("Open question")).toMatchObject({
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      effectiveResolverPolicySource: "requested",
      addresseeAgentId: null,
      addresseeName: null,
    });
    expect(audienceByTitle.get("Creator-excluded question")).toMatchObject({
      effectiveResolverPolicy: "not_creator",
      createdByAgentId: workerId,
      createdByAgentName: "Worker",
    });
    expect(audienceByTitle.get("Capped question")).toMatchObject({
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "human_only",
      effectiveResolverPolicySource: "company_cap",
    });
    expect(audienceByTitle.get("Addressed question")).toMatchObject({
      addresseeAgentId: reviewerId,
      addresseeName: "Reviewer",
    });
    expect(audienceByTitle.get("User-addressed question")).toMatchObject({
      addresseeUserId: "board-user",
      effectiveResolverPolicy: "human_only",
    });
    expect(otherUserFeed.items.some((item) => item.subject.title === "User-addressed question")).toBe(false);
    // Non-interaction rows carry no resolver policy at all.
    expect(feed.items.find((item) => item.sourceKind !== "issue_thread_interaction")?.resolverAudience)
      .toBeNull();
  });

  it("reads one compact row per exhausted run despite thousands of historical receipts", async () => {
    const { companyId, workerId, reviewerId } = await seedCompany("MEM");
    const other = await seedCompany("OTH");
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, reviewerId));
    const issueId = await insertIssue({
      companyId, identifier: "MEM-1", title: "Failed task", status: "in_progress",
    });
    const taskId = await insertIssue({
      companyId, identifier: "MEM-2", title: "Timed out task", status: "in_progress",
    });
    const [failedId, timedOutId, succeededId, terminatedId, foreignId, noReceiptId] =
      Array.from({ length: 6 }, () => randomUUID());
    const createdAt = new Date("2026-07-09T12:00:00.000Z");
    await db.insert(heartbeatRuns).values([
      { id: failedId, companyId, agentId: workerId, status: "failed", contextSnapshot: { issueId, prompt: "x".repeat(32_000) } },
      { id: timedOutId, companyId, agentId: workerId, status: "timed_out", contextSnapshot: { taskId, prompt: "y".repeat(32_000) } },
      { id: succeededId, companyId, agentId: workerId, status: "succeeded" },
      { id: terminatedId, companyId, agentId: reviewerId, status: "failed" },
      { id: foreignId, companyId: other.companyId, agentId: other.workerId, status: "failed" },
      { id: noReceiptId, companyId, agentId: workerId, status: "failed" },
    ].map((run) => ({ ...run, createdAt, updatedAt: createdAt, finishedAt: createdAt })));
    for (let batch = 0; batch < 5; batch += 1) {
      await db.insert(heartbeatRunEvents).values(Array.from({ length: 500 }, (_, index) => ({
        companyId, agentId: workerId, runId: failedId, seq: batch * 500 + index + 1,
        eventType: "lifecycle", message: `Bounded retry exhausted receipt ${batch * 500 + index + 1}`,
      })));
    }
    await db.insert(heartbeatRunEvents).values([
      { companyId, agentId: workerId, runId: timedOutId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted timeout" },
      { companyId, agentId: workerId, runId: succeededId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted success" },
      { companyId, agentId: reviewerId, runId: terminatedId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted terminated" },
      { companyId: other.companyId, agentId: other.workerId, runId: foreignId, seq: 1, eventType: "lifecycle", message: "Bounded retry exhausted other company" },
      // A newer event must not replace the latest matching, company-scoped receipt.
      { companyId: other.companyId, agentId: other.workerId, runId: failedId, seq: 2501, eventType: "lifecycle", message: "Bounded retry exhausted foreign receipt" },
      { companyId, agentId: workerId, runId: failedId, seq: 2502, eventType: "stdout", message: "Bounded retry exhausted quoted output" },
      { companyId, agentId: workerId, runId: failedId, seq: 2503, eventType: "lifecycle", message: "Unrelated lifecycle event" },
    ]);

    // Assert the database result itself: JavaScript feed deduplication used to
    // hide the thousands of full run contexts already loaded into memory.
    const rows = await listAttentionExhaustedRuns(db, companyId);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === failedId)).toMatchObject({
      exhaustionMessage: "Bounded retry exhausted receipt 2500",
      contextSnapshot: { issueId, taskId: null },
    });
    expect(rows.find((row) => row.id === timedOutId)?.contextSnapshot).toEqual({ issueId: null, taskId });
    expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(4096);

    const feed = await attentionService(db).list(companyId, {
      includeDismissed: true, all: true, allowUnscopedAll: true,
    });
    const failures = feed.items.filter((item) => item.sourceKind === "failed_run");
    expect(failures.map((item) => item.subject.id).sort()).toEqual([failedId, timedOutId].sort());
    expect(failures.find((item) => item.subject.id === timedOutId)?.relatedIssue?.id).toBe(taskId);
  });
  describe("terminal blocker cards", () => {
    async function insertPausedAgent(companyId: string) {
      const id = randomUUID();
      await db.insert(agents).values({
        id,
        companyId,
        name: "Paused Owner",
        role: "engineer",
        status: "paused",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      return id;
    }

    it("does not raise a board card for work routed to an invokable agent unblock owner", async () => {
      const { companyId, workerId } = await seedCompany("ATG");
      const waitingId = await insertIssue({
        companyId,
        identifier: "ATG-1",
        title: "Waiting on an outside reply",
        status: "blocked",
        assigneeAgentId: workerId,
        unblockDescriptor: { owner: { agentId: workerId }, action: "Resume when the outside reply arrives." },
        blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
        blockedOwnerNotifiedAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2),
      });
      const dependantId = await insertIssue({ companyId, identifier: "ATG-2", title: "Dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: waitingId, relatedIssueId: dependantId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });

      expect(feed.items.filter((item) => item.sourceKind === "blocker_attention")).toEqual([]);
    });

    it("explains a dead unblock path with its cause, owner and unblock step", async () => {
      const { companyId } = await seedCompany("ATK");
      const pausedId = await insertPausedAgent(companyId);
      const waitingId = await insertIssue({
        companyId,
        identifier: "ATK-1",
        title: "Owner went away",
        status: "blocked",
        assigneeAgentId: pausedId,
        unblockDescriptor: { owner: { agentId: pausedId }, action: "Resume when the outside reply arrives" },
        blockedTransitionAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 1),
        blockedOwnerNotifiedAt: new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 2),
      });
      const dependantId = await insertIssue({ companyId, identifier: "ATK-2", title: "Dependant", status: "blocked" });
      await db.insert(issueRelations).values({ companyId, issueId: waitingId, relatedIssueId: dependantId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subject: { id: waitingId },
        whyNow: "Blocked with no open blocker, pending request, or invokable unblock owner. "
          + "Unblock step (Paused Owner (paused)): Resume when the outside reply arrives. Blocks 1 task.",
      });
      expect(rows[0]?.decisionVerbs.find((verb) => verb.id === "unblock")?.description)
        .toBe("Resume when the outside reply arrives");
    });

    it("counts the union of blocked parents and explicitly blocked work", async () => {
      const { companyId, workerId } = await seedCompany("ATM");
      const parentId = await insertIssue({ companyId, identifier: "ATM-1", title: "Blocked parent", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATM-2",
        title: "Stalled review leaf",
        status: "in_review",
        parentId,
        assigneeAgentId: workerId,
      });
      const todoId = await insertIssue({ companyId, identifier: "ATM-3", title: "Explicitly blocked follow-up", status: "todo" });
      await db.insert(issueRelations).values({ companyId, issueId: leafId, relatedIssueId: todoId, type: "blocks" });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const row = feed.items.find((item) => item.dedupKey === `blocker:${leafId}`);

      expect(row?.detail).toMatchObject({ kind: "blocker", blockedTaskCount: 2 });
      expect(row?.whyNow).toContain("Blocks 2 tasks.");
    });

    it("raises no card for a review leaf with a saved future monitor", async () => {
      const { companyId, workerId } = await seedCompany("ATO");
      const parentId = await insertIssue({ companyId, identifier: "ATO-1", title: "Blocked parent", status: "blocked" });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATO-2",
        title: "Monitored review leaf",
        status: "in_review",
        parentId,
        assigneeAgentId: workerId,
      });
      const dueAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await db.update(issues).set({ monitorNextCheckAt: dueAt }).where(eq(issues.id, leafId));

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });

      // This fork carries upstream #10398, so the monitor covers the leaf.
      expect(feed.items.some((item) => item.dedupKey === `blocker:${leafId}`)).toBe(false);
    });

    it("counts the blocked parents of a stalled review child and names its owner", async () => {
      const { companyId, workerId } = await seedCompany("ATS");
      const rootId = await insertIssue({ companyId, identifier: "ATS-1", title: "Root", status: "blocked" });
      const middleId = await insertIssue({
        companyId,
        identifier: "ATS-2",
        title: "Middle",
        status: "blocked",
        parentId: rootId,
      });
      const leafId = await insertIssue({
        companyId,
        identifier: "ATS-3",
        title: "Stalled review leaf",
        status: "in_review",
        parentId: middleId,
        assigneeAgentId: workerId,
      });

      const feed = await attentionService(db).list(companyId, { userId: "board-user" });
      const rows = feed.items.filter((item) => item.sourceKind === "blocker_attention");

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        subject: { id: leafId },
        whyNow: "In review with no reviewer, active run, or scheduled monitor. Owner: Worker. Blocks 2 tasks.",
        detail: { kind: "blocker", blockedTaskCount: 2 },
      });
    });

    it("counts and ranks a visible blocker by readable blocked work only", async () => {
      const { companyId } = await seedCompany("ATV");
      const privateOwner = "private-owner";
      const insertPrivate = async (identifier: string, title: string, status: string) => {
        const id = randomUUID();
        await insertIssue({
          id,
          companyId,
          identifier,
          title,
          status,
          visibility: "private",
          privacyRootIssueId: id,
          responsibleUserId: privateOwner,
        });
        return id;
      };
      // Readable B blocks readable A and unreadable C.
      const blockerId = await insertIssue({ companyId, identifier: "ATV-1", title: "Visible blocker", status: "todo" });
      const readableBlockedId = await insertIssue({ companyId, identifier: "ATV-2", title: "Visible blocked", status: "blocked" });
      const hiddenBlockedId = await insertPrivate("ATV-3", "Hidden blocked", "blocked");
      // Readable E blocks two readable tasks, so it outranks B only when B's
      // count excludes unreadable work.
      const otherBlockerId = await insertIssue({ companyId, identifier: "ATV-4", title: "Other blocker", status: "todo" });
      const otherBlockedOne = await insertIssue({ companyId, identifier: "ATV-5", title: "Other blocked one", status: "blocked" });
      const otherBlockedTwo = await insertIssue({ companyId, identifier: "ATV-6", title: "Other blocked two", status: "blocked" });
      await db.insert(issueRelations).values([
        { companyId, issueId: blockerId, relatedIssueId: readableBlockedId, type: "blocks" },
        { companyId, issueId: blockerId, relatedIssueId: hiddenBlockedId, type: "blocks" },
        { companyId, issueId: otherBlockerId, relatedIssueId: otherBlockedOne, type: "blocks" },
        { companyId, issueId: otherBlockerId, relatedIssueId: otherBlockedTwo, type: "blocks" },
      ]);
      const actorFor = (userId: string) => ({
        type: "board" as const,
        source: "session" as const,
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      });
      const blockerRows = async (userId: string) => {
        const feed = await attentionService(db).list(companyId, { userId, actor: actorFor(userId) });
        return feed.items.filter((item) => item.sourceKind === "blocker_attention");
      };
      const viewSummary = (rows: Awaited<ReturnType<typeof blockerRows>>) => rows.map((item) => ({
        id: item.subject.id,
        whyNow: item.whyNow,
        count: item.detail?.kind === "blocker" ? item.detail.blockedTaskCount : null,
      }));
      const expectedViewer = [
        { id: otherBlockerId, whyNow: "Has no assignee. Blocks 2 tasks.", count: 2 },
        { id: blockerId, whyNow: "Has no assignee. Blocks 1 task.", count: 1 },
      ];

      const viewerRows = await blockerRows("viewer");
      expect(viewSummary(viewerRows)).toEqual(expectedViewer);
      expect(JSON.stringify(viewerRows)).not.toContain("Hidden blocked");
      expect(JSON.stringify(viewerRows)).not.toContain(hiddenBlockedId);

      // Authorised reader positive control: the hidden dependent counts for its owner.
      const ownerRows = await blockerRows(privateOwner);
      expect(ownerRows.find((item) => item.subject.id === blockerId)?.detail)
        .toMatchObject({ kind: "blocker", blockedTaskCount: 2 });

      // Adding another unreadable dependent and completing the first one does
      // not move the viewer's count or rank.
      const hiddenDependentId = await insertPrivate("ATV-7", "Hidden dependent", "todo");
      await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: hiddenDependentId, type: "blocks" });
      expect(viewSummary(await blockerRows("viewer"))).toEqual(expectedViewer);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, hiddenBlockedId));
      expect(viewSummary(await blockerRows("viewer"))).toEqual(expectedViewer);
      expect((await blockerRows(privateOwner)).find((item) => item.subject.id === blockerId)?.detail)
        .toMatchObject({ kind: "blocker", blockedTaskCount: 2 });
    });
  });
});
