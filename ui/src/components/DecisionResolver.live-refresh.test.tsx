// @vitest-environment jsdom
// A Decisions-v1 card must keep its half-typed answer through background
// refreshes: a transient failed refetch keeps the mounted card, a definitive
// access denial removes it (and its draft), and a remount restores the draft.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Decision } from "../api/decisions";
import { ThemeProvider } from "../context/ThemeContext";
import { TooltipProvider } from "./ui/tooltip";
import { clearAllInteractionDrafts, decisionDraftKey, hasInteractionDraft } from "../lib/interaction-drafts";
import { DecisionResolver } from "./DecisionResolver";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ failure: null as null | "transient" | number }));

function openDecision(): Decision {
  return {
    id: "decision-1", companyId: "company", bundleId: null, originAgentId: "agent-1", originIssueId: "issue-origin",
    originRunId: "run-1", ruleKey: "rule", title: "Pick a follow-up", body: "Tell us what to do next.",
    options: [{ id: "comment", label: "Comment", effects: [{ type: "comment_on_issue", targetIssueId: "issue-origin", staleness: "lenient", bodyMarkdown: "ok" }] }],
    inputs: [{ id: "note", label: "Note", required: false }],
    status: "open", executionStatus: null, chosenOptionId: null, inputValues: null, decidedByUserId: null, decidedAt: null,
    expiresAt: null, idempotencyKey: null, targetSnapshots: {}, continuationPolicy: "none", metadata: {},
    createdAt: "2026-11-30T09:00:00Z", updatedAt: "2026-11-30T09:00:00Z",
  } as unknown as Decision;
}

vi.mock("../api/decisions", () => ({ decisionsApi: {
  get: async () => {
    if (fixture.failure === "transient") throw new Error("Network down");
    if (typeof fixture.failure === "number") throw Object.assign(new Error("Not found"), { status: fixture.failure });
    return { ...openDecision(), executions: [] };
  },
  list: async () => [],
} }));
vi.mock("../api/issues", () => ({ issuesApi: { get: async (id: string) => ({ id, identifier: "PAP-1", title: "Origin", status: "todo" }) } }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompany: { issuePrefix: "PAP" } }),
  useOptionalCompany: () => ({ selectedCompany: { issuePrefix: "PAP" } }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children: ReactNode; className?: string }) => <a href={to} className={className}>{children}</a>,
  useCaseHref: () => () => "#",
}));

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
beforeEach(() => {
  fixture.failure = null;
  clearAllInteractionDrafts();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); });

async function settle() { await act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); }); }
async function render(show = true) {
  await act(async () => root.render(
    <QueryClientProvider client={client}><TooltipProvider><ThemeProvider>
      {show ? <DecisionResolver companyId="company" decisionId="decision-1" /> : null}
    </ThemeProvider></TooltipProvider></QueryClientProvider>,
  ));
  await settle();
}
async function type(text: string) {
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  expect(textarea).toBeTruthy();
  await act(async () => {
    textarea.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return textarea;
}
async function refetch() {
  await act(async () => { await client.invalidateQueries({ queryKey: ["decisions", "detail", "decision-1"] }); });
  await settle();
}

describe("DecisionResolver background refreshes", () => {
  it("keeps the mounted card and its typed answer through a transient failed refetch", async () => {
    await render();
    const textarea = await type("Half-typed decision note");
    fixture.failure = "transient";
    await refetch();
    expect(container.textContent).not.toContain("no longer available");
    expect(textarea.isConnected).toBe(true);
    fixture.failure = null;
    await refetch();
    expect(container.querySelector("textarea")).toBe(textarea);
    expect(textarea.value).toBe("Half-typed decision note");
    expect(document.activeElement).toBe(textarea);
  });

  it("restores the typed answer after an unavoidable remount while the decision is open", async () => {
    await render();
    await type("Bring me back");
    await render(false);
    await render(true);
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Bring me back");
  });

  it("removes the card and its draft when a refetch says access is gone", async () => {
    await render();
    await type("Private note");
    fixture.failure = 404;
    await refetch();
    expect(container.textContent).toContain("no longer available");
    expect(container.querySelector("textarea")).toBeNull();
    expect(hasInteractionDraft(decisionDraftKey("decision-1"))).toBe(false);
  });

  it("keeps a denied decision hidden when a later refetch fails transiently", async () => {
    await render();
    await type("Private note");
    fixture.failure = 403;
    await refetch();
    expect(container.textContent).toContain("no longer available");
    fixture.failure = "transient";
    await refetch();
    expect(container.textContent).toContain("no longer available");
    expect(container.textContent).not.toContain("Pick a follow-up");
    expect(container.querySelector("textarea")).toBeNull();
    fixture.failure = null;
    await refetch();
    expect(container.textContent).toContain("Pick a follow-up");
  });
});
