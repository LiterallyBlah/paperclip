// @vitest-environment jsdom

/**
 * Class test for card Markdown (BLA-10075).
 *
 * Every interaction kind in the shared list, and every board-visible text
 * field of that kind, must render an attachment image inline, a relative link
 * and a full URL that open in a new tab, and a `<details>` collapsible, in each
 * card surface. Raw syntax (`![`, `<details>`, `<summary>`, `Image:`) fails.
 *
 * The cases are derived from `ISSUE_THREAD_INTERACTION_KINDS` and from the
 * string fields of each kind's fixtures, so a new kind or a new payload field
 * fails here until it is classified as a Markdown field (and rendered) or as
 * plain text.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ISSUE_THREAD_INTERACTION_KINDS,
  type IssueThreadInteraction,
  type IssueThreadInteractionKind,
} from "@paperclipai/shared";
import * as fixtures from "../fixtures/issueThreadInteractionFixtures";
import {
  pendingAskUserQuestionsInteraction,
  pendingRequestCheckboxConfirmationInteraction,
  pendingRequestConfirmationInteraction,
  pendingRequestItemVerdictsInteraction,
  pendingSuggestedTasksInteraction,
  pendingToolActionWriteInteraction,
} from "../fixtures/issueThreadInteractionFixtures";
import { ThemeProvider } from "../context/ThemeContext";
import { TooltipProvider } from "./ui/tooltip";
import { IssueThreadInteractionCard } from "./IssueThreadInteractionCard";
import { TaskChatCompactInteractionCard } from "./task-chat/TaskChatCompactInteractionCard";
import { CardMarkdownProvider, MarkdownBody } from "./MarkdownBody";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  useParams: () => ({}),
  useLocation: () => ({ pathname: "/", search: "", hash: "", state: null, key: "test" }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  useNavigate: () => vi.fn(),
  useCaseHref: () => () => "#",
  Link: ({ to, children, className, target, rel }: {
    to: string; children: ReactNode; className?: string; target?: string; rel?: string;
  }) => <a href={to} className={className} target={target} rel={rel}>{children}</a>,
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    get: vi.fn(() => new Promise(() => {})),
    listInteractions: vi.fn(),
    acceptInteraction: vi.fn(),
    rejectInteraction: vi.fn(),
    respondToInteraction: vi.fn(),
    cancelInteraction: vi.fn(),
    submitInteractionVerdicts: vi.fn(),
  },
}));

type Draft = IssueThreadInteraction & { payload: Record<string, any> };

interface FieldCase {
  /** Fixture key paths this case covers, e.g. `questions[].prompt`. */
  paths: string[];
  base: IssueThreadInteraction;
  set: (interaction: Draft, markdown: string) => void;
}

interface KindCoverage {
  fields: FieldCase[];
  /** Payload string fields that are identifiers, labels or enum values, not Markdown. */
  plain: string[];
  /** Why a kind has no Markdown field (server-authored, structured cards). */
  noMarkdownReason?: string;
}

const summary = (base: IssueThreadInteraction): FieldCase => ({
  paths: [],
  base,
  set: (interaction, markdown) => { interaction.summary = markdown; },
});

const TARGET_PLAIN = ["target.type", "target.issueId", "target.key", "target.revisionId", "target.label", "target.href"];
const SERVER_AUTHORED = "Server-authored structured card; renders no agent-authored Markdown text.";

