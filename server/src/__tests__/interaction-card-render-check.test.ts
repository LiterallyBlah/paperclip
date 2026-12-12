import { describe, expect, it } from "vitest";
import { HttpError } from "../errors.js";
import {
  assertCardFieldsRender,
  CARD_RENDER_CHECK_CODE,
  findUnrenderableCardField,
  findUnrenderableMarkup,
} from "../services/interaction-card-render-check.js";
import { BLA_9951_HERO_DESCRIPTION, BLA_9951_HERO_DESCRIPTION_CLEAN } from "./fixtures-bla-9951-hero-card.js";

const IMAGE = "See ![desktop](/api/attachments/abc/content) here.";
const HTML = "<details><summary>More</summary>Hidden text</details>";
const PLAIN = "Pick one. Option A costs less (a < b) and links [the doc](/BLA/issues/BLA-1#document-plan).";

function questions(
  field: (text: string) => Record<string, unknown>,
  text: string,
): { kind: string; title?: unknown; summary?: unknown; payload?: unknown } {
  return { kind: "ask_user_questions", ...field(text) };
}

// Each entry: field path, how to place text there, whether images render there.
const FIELDS: Array<{ path: string; build: (text: string) => Record<string, unknown>; imagesRender: boolean }> = [
  { path: "title", build: (t) => ({ title: t, payload: {} }), imagesRender: false },
  { path: "summary", build: (t) => ({ summary: t, payload: {} }), imagesRender: false },
  {
    path: "payload.questionSet.description",
    build: (t) => ({ payload: { questionSet: { description: t, questions: [] } } }),
    imagesRender: false,
  },
  {
    path: "payload.questions[0].prompt",
    build: (t) => ({ payload: { questions: [{ id: "q", prompt: t, options: [] }] } }),
    imagesRender: false,
  },
  {
    path: "payload.questions[0].helpText",
    build: (t) => ({ payload: { questions: [{ id: "q", prompt: "Q?", helpText: t, options: [] }] } }),
    imagesRender: false,
  },
  {
    path: "payload.questions[0].options[2].label",
    build: (t) => ({ payload: { questions: [{ id: "q", prompt: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: t }] }] } }),
    imagesRender: false,
  },
  {
    path: "payload.questions[0].options[2].description",
    build: (t) => ({ payload: { questions: [{ id: "q", prompt: "Q?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C", description: t }] }] } }),
    imagesRender: false,
  },
  { path: "payload.prompt", build: (t) => ({ payload: { prompt: t } }), imagesRender: false },
  { path: "payload.detailsMarkdown", build: (t) => ({ payload: { prompt: "Approve?", detailsMarkdown: t } }), imagesRender: true },
  {
    path: "payload.options[0].description",
    build: (t) => ({ payload: { prompt: "Pick", options: [{ id: "x", label: "X", description: t }] } }),
    imagesRender: false,
  },
  {
    path: "payload.tasks[0].title",
    build: (t) => ({ payload: { tasks: [{ clientKey: "k", title: t }] } }),
    imagesRender: false,
  },
  {
    path: "payload.tasks[0].description",
    build: (t) => ({ payload: { tasks: [{ clientKey: "k", title: "T", description: t }] } }),
    imagesRender: false,
  },
  {
    path: "payload.items[0].previewMarkdown",
    build: (t) => ({ payload: { prompt: "Review", items: [{ id: "i", title: "Item", previewMarkdown: t }] } }),
    imagesRender: true,
  },
];

function rejection(input: Record<string, unknown>): HttpError {
  try {
    assertCardFieldsRender(input);
  } catch (error) {
    if (error instanceof HttpError) return error;
    throw error;
  }
  throw new Error("expected a 422");
}

