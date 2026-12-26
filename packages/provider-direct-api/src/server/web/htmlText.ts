import { Parser, type DefaultTreeAdapterTypes } from "parse5";

export type HtmlNode = DefaultTreeAdapterTypes.Node;
export type HtmlElement = DefaultTreeAdapterTypes.Element;

export interface ParsedHtmlDocument {
  readonly document: DefaultTreeAdapterTypes.Document;
  readonly complete: boolean;
}

const MAX_RENDER_DEPTH = 80;
const MAX_LIST_INDENT = 20;
const MAX_RENDER_CHARS = 4_000_000;
const PARSE_CHUNK_CHARS = 4_096;
const PARSE_BUDGET_MS = 1_000;
const TOTAL_BUDGET_MS = 1_500;
const MAX_ATTRIBUTE_MATCH_CHARS = 64;
const MAX_CLASS_TOKEN_CHARS = 1_024;
const BUDGET_CHECK_MASK = 255;

const DROPPED_ROLES: ReadonlySet<string> = new Set([
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "search",
  "menu",
  "menubar",
  "toolbar",
]);

const DROPPED_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "iframe",
  "nav",
  "footer",
  "aside",
  "input",
  "select",
  "textarea",
  "button",
  "option",
  "optgroup",
  "datalist",
  "progress",
  "meter",
  "head",
  "title",
  "meta",
  "link",
]);

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "blockquote",
  "figure",
  "figcaption",
  "details",
  "summary",
  "dl",
  "dt",
  "dd",
  "address",
]);

const HEADING_TAGS: ReadonlySet<string> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

export const quoteNotices = (text: string): string =>
  text.replaceAll("[KCode notice", "[quoted KCode notice");

export const parseHtmlDocument = (
  html: string,
  budgetMs: number = PARSE_BUDGET_MS,
): ParsedHtmlDocument => {
  const parser = new Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>();
  const startedAt = performance.now();
  let index = 0;
  let complete = false;
  while (true) {
    let end = Math.min(html.length, index + PARSE_CHUNK_CHARS);
    if (end < html.length) {
      const code = html.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    const isLast = end >= html.length;
    parser.tokenizer.write(html.slice(index, end), isLast);
    index = end;
    if (isLast) {
      complete = true;
      break;
    }
    if (performance.now() - startedAt >= budgetMs) break;
  }
  return { document: parser.document, complete };
};

export interface RenderBudget {
  used: number;
  exhausted: boolean;
  deadline: number;
  visits: number;
}

export const makeRenderBudget = (
  budgetMs: number = TOTAL_BUDGET_MS,
  startedAt: number = performance.now(),
): RenderBudget => ({
  used: 0,
  exhausted: false,
  deadline: startedAt + budgetMs,
  visits: 0,
});

export const checkBudget = (budget: RenderBudget): boolean => {
  if (budget.exhausted) return false;
  if ((budget.visits++ & BUDGET_CHECK_MASK) === 0 && performance.now() >= budget.deadline) {
    budget.exhausted = true;
  }
  return !budget.exhausted;
};

export const attributeOf = (element: HtmlElement, name: string): string | undefined =>
  element.attrs.find((attribute) => attribute.name === name)?.value;

export const classTokensOf = (element: HtmlElement): ReadonlyArray<string> => {
  const value = attributeOf(element, "class");
  if (value === undefined) return [];
  const head = value.length > MAX_CLASS_TOKEN_CHARS ? value.slice(0, MAX_CLASS_TOKEN_CHARS) : value;
  return head.split(/\s+/u).filter((token) => token.length > 0);
};

const normalizedAttributeOf = (element: HtmlElement, name: string): string | undefined => {
  const value = attributeOf(element, name);
  if (value === undefined || value.length > MAX_ATTRIBUTE_MATCH_CHARS) return undefined;
  return value.trim().toLowerCase();
};

const isDroppedElement = (element: HtmlElement): boolean => {
  if (DROPPED_TAGS.has(element.tagName.toLowerCase())) return true;
  if (element.attrs.some((attribute) => attribute.name === "hidden")) return true;
  if (normalizedAttributeOf(element, "aria-hidden") === "true") return true;
  const role = normalizedAttributeOf(element, "role");
  return role !== undefined && DROPPED_ROLES.has(role);
};

const childrenOf = (node: HtmlNode): ReadonlyArray<HtmlNode> =>
  "childNodes" in node ? node.childNodes : [];

export const findElements = (
  root: HtmlNode,
  predicate: (element: HtmlElement) => boolean,
  budget: RenderBudget = makeRenderBudget(),
): ReadonlyArray<HtmlElement> => {
  const found: Array<HtmlElement> = [];
  const stack: Array<HtmlNode> = [...childrenOf(root)].reverse();
  while (stack.length > 0 && checkBudget(budget)) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") continue;
    if (!("tagName" in node)) {
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const element = node as HtmlElement;
    if (predicate(element)) found.push(element);
    const children = childrenOf(element);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return found;
};

export const textContentOf = (
  node: HtmlNode,
  budget: RenderBudget = makeRenderBudget(),
): string => {
  const pieces: Array<string> = [];
  const stack: Array<HtmlNode> = [node];
  while (stack.length > 0 && checkBudget(budget)) {
    const current = stack.pop()!;
    if (current.nodeName === "#text") {
      pieces.push(("value" in current ? current.value : "") as string);
      continue;
    }
    const children = childrenOf(current);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return pieces.join("");
};

const collapseWhitespace = (value: string): string => value.replace(/\s+/gu, " ").trim();

const isWhitespaceCode = (code: number): boolean => {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13);
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
};

const collapseNewlines = (value: string): string => {
  const parts: Array<string> = [];
  let index = 0;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    let end = index + 1;
    if (!isWhitespaceCode(code)) {
      while (end < value.length && !isWhitespaceCode(value.charCodeAt(end))) end += 1;
      parts.push(value.slice(index, end));
    } else {
      let hasNewline = code === 10;
      while (end < value.length && isWhitespaceCode(value.charCodeAt(end))) {
        if (value.charCodeAt(end) === 10) hasNewline = true;
        end += 1;
      }
      parts.push(hasNewline ? " " : value.slice(index, end));
    }
    index = end;
  }
  return parts.join("");
};

const trimLineEnd = (line: string): string => {
  let end = line.length;
  while (end > 0) {
    const code = line.charCodeAt(end - 1);
    if (code !== 32 && code !== 9) break;
    end -= 1;
  }
  return end === line.length ? line : line.slice(0, end);
};

const trimNewlines = (value: string): string => {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 10) start += 1;
  let end = value.length;
  while (end > start && value.charCodeAt(end - 1) === 10) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
};