/** Typed by kind, so adding a kind to the shared list fails to compile here. */
const COVERAGE: Record<IssueThreadInteractionKind, KindCoverage> = {
  suggest_tasks: {
    fields: [
      summary(pendingSuggestedTasksInteraction),
      {
        paths: ["tasks[].description"],
        base: pendingSuggestedTasksInteraction,
        set: (interaction, markdown) => { interaction.payload.tasks[0].description = markdown; },
      },
    ],
    plain: ["defaultParentId", "tasks[].clientKey", "tasks[].title", "tasks[].priority", "tasks[].assigneeAgentId",
      "tasks[].billingCode", "tasks[].labels[]", "tasks[].parentClientKey"],
  },
  ask_user_questions: {
    fields: [
      summary(pendingAskUserQuestionsInteraction),
      {
        paths: ["questionSet.description"],
        base: pendingAskUserQuestionsInteraction,
        set: (interaction, markdown) => {
          interaction.payload.questionSet = {
            schema: "paperclip.question_set.v1",
            description: markdown,
            questions: interaction.payload.questions.map((question: any) => ({
              id: question.id,
              prompt: question.prompt,
              required: question.required ?? false,
              answerMode: question.selectionMode === "multi" ? "multi_select" : "single_select",
              options: question.options,
            })),
          };
        },
      },
      {
        paths: ["questions[].prompt"],
        base: pendingAskUserQuestionsInteraction,
        set: (interaction, markdown) => { interaction.payload.questions[0].prompt = markdown; },
      },
      {
        paths: ["questions[].helpText"],
        base: pendingAskUserQuestionsInteraction,
        set: (interaction, markdown) => { interaction.payload.questions[0].helpText = markdown; },
      },
      {
        paths: ["questions[].options[].description"],
        base: pendingAskUserQuestionsInteraction,
        set: (interaction, markdown) => { interaction.payload.questions[0].options[0].description = markdown; },
      },
    ],
    plain: ["title", "submitLabel", "questions[].id", "questions[].selectionMode", "questions[].options[].id",
      "questions[].options[].label"],
  },
  request_confirmation: {
    fields: [
      summary(pendingRequestConfirmationInteraction),
      {
        paths: ["prompt"],
        base: pendingRequestConfirmationInteraction,
        set: (interaction, markdown) => { interaction.payload.prompt = markdown; },
      },
      {
        paths: ["detailsMarkdown"],
        base: pendingRequestConfirmationInteraction,
        set: (interaction, markdown) => { interaction.payload.detailsMarkdown = markdown; },
      },
      {
        paths: ["toolAction.previewMarkdown"],
        base: pendingToolActionWriteInteraction,
        set: (interaction, markdown) => { interaction.payload.toolAction.previewMarkdown = markdown; },
      },
    ],
    plain: ["acceptLabel", "rejectLabel", "rejectReasonLabel", "declineReasonPlaceholder", ...TARGET_PLAIN,
      // Tool actions, secret proposals and connection authorisations are
      // server-built from structured records: names, ids and enum values.
      "toolAction.actionRequestId", "toolAction.invocationId", "toolAction.toolName", "toolAction.toolDisplayName",
      "toolAction.connectionId", "toolAction.applicationId", "toolAction.appDisplayName", "toolAction.risk",
      "toolAction.argumentsSummaryJson", "toolAction.argumentsHash", "toolAction.expiresAt",
      "secretProposal.proposalId", "secretProposal.sourceSecretLabel", "secretProposal.configPath",
      "secretProposal.targetAgentId", "secretProposal.targetAgentName", "secretProposal.justification",
      "secretProposal.expiresAt", "secretProposal.kind", "secretProposal.bindings[].proposalId",
      "secretProposal.bindings[].configPath", "secretProposal.bindings[].targetAgentId",
      "secretProposal.bindings[].targetAgentName", "connectionAuthorization.providerName",
      "connectionAuthorization.requestingAgentName"],
  },
  request_checkbox_confirmation: {
    fields: [
      summary(pendingRequestCheckboxConfirmationInteraction),
      {
        paths: ["prompt"],
        base: pendingRequestCheckboxConfirmationInteraction,
        set: (interaction, markdown) => { interaction.payload.prompt = markdown; },
      },
      {
        paths: ["detailsMarkdown"],
        base: pendingRequestCheckboxConfirmationInteraction,
        set: (interaction, markdown) => { interaction.payload.detailsMarkdown = markdown; },
      },
      {
        paths: ["options[].description"],
        base: pendingRequestCheckboxConfirmationInteraction,
        set: (interaction, markdown) => { interaction.payload.options[0].description = markdown; },
      },
    ],
    plain: ["options[].id", "options[].label", "acceptLabel", "rejectLabel", "defaultSelectedOptionIds[]",
      "rejectReasonLabel", ...TARGET_PLAIN],
  },
  request_item_verdicts: {
    fields: [
      summary(pendingRequestItemVerdictsInteraction),
      {
        paths: ["prompt"],
        base: pendingRequestItemVerdictsInteraction,
        set: (interaction, markdown) => { interaction.payload.prompt = markdown; },
      },
      {
        paths: ["detailsMarkdown"],
        base: pendingRequestItemVerdictsInteraction,
        set: (interaction, markdown) => { interaction.payload.detailsMarkdown = markdown; },
      },
      {
        paths: ["items[].description"],
        base: pendingRequestItemVerdictsInteraction,
        set: (interaction, markdown) => { interaction.payload.items[0].description = markdown; },
      },
      {
        paths: ["items[].previewMarkdown"],
        base: pendingRequestItemVerdictsInteraction,
        set: (interaction, markdown) => { interaction.payload.items[0].previewMarkdown = markdown; },
      },
    ],
    plain: ["items[].id", "items[].label", "items[].href", "verdicts[]", "requireReasonOn[]", "reasonLabel"],
  },
  connection_intent: {
    fields: [],
    plain: ["serviceSlug", "serviceName", "requestingAgentId", "requestingAgentName", "phase", "serviceLogoUrl",
      "accessRequest.connectionId", "accessRequest.connectionName", "accessRequest.tools[].catalogEntryId",
      "accessRequest.tools[].toolName", "accessRequest.tools[].versionHash", "accessRequest.tools[].permission"],
    noMarkdownReason: "Built from a connection record; the card composes its own copy and hides the summary.",
  },
  suggest_routine: { fields: [], plain: [], noMarkdownReason: SERVER_AUTHORED },
  propose_responsibility_bar: { fields: [], plain: [], noMarkdownReason: SERVER_AUTHORED },
  propose_automation: { fields: [], plain: [], noMarkdownReason: SERVER_AUTHORED },
  propose_dashboard_changes: { fields: [], plain: [], noMarkdownReason: SERVER_AUTHORED },
};

