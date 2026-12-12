import { unprocessable } from "../errors.js";

/**
 * Card text check (BLA-10074, relaxed by BLA-10075; parent BLA-10072): reject
 * card text the board cannot render, so the creating agent gets a 422 instead
 * of the board seeing a broken card.
 *
 * Current UI behaviour this mirrors (BLA-10075 card renderer):
 * - Markdown fields (`summary`, `description`, `prompt`, `helpText`,
 *   `detailsMarkdown`, `previewMarkdown`, `summaryMarkdown`) render through
 *   the shared `MarkdownBody` card surface. There, inline images load only
 *   from Paperclip's own files (`/api/attachments/{id}/content`,
 *   `/api/assets/{id}/content`), and exactly `<details>`, `</details>`,
 *   `<summary>` and `</summary>` (no attributes) become a collapsible. Any
 *   other image URL shows as a link and is never fetched; any other HTML
 *   shows as escaped text.
 * - Every other field (titles, labels, ids, ...) is plain text: no images,
 *   no HTML.
 */

export const CARD_RENDER_CHECK_CODE = "interaction_unrenderable_markup";

// Keys whose string values render as card Markdown (see the class test
// `ui/src/components/CardMarkdownClass.test.tsx`).
const MARKDOWN_FIELDS = new Set([
  "summary", "description", "prompt", "helpText", "detailsMarkdown", "previewMarkdown", "summaryMarkdown",
]);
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
const MARKDOWN_IMAGE_GLOBAL_RE = new RegExp(MARKDOWN_IMAGE_RE.source, "g");
// `(url)`, `(<url>)` or `(url "title")`.
const INLINE_IMAGE_TARGET_RE = /^\(\s*<?([^\s<>()]+)>?(?:\s+"[^"\n]*")?\s*\)$/;
// Same allowlist as the UI (`ui/src/lib/markdown-image-source.ts`).
const PAPERCLIP_IMAGE_PATH_RE = /^\/api\/(?:attachments|assets)\/[A-Za-z0-9-]+\/content$/;
// The only tags the card renderer turns into elements
// (`ui/src/lib/remark-details-blocks.ts`).
const DETAILS_TAG_RE = /<\/?(?:details|summary)\s*>/gi;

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

export type UnrenderableMarkup = "image" | "external_image" | "html";

/** True when every image in the text is an inline Paperclip attachment or asset image. */
function onlyPaperclipImages(prose: string): boolean {
  for (const match of prose.matchAll(MARKDOWN_IMAGE_GLOBAL_RE)) {
    const target = match[0].slice(match[0].indexOf("]") + 1);
    const url = INLINE_IMAGE_TARGET_RE.exec(target)?.[1];
    if (!url || !PAPERCLIP_IMAGE_PATH_RE.test(url)) return false;
  }
  return true;
}

/**
 * First markup in `text` that its field cannot render, or null.
 * `markdownField` is true for fields rendered as card Markdown.
 */
export function findUnrenderableMarkup(text: string, markdownField: boolean): UnrenderableMarkup | null {
  if (!text.includes("<") && !text.includes("![")) return null;
  let prose = stripMarkdownCode(text);
  if (markdownField) prose = prose.replace(DETAILS_TAG_RE, "");
  if (HTML_TAG_RE.test(prose) || HTML_COMMENT_RE.test(prose)) return "html";
  if (!MARKDOWN_IMAGE_RE.test(prose)) return null;
  if (!markdownField) return "image";
  return onlyPaperclipImages(prose) ? null : "external_image";
}

type Violation = { field: string; markup: UnrenderableMarkup };

function walk(value: unknown, path: string, key: string | null, out: Violation[]) {
  if (out.length) return;
  if (typeof value === "string") {
    const markup = findUnrenderableMarkup(value, key !== null && MARKDOWN_FIELDS.has(key));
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

const VIOLATION_TEXT: Record<UnrenderableMarkup, { what: string; fix: string }> = {
  image: {
    what: "images do not render in this plain-text card field",
    fix: "Put the image in a Markdown field such as the description, prompt or detailsMarkdown.",
  },
  external_image: {
    what: "cards only load images stored in Paperclip",
    fix: "Upload the image as an issue attachment and use ![alt](/api/attachments/{id}/content), or link the page instead.",
  },
  html: {
    what: "this HTML does not render in cards",
    fix: "Use plain Markdown. In Markdown fields, <details> and <summary> without attributes make a collapsible; no other HTML renders. Titles and labels take no HTML.",
  },
};

export function assertCardFieldsRender(input: { title?: unknown; summary?: unknown; payload?: unknown }) {
  const violation = findUnrenderableCardField(input);
  if (!violation) return;
  const { what, fix } = VIOLATION_TEXT[violation.markup];
  throw unprocessable(
    `${violation.field}: ${what}. ${fix}`,
    { code: CARD_RENDER_CHECK_CODE, field: violation.field, markup: violation.markup },
  );
}