describe("interaction card render check (BLA-10074)", () => {
  for (const field of FIELDS) {
    describe(field.path, () => {
      it("accepts plain Markdown prose", () => {
        expect(() => assertCardFieldsRender(questions(field.build, PLAIN))).not.toThrow();
      });

      it("rejects raw HTML with a 422 naming the field", () => {
        const error = rejection(questions(field.build, HTML));
        expect(error.status).toBe(422);
        expect(error.message).toContain(field.path);
        expect(error.message).toContain("BLA-10072");
        expect(error.details).toMatchObject({ code: CARD_RENDER_CHECK_CODE, field: field.path, markup: "html" });
      });

      if (field.imagesRender) {
        it("accepts Markdown images, which render here", () => {
          expect(() => assertCardFieldsRender(questions(field.build, IMAGE))).not.toThrow();
        });
      } else {
        it("rejects Markdown images, which do not render here", () => {
          const error = rejection(questions(field.build, IMAGE));
          expect(error.status).toBe(422);
          expect(error.message).toContain("Link the document or attachment instead");
          expect(error.details).toMatchObject({ field: field.path, markup: "image" });
        });
      }
    });
  }

  it("rejects the exact BLA-9951 hero card description and accepts it cleaned", () => {
    const card = (description: string) => ({
      kind: "ask_user_questions",
      title: "Homepage hero: which variation to take forward",
      summary: "Pick a homepage hero from the three GPT-6.3 Astra mock-ups.",
      payload: { version: 1, questionSet: { schema: "paperclip.question_set.v1", description, questions: [] } },
    });
    expect(rejection(card(BLA_9951_HERO_DESCRIPTION)).details).toMatchObject({ field: "payload.questionSet.description" });
    expect(() => assertCardFieldsRender(card(BLA_9951_HERO_DESCRIPTION_CLEAN))).not.toThrow();
  });

  it("ignores markup inside inline code and fenced code", () => {
    expect(findUnrenderableMarkup("Use `<details>` and `![alt](url)` in documents.", false)).toBeNull();
    expect(findUnrenderableMarkup("Use ``a `<br>` b`` literally.", false)).toBeNull();
    expect(findUnrenderableMarkup("Example:\n```html\n<details><summary>x</summary></details>\n![a](b)\n```\nDone.", false)).toBeNull();
    expect(findUnrenderableMarkup("~~~\n<div>\n~~~", false)).toBeNull();
    expect(findUnrenderableMarkup("`code` then <br> outside", false)).toBe("html");
  });

  it("does not trip on plain angle brackets in prose", () => {
    for (const text of ["a < b", "a<b", "c > d", "if a<b then", "x <= 5 and y >= 2", "Map<string, number>", "Reply <your name>", "-> next", "<3"]) {
      expect(findUnrenderableMarkup(text, false)).toBeNull();
    }
  });

  it("catches common HTML forms", () => {
    for (const text of ["line<br>break", "<br/>", "<img src=x>", "<div class=\"a\">x</div>", "</summary>", "<!-- hidden -->", "<DETAILS>"]) {
      expect(findUnrenderableMarkup(text, true)).toBe("html");
    }
  });

  it("catches reference-style images", () => {
    expect(findUnrenderableMarkup("![alt][ref]", false)).toBe("image");
    expect(findUnrenderableMarkup("[link](url) is fine", false)).toBeNull();
  });

  it("skips server-owned tool-action and secret-proposal metadata", () => {
    expect(findUnrenderableCardField({
      payload: { prompt: "Send?", toolAction: { arguments: { body: "<p>Hello</p>" } }, secretProposal: { note: "<b>x</b>" } },
    })).toBeNull();
  });

  it("skips a suggested task's initialPlan, which the card never shows", () => {
    const plan = "## Plan\n\n![diagram](/api/attachments/abc/content)\n\n| a | b<br>c |\n|---|---|\n";
    expect(findUnrenderableCardField({
      payload: { tasks: [{ clientKey: "k", title: "T", initialPlan: plan }] },
    })).toBeNull();
    expect(findUnrenderableCardField({
      payload: { tasks: [{ clientKey: "k", title: "T", description: "<br>", initialPlan: plan }] },
    })).toEqual({ field: "payload.tasks[0].description", markup: "html" });
  });
});