function stringPaths(value: unknown, path: string, out: Set<string>) {
  if (typeof value === "string") out.add(path);
  else if (Array.isArray(value)) value.forEach((item) => stringPaths(item, `${path}[]`, out));
  else if (value && typeof value === "object" && !(value instanceof Date)) {
    for (const [key, item] of Object.entries(value)) stringPaths(item, path ? `${path}.${key}` : key, out);
  }
}

function fixturePayloadPaths(kind: string): Set<string> {
  const out = new Set<string>();
  for (const value of Object.values(fixtures)) {
    const interaction = value as { kind?: unknown; payload?: unknown };
    if (interaction && typeof interaction === "object" && interaction.kind === kind) stringPaths(interaction.payload, "", out);
  }
  return out;
}

function cardMarkdown(n: number) {
  return [
    `Context ${n}.`,
    "",
    `![Fixture ${n}](/api/attachments/att-${n}/content)`,
    "",
    `See [the gallery](/BLA/issues/BLA-1#document-gallery-${n}) and [the site](https://example.com/page-${n}).`,
    "",
    `<details><summary>ⓘ</summary>Detail ${n}</details>`,
  ].join("\n");
}

/**
 * Card surfaces. A field must render in at least one of them, and every
 * surface that shows the field (its text appears) must render it fully.
 */
const SURFACES = [
  ["thread card", (interaction: IssueThreadInteraction) => <IssueThreadInteractionCard interaction={interaction} />],
  ["decision dialog", (interaction: IssueThreadInteraction) => (
    <IssueThreadInteractionCard interaction={interaction} presentationVariant="coordinator-decision" />
  )],
  ["chat card", (interaction: IssueThreadInteraction) => <TaskChatCompactInteractionCard interaction={interaction} />],
] as const;

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  roots.push({ root, container });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ThemeProvider>{node}</ThemeProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

