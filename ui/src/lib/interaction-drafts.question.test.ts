// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import { clearAllInteractionDrafts, clearInteractionDrafts, hasInteractionDraft, interactionDraftIds } from "./interaction-drafts";
import { interactionQuestionDraftKey } from "./question-draft";

const card = (id: string) => ({ id, companyId: "company-1", payload: {} }) as unknown as AskUserQuestionsInteraction;
const saved = JSON.stringify({ page: 0, answers: { q: { customText: "half typed" } }, customActive: { q: true } });

afterEach(() => { clearAllInteractionDrafts(); localStorage.clear(); });

it("lists and clears a saved question draft by interaction id, leaving other cards alone", () => {
  const first = interactionQuestionDraftKey(card("one"), "user-1")!;
  const second = interactionQuestionDraftKey(card("two"), "user-1")!;
  localStorage.setItem(first, saved);
  localStorage.setItem(second, saved);
  expect(interactionDraftIds().sort()).toEqual(["one", "two"]);

  clearInteractionDrafts("one");

  expect(localStorage.getItem(first)).toBeNull();
  expect(localStorage.getItem(second)).not.toBeNull();
  expect(hasInteractionDraft("one")).toBe(false);
  expect(hasInteractionDraft("two")).toBe(true);
});