const sliceBeforeSurrogate = (value: string, end: number): string => {
  let cut = Math.min(value.length, end);
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return value.slice(0, cut);
};

class Writer {
  private readonly parts: Array<string> = [];
  private readonly budget: RenderBudget;
  private trailingNewlines = 0;
  private endsWithSpace = false;

  constructor(budget: RenderBudget) {
    this.budget = budget;
  }

  private append(value: string): void {
    if (value.length === 0 || this.budget.exhausted) return;
    const remaining = MAX_RENDER_CHARS - this.budget.used;
    if (remaining <= 0) {
      this.budget.exhausted = true;
      return;
    }
    let part = value;
    if (part.length > remaining) {
      part = sliceBeforeSurrogate(part, remaining);
      this.budget.exhausted = true;
    }
    if (part.length === 0) return;
    this.budget.used += part.length;
    this.parts.push(part);
    let newlineCount = 0;
    for (let index = part.length - 1; index >= 0 && part[index] === "\n"; index -= 1) {
      newlineCount += 1;
    }
    if (newlineCount === part.length) {
      this.trailingNewlines = Math.min(2, this.trailingNewlines + newlineCount);
    } else {
      this.trailingNewlines = Math.min(2, newlineCount);
    }
    this.endsWithSpace = part.endsWith(" ") || part.endsWith("\t");
  }

  private space(): void {
    if (this.parts.length === 0 || this.trailingNewlines > 0 || this.endsWithSpace) return;
    this.append(" ");
  }

  text(raw: string): void {
    if (this.budget.exhausted) return;
    const collapsed = raw.replace(/[\s\u00a0]+/gu, " ");
    if (collapsed.length === 0) return;
    if (collapsed.startsWith(" ")) this.space();
    const core = collapsed.trim();
    if (core.length > 0) this.append(core);
    if (collapsed.endsWith(" ")) this.space();
  }

  raw(value: string): void {
    this.append(value);
  }

  newlines(count: number): void {
    if (this.parts.length === 0) return;
    const missing = count - this.trailingNewlines;
    if (missing > 0) this.append("\n".repeat(missing));
  }

  finish(): string {
    const lines = this.parts.join("").replace(/\r\n?/gu, "\n").split("\n").map(trimLineEnd);
    const result: Array<string> = [];
    let blank = false;
    for (const line of lines) {
      if (line.length === 0) {
        if (result.length > 0 && !blank) {
          result.push("");
          blank = true;
        }
        continue;
      }
      result.push(line);
      blank = false;
    }
    while (result.length > 0 && result[result.length - 1] === "") result.pop();
    return result.join("\n");
  }
}