afterEach(() => {
  for (const { root, container } of roots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function expectCardMarkdown(host: HTMLElement, n: number, surface: string) {
  const image = host.querySelector<HTMLImageElement>(`img[src="/api/attachments/att-${n}/content"]`);
  expect(image, `${surface}: attachment image renders inline`).toBeTruthy();
  expect(image!.alt).toBe(`Fixture ${n}`);

  const relative = host.querySelector<HTMLAnchorElement>(`a[href="/BLA/issues/BLA-1#document-gallery-${n}"]`);
  expect(relative, `${surface}: relative link renders`).toBeTruthy();
  expect(relative!.target).toBe("_blank");

  const full = host.querySelector<HTMLAnchorElement>(`a[href="https://example.com/page-${n}"]`);
  expect(full, `${surface}: full URL renders`).toBeTruthy();
  expect(full!.target).toBe("_blank");
  expect(full!.rel.split(/\s+/)).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));

  const details = [...host.querySelectorAll("details")].filter((element) => element.textContent?.includes(`Detail ${n}`)).pop();
  expect(details, `${surface}: details block renders as a collapsible`).toBeTruthy();
  expect(details!.querySelector("summary")?.textContent).toBe("ⓘ");

  const text = host.textContent ?? "";
  for (const raw of ["![", "<details>", "<summary>", "</details>", "Image:"]) {
    expect(text, `${surface}: raw syntax ${raw}`).not.toContain(raw);
  }
}

describe("card Markdown class test", () => {
  it("covers every interaction kind in the shared list", () => {
    expect(Object.keys(COVERAGE).sort()).toEqual([...ISSUE_THREAD_INTERACTION_KINDS].sort());
    for (const kind of ISSUE_THREAD_INTERACTION_KINDS) {
      const coverage = COVERAGE[kind];
      expect(coverage.fields.length > 0 || Boolean(coverage.noMarkdownReason), kind).toBe(true);
    }
  });

  it.each([...ISSUE_THREAD_INTERACTION_KINDS])("classifies every %s payload text field", (kind) => {
    const coverage = COVERAGE[kind];
    const classified = new Set([...coverage.plain, ...coverage.fields.flatMap((field) => field.paths)]);
    const unclassified = [...fixturePayloadPaths(kind)].filter((path) => !classified.has(path));
    expect(unclassified, `new ${kind} fields must be rendered as card Markdown or listed as plain`).toEqual([]);
  });

  let counter = 0;
  const cases = ISSUE_THREAD_INTERACTION_KINDS.flatMap((kind) =>
    COVERAGE[kind].fields.map((field) => ({ name: `${kind} ${field.paths[0] ?? "summary"}`, field, n: ++counter })));

  it.each(cases)("renders $name in every card surface that shows it", ({ field, n }) => {
    const shownIn: string[] = [];
    for (const [surface, render] of SURFACES) {
      const interaction = structuredClone(field.base) as Draft;
      field.set(interaction, cardMarkdown(n));
      const host = mount(render(interaction));
      if (!host.textContent?.includes(`Context ${n}.`)) continue;
      shownIn.push(surface);
      expectCardMarkdown(host, n, surface);
    }
    expect(shownIn.length, "the field is visible in at least one card surface").toBeGreaterThan(0);
  });
});

describe("card Markdown sanitiser", () => {
  const HOSTILE = [
    "Before <script>window.__cardProbe = true</script> after",
    "",
    '<img src="x" onerror="window.__cardProbe = true">',
    "",
    '<iframe src="https://example.com/frame"></iframe>',
    "",
    '<details open ontoggle="window.__cardProbe = true"><summary>attr</summary>kept as text</details>',
    "",
    "[script link](javascript:window.__cardProbe=true) and [data link](data:text/html;base64,PHNjcmlwdD4=)",
    "",
    "![tracker](https://tracker.example/pixel.png) ![data image](data:image/png;base64,AAAA)",
    "",
    "![traversal](/api/attachments/../issues/secret) ![other path](/api/issues/BLA-1)",
  ].join("\n");

  it("keeps script, event handlers, iframes, javascript: links and foreign images inert", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider><CardMarkdownProvider><MarkdownBody>{HOSTILE}</MarkdownBody></CardMarkdownProvider></ThemeProvider>,
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<iframe/i);
    const parsed = document.createElement("div");
    parsed.innerHTML = html;
    const handlers = [...parsed.querySelectorAll("*")].flatMap((element) =>
      [...element.attributes].filter((attribute) => /^on/i.test(attribute.name)).map((attribute) => attribute.name));
    expect(handlers).toEqual([]);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('href="data:');
    // Only Paperclip attachment paths load as images; nothing here does.
    expect(html).not.toMatch(/<img/i);
    // A details tag with attributes stays escaped text, never an element.
    expect(html).not.toMatch(/<details[^>]*open/i);
    expect(html).toContain("&lt;details open");
    // Foreign images become links that are never fetched.
    expect(html).toContain('href="https://tracker.example/pixel.png"');
    expect((window as { __cardProbe?: boolean }).__cardProbe).toBeUndefined();
  });

  it("renders <details> in documents too, without any other raw HTML", () => {
    const html = renderToStaticMarkup(
      <ThemeProvider>
        <MarkdownBody>{"<details>\n<summary>More</summary>\n\nSome **bold** text <b>not bold</b>\n\n</details>"}</MarkdownBody>
      </ThemeProvider>,
    );
    expect(html).toMatch(/<details class="paperclip-markdown-details"><summary class="paperclip-markdown-summary">More<\/summary>/);
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("&lt;b&gt;not bold&lt;/b&gt;");
  });
});
