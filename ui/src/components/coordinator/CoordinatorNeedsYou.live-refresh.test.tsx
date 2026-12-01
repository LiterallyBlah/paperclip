// @vitest-environment jsdom
// Live updates must change the Inbox in place: a burst of background refreshes
// may add or remove cards, but it must never unmount the card someone is
// typing into, show the loading state again, or lose their half-typed answer.
import { act, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import type { IssueThreadInteraction } from "@/lib/issue-thread-interactions";
import { __liveUpdatesTestUtils } from "@/context/LiveUpdatesProvider";
import { ThemeProvider } from "@/context/ThemeContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearAllInteractionDrafts } from "@/lib/interaction-drafts";
import { CoordinatorNeedsYou } from "./CoordinatorNeedsYou";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  pending: [] as AttentionItem[],
  interactions: new Map<string, IssueThreadInteraction[]>(),
  interactionsFail: false,
  latencyMs: 25,
  panel: { openPanel: () => undefined, closePanel: () => undefined, setPanelVisible: () => undefined },
  breadcrumbs: { setBreadcrumbs: () => undefined },
  sidebar: { isMobile: false },
  company: { selectedCompanyId: "company" },
  workspace: { enabled: true, userId: "reviewer" },
}));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => fixture.company, useOptionalCompany: () => fixture.company }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => fixture.breadcrumbs }));
vi.mock("@/context/PanelContext", () => ({ usePanel: () => fixture.panel }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => fixture.sidebar }));
vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({ useCoordinatorWorkspaceEnabled: () => fixture.workspace }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
vi.mock("@/api/projects", () => ({ projectsApi: { list: async () => [] } }));
vi.mock("@/api/attention", () => ({ attentionApi: {
  // Real requests take time; the gap between a reset and the reply is what the user sees.
  list: async () => { const items = [...fixture.pending]; await new Promise((resolve) => setTimeout(resolve, fixture.latencyMs)); return { items }; },
  history: async () => ({ items: [], nextCursor: null }),
} }));
vi.mock("@/api/issues", () => ({ issuesApi: {
  listInteractions: async (issueId: string) => {
    await new Promise((resolve) => setTimeout(resolve, fixture.latencyMs));
    if (fixture.interactionsFail) throw new Error("Interactions unavailable");
    return fixture.interactions.get(issueId) ?? [];
  },
} }));
vi.mock("motion/react", () => ({
  LayoutGroup: ({ children }: { children: ReactNode }) => children,
  useReducedMotion: () => true,
  motion: { div: ({ children, id, tabIndex }: { children: ReactNode; id?: string; tabIndex?: number }) => <div id={id} tabIndex={tabIndex}>{children}</div> },
}));
vi.mock("@/components/PropertiesPanel", () => ({ PROPERTIES_PANE_HEADER_SLOT_ID: "test-sidebar" }));
vi.mock("@/components/DecisionResolver", () => ({ DecisionResolver: () => null }));

function questionFor(id: string): IssueThreadInteraction {
  return {
    id, companyId: "company", issueId: `task-${id}`, kind: "ask_user_questions", title: "Name the surface", summary: null,
    status: "pending", continuationPolicy: "wake_assignee", createdByAgentId: "agent-1", createdByUserId: null,
    resolvedByAgentId: null, resolvedByUserId: null, createdAt: new Date(), updatedAt: new Date(), resolvedAt: null,
    payload: { version: 1, title: "What should we call it?", submitLabel: "Send answers", questions: [{
      id: "surface-name", prompt: "What should we call the new surface?", selectionMode: "single", required: true,
      options: [{ id: "keep", label: "Keep the name" }, { id: "describe-it", label: "I'll describe it", freeText: true }],
    }] },
    result: null,
  } as unknown as IssueThreadInteraction;
}
function attentionItem(id: string, ageMs = 0): AttentionItem {
  return {
    id, sourceKind: "issue_thread_interaction", inlineResolvable: true,
    subject: { id, kind: "interaction", title: `Question ${id}`, metadata: { issueId: `task-${id}` } },
    relatedIssue: { id: `task-${id}`, identifier: `PAP-${id}`, title: `Task ${id}`, href: `/PAP/issues/PAP-${id}` },
    activityAt: new Date(Date.now() - ageMs).toISOString(),
  } as unknown as AttentionItem;
}
function seed(ids: string[]) {
  fixture.pending = ids.map((id, index) => attentionItem(id, index * 1_000));
  for (const id of ids) fixture.interactions.set(`task-${id}`, [questionFor(id)]);
}

/** The same activity payloads the live socket delivers while agents work. */
const BACKGROUND_EVENTS: Record<string, unknown>[] = [
  { action: "issue_access_grant.created", entityType: "issue", entityId: "task-other", actorType: "agent", actorId: "agent-1" },
  { action: "issue.updated", entityType: "issue", entityId: "task-other", actorType: "agent", actorId: "agent-1" },
  { action: "issue.comment_added", entityType: "issue", entityId: "task-other", actorType: "agent", actorId: "agent-1" },
  { action: "resource_membership.starred", entityType: "project", entityId: "project-1", actorType: "user", actorId: "someone-else" },
  { action: "issue.thread_interaction_created", entityType: "issue", entityId: "task-other", actorType: "agent", actorId: "agent-1" },
];

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let loadingSeen = false;
let observer: MutationObserver;
beforeEach(() => {
  fixture.interactions.clear();
  fixture.interactionsFail = false;
  clearAllInteractionDrafts();
  seed(["a", "b", "c"]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  loadingSeen = false;
  observer = new MutationObserver(() => {
    if (container.textContent?.includes("Loading decisions") || container.textContent?.includes("Loading decision…")) loadingSeen = true;
  });
});
afterEach(async () => { observer.disconnect(); await act(async () => root.unmount()); container.remove(); client.clear(); });

async function flush() { await act(async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function settle() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, fixture.latencyMs * 4)); }); await flush(); }
async function renderInbox() {
  await act(async () => root.render(
    <QueryClientProvider client={client}><TooltipProvider><ThemeProvider>
      <MemoryRouter initialEntries={["/decisions"]}><CoordinatorNeedsYou /></MemoryRouter>
    </ThemeProvider></TooltipProvider></QueryClientProvider>,
  ));
  await settle(); await settle();
  observer.observe(container, { childList: true, subtree: true, characterData: true });
}
function cardFor(id: string) {
  return container.querySelector(`[data-issue-id-probe="${id}"]`) ?? [...container.querySelectorAll("article")]
    .find((article) => article.textContent?.includes(`PAP-${id}`)) ?? null;
}
async function startTyping(id: string, text: string) {
  const card = cardFor(id);
  expect(card, `card ${id}`).toBeTruthy();
  const option = [...card!.querySelectorAll('[role="radio"]')].find((button) => button.textContent?.includes("I'll describe it")) as HTMLButtonElement;
  await act(async () => option.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  const textarea = card!.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  await act(async () => {
    textarea.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.activeElement).toBe(textarea);
  return textarea;
}
async function fireLiveEvents(payloads: Record<string, unknown>[]) {
  for (const payload of payloads) {
    await act(async () => {
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company", payload, { userId: "reviewer", agentId: null });
    });
    await flush();
  }
  await settle();
}

describe("Inbox live refresh keeps cards in place", () => {
  it("(a) keeps the open card mounted, its text and its focus through a burst of live events", async () => {
    await renderInbox();
    const textarea = await startTyping("b", "Half-typed answer that must survive");
    for (let round = 0; round < 6; round += 1) await fireLiveEvents(BACKGROUND_EVENTS);
    expect(textarea.isConnected).toBe(true);
    expect(cardFor("b")?.querySelector("textarea")).toBe(textarea);
    expect(textarea.value).toBe("Half-typed answer that must survive");
    expect(document.activeElement).toBe(textarea);
    expect(loadingSeen).toBe(false);
  });

  it("(b) inserts a new card and removes a resolved one without remounting the others", async () => {
    await renderInbox();
    const textarea = await startTyping("b", "Still typing");
    const cardA = cardFor("a");
    expect(cardA).toBeTruthy();
    // An agent opens a new task with a card (grant + create), and card c is resolved elsewhere.
    fixture.pending = [attentionItem("d"), ...fixture.pending.filter((item) => item.subject.id !== "c")];
    fixture.interactions.set("task-d", [questionFor("d")]);
    fixture.interactions.set("task-c", [{ ...questionFor("c"), status: "answered" } as IssueThreadInteraction]);
    await fireLiveEvents([
      { action: "issue.created", entityType: "issue", entityId: "task-d", actorType: "agent", actorId: "agent-1" },
      { action: "issue_access_grant.created", entityType: "issue", entityId: "task-d", actorType: "agent", actorId: "agent-1" },
      { action: "issue.thread_interaction_created", entityType: "issue", entityId: "task-d", actorType: "agent", actorId: "agent-1" },
    ]);
    expect(cardFor("d")).toBeTruthy();
    expect(cardFor("c")).toBeNull();
    expect(cardFor("a")).toBe(cardA);
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe("Still typing");
    expect(document.activeElement).toBe(textarea);
  });

  it("(c) never shows the loading state again after the first render", async () => {
    await renderInbox();
    expect(container.textContent).not.toContain("Loading decisions");
    await fireLiveEvents(BACKGROUND_EVENTS);
    expect(loadingSeen).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps an open card when a background refresh of its question fails", async () => {
    await renderInbox();
    const textarea = await startTyping("a", "Do not drop me");
    fixture.interactionsFail = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["issues"] }); });
    await settle();
    expect(container.textContent).not.toContain("no longer available");
    expect(textarea.isConnected).toBe(true);
    expect(textarea.value).toBe("Do not drop me");
  });

  it("restores the half-typed answer when an access revocation must still reload the list", async () => {
    await renderInbox();
    await startTyping("a", "Restore me after a reload");
    await fireLiveEvents([{ action: "issue_access_grant.revoked", entityType: "issue", entityId: "task-other", actorType: "user", actorId: "admin" }]);
    await settle();
    const textarea = cardFor("a")?.querySelector("textarea") as HTMLTextAreaElement | null;
    expect(textarea?.value).toBe("Restore me after a reload");
  });
});
