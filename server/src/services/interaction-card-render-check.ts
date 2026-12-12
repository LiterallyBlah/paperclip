import { unprocessable } from "../errors.js";

/**
 * Interim stopgap (BLA-10074, parent BLA-10072): reject card text that the
 * board cannot render, so the creating agent gets a 422 instead of the board
 * seeing a broken card.
 *
 * Current UI behaviour this mirrors:
 * - No card field renders raw HTML; `<details>` etc. show as literal text.
 * - Only markdown "body" fields (`detailsMarkdown`, `previewMarkdown`,
 *   `summaryMarkdown`) render images (`MarkdownBody` default `mediaMode`).
 *   Every other text field (title, summary, prompts, question-set
 *   description, option labels/descriptions, help text, suggested-task text,
 *   ...) is plain text or `mediaMode="reference"`, which shows images as
 *   "Image: alt (...)".
 *
 * Remove or relax once the renderer slice of BLA-10072 is live.
 */

export const CARD_RENDER_CHECK_CODE = "interaction_unrenderable_markup";

const MEDIA_RENDERING_FIELDS = new Set(["detailsMarkdown", "previewMarkdown", "summaryMarkdown"]);
// Server-owned payload metadata (the create route refuses it from callers).
// Tool arguments may legitimately carry HTML, e.g. an email body.
const SERVER_OWNED_FIELDS = new Set(["toolAction", "secretProposal"]);
// Caller text the card never shows. A suggested task's `initialPlan` becomes
// the created task's Plan document on accept, and documents render images.
const NOT_SHOWN_ON_CARD = new Set(["initialPlan"]);

const HTML_ELEMENTS = [
  "a", "abbr", "address", "article", "aside", "audio", "b", "blockquote", "body", "br", "button",
  "caption", "center", "cite", "code", "col", "colgroup", "dd", "del", "details", "dfn", "dialog",
  "div", "dl", "dt", "em", "embed", "fieldset", "figcaption", "figure", "font", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hr", "html", "i", "iframe", "img", "input",
  "ins", "kbd", "label", "li", "link", "main", "mark", "meta", "nav", "object", "ol", "p", "picture",
  "pre", "q", "s", "samp", "script", "section", "select", "small", "source", "span", "strike",
  "strong", "style", "sub", "summary", "sup", "svg", "table", "tbody", "td", "textarea", "tfoot",
  "th", "thead", "tr", "u", "ul", "var", "video", "wbr",
];

// A real tag: `<name>`, `<name attr…>`, `<name/>` or `</name>`. `a < b`,
// `<placeholder>` and generics such as `Map<string>` do not match.
const HTML_TAG_RE = new RegExp(`</?(?:${HTML_ELEMENTS.join("|")})(?:\\s[^<>]*)?/?>`, "i");
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/;
// Inline `![alt](url)` and reference-style `![alt][ref]` images.
const MARKDOWN_IMAGE_RE = /!\[[^\]\n]*\](?:\([^)\n]*\)|\[[^\]\n]*\])/;

/** Remove fenced code blocks and inline code spans; their content renders literally. */
export function stripMarkdownCode(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (match && match[1][0] === fence[0] && match[1].length >= fence.length && line.trim() === match[1]) fence = null;
      kept.push("");
      continue;
    }
    if (match) {
      fence = match[1];
      kept.push("");
      continue;
    }
    kept.push(line);
  }
  // Inline code spans: a run of N backticks closed by the same-length run.
  return kept.join("\n").replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, "");
}

export type UnrenderableMarkup = "image" | "html";

export function findUnrenderableMarkup(text: string, allowImages: boolean): UnrenderableMarkup | null {
  if (!text.includes("<") && !text.includes("![")) return null;
  const prose = stripMarkdownCode(text);
  if (HTML_TAG_RE.test(prose) || HTML_COMMENT_RE.test(prose)) return "html";
  if (!allowImages && MARKDOWN_IMAGE_RE.test(prose)) return "image";
  return null;
}

type Violation = { field: string; markup: UnrenderableMarkup };

function walk(value: unknown, path: string, key: string | null, out: Violation[]) {
  if (out.length) return;
  if (typeof value === "string") {
    const markup = findUnrenderableMarkup(value, key !== null && MEDIA_RENDERING_FIELDS.has(key));
    if (markup) out.push({ field: path, markup });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, `${path}[${index}]`, key, out));
    return;
  }
  if (value && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      if (SERVER_OWNED_FIELDS.has(childKey) || NOT_SHOWN_ON_CARD.has(childKey)) continue;
      walk(child, path ? `${path}.${childKey}` : childKey, childKey, out);
    }
  }
}

/** First field holding markup the card cannot render, or null. */
export function findUnrenderableCardField(input: {
  title?: unknown;
  summary?: unknown;
  payload?: unknown;
}): Violation | null {
  const out: Violation[] = [];
  walk({ title: input.title, summary: input.summary, payload: input.payload }, "", null, out);
  return out[0] ?? null;
}

export function assertCardFieldsRender(input: { title?: unknown; summary?: unknown; payload?: unknown }) {
  const violation = findUnrenderableCardField(input);
  if (!violation) return;
  const what = violation.markup === "image"
    ? "Markdown images do not render in this card field"
    : "HTML does not render in cards";
  const fix = violation.markup === "image"
    ? "Link the document or attachment instead, or use a confirmation card and put the images in its detailsMarkdown."
    : "Use plain Markdown, and link a document for long or folded content.";
  throw unprocessable(
    `${violation.field}: ${what} yet (BLA-10072). ${fix}`,
    { code: CARD_RENDER_CHECK_CODE, field: violation.field, markup: violation.markup },
  );
}