interface RenderContext {
  readonly baseUrl: string;
  readonly budget: RenderBudget;
}

const collectPreText = (element: HtmlElement, budget: RenderBudget): string => {
  const pieces: Array<string> = [];
  const stack: Array<HtmlNode> = [...childrenOf(element)].reverse();
  while (stack.length > 0 && checkBudget(budget)) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") {
      pieces.push(("value" in node ? node.value : "") as string);
      continue;
    }
    if (!("tagName" in node)) {
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const child = node as HtmlElement;
    if (isDroppedElement(child)) continue;
    if (child.tagName.toLowerCase() === "br") {
      pieces.push("\n");
      continue;
    }
    const children = childrenOf(child);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return pieces.join("");
};

const collectInlineCode = (element: HtmlElement, budget: RenderBudget): string =>
  collapseWhitespace(collectPreText(element, budget));

const renderChildren = (
  parent: HtmlNode,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return;
  for (const child of childrenOf(parent)) {
    if (!checkBudget(context.budget)) return;
    renderNode(child, writer, context, depth, indent);
  }
};

const captureInline = (
  parent: HtmlNode,
  context: RenderContext,
  depth: number,
  indent: number,
): string => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return "";
  const writer = new Writer(context.budget);
  renderChildren(parent, writer, context, depth + 1, indent);
  return collapseNewlines(writer.finish()).trim();
};

const listItemPrefix = (indent: number, ordered: boolean, index: number): string =>
  `${"  ".repeat(Math.min(indent, MAX_LIST_INDENT))}${ordered ? `${index}.` : "-"} `;

const renderListItem = (
  item: HtmlElement,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
  ordered: boolean,
  index: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return;
  writer.newlines(1);
  writer.raw(listItemPrefix(indent, ordered, index));
  const childIndent = indent + 1;
  for (const child of childrenOf(item)) {
    if (!checkBudget(context.budget)) return;
    if (child.nodeName === "#text") {
      renderNode(child, writer, context, depth + 1, childIndent);
      continue;
    }
    if (!("tagName" in child)) {
      renderChildren(child, writer, context, depth + 1, childIndent);
      continue;
    }
    const childElement = child as HtmlElement;
    if (isDroppedElement(childElement)) continue;
    const tag = childElement.tagName.toLowerCase();
    if (tag === "ul" || tag === "ol") {
      writer.newlines(1);
      renderList(childElement, writer, context, depth + 1, childIndent);
      continue;
    }
    if (BLOCK_TAGS.has(tag)) {
      renderChildren(childElement, writer, context, depth + 1, childIndent);
      writer.newlines(1);
      continue;
    }
    renderNode(childElement, writer, context, depth + 1, childIndent);
  }
};

const renderList = (
  list: HtmlElement,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return;
  const ordered = list.tagName.toLowerCase() === "ol";
  let index = 1;
  for (const child of childrenOf(list)) {
    if (!checkBudget(context.budget)) return;
    if (child.nodeName === "#text") continue;
    if (!("tagName" in child)) continue;
    const childElement = child as HtmlElement;
    if (isDroppedElement(childElement)) continue;
    const tag = childElement.tagName.toLowerCase();
    if (tag === "li") {
      renderListItem(childElement, writer, context, depth + 1, indent, ordered, index);
      index += 1;
    } else if (tag === "ul" || tag === "ol") {
      writer.newlines(1);
      renderList(childElement, writer, context, depth + 1, indent + 1);
    } else {
      renderNode(childElement, writer, context, depth + 1, indent);
    }
  }
  if (indent === 0) writer.newlines(2);
};

const collectTableRows = (table: HtmlElement, budget: RenderBudget): ReadonlyArray<HtmlElement> => {
  const rows: Array<HtmlElement> = [];
  const stack: Array<HtmlNode> = [...childrenOf(table)].reverse();
  while (stack.length > 0 && checkBudget(budget)) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") continue;
    if (!("tagName" in node)) {
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const element = node as HtmlElement;
    if (isDroppedElement(element)) continue;
    const tag = element.tagName.toLowerCase();
    if (tag === "tr") {
      rows.push(element);
      continue;
    }
    if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
      const children = childrenOf(element);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
    }
  }
  return rows;
};

