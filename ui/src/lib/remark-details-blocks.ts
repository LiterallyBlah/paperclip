/**
 * Collapsible `<details>`/`<summary>` blocks in Markdown, without enabling raw
 * HTML (BLA-10075).
 *
 * The shared renderer shows raw HTML as literal text. Agents write the ⓘ
 * pattern `<details><summary>ⓘ</summary>…</details>` in documents and cards,
 * so this transform recognises exactly four tags, `<details>`, `</details>`,
 * `<summary>` and `</summary>`, with no attributes, and turns them into real
 * elements. Markdown between the tags (separated by blank lines, as on GitHub)
 * stays Markdown. Every other tag, and any tag with attributes, is left as raw
 * HTML, which the renderer shows as escaped text.
 */

type MdastNode = {
  type?: string;
  value?: string;
  children?: MdastNode[];
  data?: Record<string, unknown>;
};

const DETAILS_TAG = /<(\/?)(details|summary)\s*>/gi;
const HAS_DETAILS_TAG = /<\/?(?:details|summary)\s*>/i;

type Token = { tag: "details" | "summary"; closing: boolean };

function isToken(item: MdastNode | Token): item is Token {
  return "tag" in item;
}

function splitHtml(value: string): Array<MdastNode | Token> {
  const out: Array<MdastNode | Token> = [];
  let last = 0;
  for (const match of value.matchAll(DETAILS_TAG)) {
    const start = match.index ?? 0;
    const text = value.slice(last, start);
    if (text.trim()) out.push({ type: "text", value: text.trim() });
    out.push({ tag: match[2]!.toLowerCase() as Token["tag"], closing: match[1] === "/" });
    last = start + match[0].length;
  }
  const rest = value.slice(last);
  if (rest.trim()) out.push({ type: "text", value: rest.trim() });
  return out;
}

function element(type: "paperclipDetails" | "paperclipSummary"): MdastNode {
  return type === "paperclipDetails"
    ? { type, children: [], data: { hName: "details", hProperties: { className: ["paperclip-markdown-details"] } } }
    : { type, children: [], data: { hName: "summary", hProperties: { className: ["paperclip-markdown-summary"] } } };
}

function tokenText(token: Token): MdastNode {
  return { type: "text", value: `<${token.closing ? "/" : ""}${token.tag}>` };
}

function transformChildren(parent: MdastNode) {
  const children = parent.children;
  if (!children?.length) return;
  for (const child of children) transformChildren(child);
  if (!children.some((child) => child.type === "html" && HAS_DETAILS_TAG.test(child.value ?? ""))) return;

  const items = children.flatMap((child) =>
    child.type === "html" && HAS_DETAILS_TAG.test(child.value ?? "") ? splitHtml(child.value ?? "") : [child]);
  const root: MdastNode = { children: [] };
  const stack: MdastNode[] = [root];
  const top = () => stack[stack.length - 1]!;

  for (const item of items) {
    if (!isToken(item)) {
      top().children!.push(item);
      continue;
    }
    const current = top();
    if (item.tag === "details" && !item.closing) {
      // A details block inside a summary is not valid; close the summary first.
      if (current.type === "paperclipSummary") stack.pop();
      const details = element("paperclipDetails");
      top().children!.push(details);
      stack.push(details);
    } else if (item.tag === "summary" && !item.closing) {
      const hasSummary = current.children!.some((child) => child.type === "paperclipSummary");
      if (current.type === "paperclipDetails" && !hasSummary) {
        const summary = element("paperclipSummary");
        current.children!.push(summary);
        stack.push(summary);
      } else {
        current.children!.push(tokenText(item));
      }
    } else if (item.tag === "summary") {
      if (current.type === "paperclipSummary") stack.pop();
      else current.children!.push(tokenText(item));
    } else {
      if (current.type === "paperclipSummary") stack.pop();
      if (top().type === "paperclipDetails") stack.pop();
      else top().children!.push(tokenText(item));
    }
  }
  // Unclosed blocks close at the end of their parent, as browsers do.
  parent.children = root.children;
}

export function remarkDetailsBlocks() {
  return (tree: MdastNode) => {
    transformChildren(tree);
  };
}