const renderTable = (
  table: HtmlElement,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return;
  const rows = collectTableRows(table, context.budget);
  if (rows.length === 0) return;
  writer.newlines(2);
  let columnCount = 0;
  let first = true;
  for (const row of rows) {
    if (!checkBudget(context.budget)) return;
    const cells: Array<string> = [];
    for (const child of childrenOf(row)) {
      if (!checkBudget(context.budget)) return;
      if (child.nodeName === "#text" || !("tagName" in child)) continue;
      const cell = child as HtmlElement;
      const tag = cell.tagName.toLowerCase();
      if (tag !== "th" && tag !== "td") continue;
      if (isDroppedElement(cell)) continue;
      const content = captureInline(cell, context, depth, indent).replaceAll("|", "\\|");
      cells.push(content);
    }
    if (cells.length === 0) continue;
    columnCount = Math.max(columnCount, cells.length);
    writer.newlines(1);
    writer.raw(`| ${cells.join(" | ")} |`);
    if (first) {
      writer.newlines(1);
      writer.raw(`| ${Array.from({ length: cells.length }, () => "---").join(" | ")} |`);
      first = false;
    }
  }
  if (columnCount > 0) writer.newlines(2);
};

const renderLink = (
  element: HtmlElement,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget)) return;
  const href = attributeOf(element, "href")?.trim() ?? "";
  if (href.length === 0 || href.startsWith("#")) {
    renderChildren(element, writer, context, depth + 1, indent);
    return;
  }
  let resolved: URL;
  try {
    resolved = new URL(href, context.baseUrl);
  } catch {
    renderChildren(element, writer, context, depth + 1, indent);
    return;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    renderChildren(element, writer, context, depth + 1, indent);
    return;
  }
  const label = captureInline(element, context, depth, indent);
  if (label.length === 0) return;
  writer.text(`[${label}](${resolved.href})`);
};

const renderElement = (
  element: HtmlElement,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (depth > MAX_RENDER_DEPTH || !checkBudget(context.budget) || isDroppedElement(element)) {
    return;
  }
  const tag = element.tagName.toLowerCase();

  if (HEADING_TAGS.has(tag)) {
    const level = Number(tag.slice(1));
    writer.newlines(2);
    writer.raw(`${"#".repeat(level)} `);
    renderChildren(element, writer, context, depth + 1, indent);
    writer.newlines(2);
    return;
  }
  if (tag === "br") {
    writer.newlines(1);
    return;
  }
  if (tag === "hr") {
    writer.newlines(2);
    writer.raw("---");
    writer.newlines(2);
    return;
  }
  if (tag === "pre") {
    const code = trimNewlines(collectPreText(element, context.budget));
    let backtickRun = 0;
    let currentRun = 0;
    for (let index = 0; index < code.length; index += 1) {
      if (code.charCodeAt(index) === 96) {
        currentRun += 1;
        if (currentRun > backtickRun) backtickRun = currentRun;
      } else {
        currentRun = 0;
      }
    }
    const fence = "`".repeat(Math.max(3, backtickRun + 1));
    writer.newlines(2);
    writer.raw(`${fence}\n${code}\n${fence}`);
    writer.newlines(2);
    return;
  }
  if (tag === "code") {
    const code = collectInlineCode(element, context.budget);
    if (code.length > 0) {
      const fence = code.includes("`") ? "``" : "`";
      const padding = code.includes("`") ? " " : "";
      writer.text(`${fence}${padding}${code}${padding}${fence}`);
    }
    return;
  }
  if (tag === "a") {
    renderLink(element, writer, context, depth, indent);
    return;
  }
  if (tag === "img") {
    const alt = attributeOf(element, "alt")?.trim() ?? "";
    if (alt.length > 0) writer.text(`[image: ${alt}]`);
    return;
  }
  if (tag === "ul" || tag === "ol") {
    writer.newlines(2);
    renderList(element, writer, context, depth, indent);
    return;
  }
  if (tag === "table") {
    renderTable(element, writer, context, depth, indent);
    return;
  }
  if (BLOCK_TAGS.has(tag)) {
    writer.newlines(2);
    renderChildren(element, writer, context, depth + 1, indent);
    writer.newlines(2);
    return;
  }
  renderChildren(element, writer, context, depth + 1, indent);
};

const renderNode = (
  node: HtmlNode,
  writer: Writer,
  context: RenderContext,
  depth: number,
  indent: number,
): void => {
  if (!checkBudget(context.budget)) return;
  if (node.nodeName === "#text") {
    writer.text("value" in node ? node.value : "");
    return;
  }
  if (node.nodeName === "#comment" || !("tagName" in node)) return;
  renderElement(node as HtmlElement, writer, context, depth, indent);
};

const findBody = (
  document: DefaultTreeAdapterTypes.Document,
  budget: RenderBudget,
): HtmlElement | undefined => {
  const stack: Array<HtmlNode> = [...document.childNodes].reverse();
  while (stack.length > 0 && checkBudget(budget)) {
    const node = stack.pop()!;
    if (!("tagName" in node)) {
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const element = node as HtmlElement;
    if (element.tagName.toLowerCase() === "body") return element;
    const children = childrenOf(element);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return undefined;
};

interface TextLengthCandidate {
  readonly element: HtmlElement;
  length: number;
}

interface TextLengthLeave {
  readonly candidate: TextLengthCandidate;
  readonly start: number;
}

const computeTextLengths = (
  root: HtmlElement,
  budget: RenderBudget,
): { readonly total: number; readonly candidates: ReadonlyArray<TextLengthCandidate> } => {
  const candidates: Array<TextLengthCandidate> = [];
  let total = 0;
  const stack: Array<HtmlNode | TextLengthLeave> = [root];
  while (stack.length > 0 && checkBudget(budget)) {
    const frame = stack.pop()!;
    if (!("nodeName" in frame)) {
      frame.candidate.length = total - frame.start;
      continue;
    }
    if (frame.nodeName === "#text") {
      total += "value" in frame ? frame.value.length : 0;
      continue;
    }
    if (!("tagName" in frame)) {
      const children = childrenOf(frame);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const element = frame as HtmlElement;
    if (isDroppedElement(element)) continue;
    const tag = element.tagName.toLowerCase();
    if (tag === "main" || tag === "article" || normalizedAttributeOf(element, "role") === "main") {
      const candidate: TextLengthCandidate = { element, length: 0 };
      candidates.push(candidate);
      stack.push({ candidate, start: total });
    }
    const children = childrenOf(element);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return { total, candidates };
};

const extractTitle = (
  document: DefaultTreeAdapterTypes.Document,
  budget: RenderBudget,
): string | undefined => {
  const stack: Array<HtmlNode> = [];
  for (let index = document.childNodes.length - 1; index >= 0; index -= 1) {
    stack.push(document.childNodes[index]!);
  }
  while (stack.length > 0 && checkBudget(budget)) {
    const node = stack.pop()!;
    if (!("tagName" in node)) {
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index]!);
      }
      continue;
    }
    const element = node as HtmlElement;
    if (element.tagName.toLowerCase() === "title") {
      const text = collapseWhitespace(textContentOf(element, budget));
      if (text.length > 0) return text;
    }
    const children = childrenOf(element);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return undefined;
};

const convertDocumentWithBudget = (
  document: DefaultTreeAdapterTypes.Document,
  baseUrl: string,
  budget: RenderBudget,
): { readonly title: string | undefined; readonly text: string; readonly complete: boolean } => {
  const title = extractTitle(document, budget);
  const body = findBody(document, budget);
  if (body === undefined) return { title, text: "", complete: !budget.exhausted };
  const { total, candidates } = computeTextLengths(body, budget);
  let root: HtmlElement = body;
  if (total > 0 && candidates.length > 0) {
    let best: HtmlElement | undefined;
    let bestLength = 0;
    for (const candidate of candidates) {
      if (candidate.length > bestLength) {
        best = candidate.element;
        bestLength = candidate.length;
      }
    }
    if (
      best !== undefined &&
      (bestLength >= total * 0.4 || (candidates.length === 1 && bestLength >= 500))
    ) {
      root = best;
    }
  }
  const writer = new Writer(budget);
  if (checkBudget(budget)) renderElement(root, writer, { baseUrl, budget }, 0, 0);
  return { title, text: writer.finish(), complete: !budget.exhausted };
};

export const convertDocument = (
  document: DefaultTreeAdapterTypes.Document,
  baseUrl: string,
  budgetMs: number = TOTAL_BUDGET_MS,
): { readonly title: string | undefined; readonly text: string; readonly complete: boolean } =>
  convertDocumentWithBudget(document, baseUrl, makeRenderBudget(budgetMs));

export const convertHtml = (
  html: string,
  baseUrl: string,
  budgetMs?: number,
  totalBudgetMs: number = TOTAL_BUDGET_MS,
): { readonly title: string | undefined; readonly text: string; readonly complete: boolean } => {
  const startedAt = performance.now();
  const parsed = parseHtmlDocument(html, budgetMs);
  const converted = convertDocumentWithBudget(
    parsed.document,
    baseUrl,
    makeRenderBudget(totalBudgetMs, startedAt),
  );
  return { ...converted, complete: parsed.complete && converted.complete };
};
