export interface Section {
  path: string;
  level: number;
  start: number;
  end: number;
}

export type BlockKind = "heading" | "code" | "table" | "list" | "quote" | "paragraph";

export interface Block {
  kind: BlockKind;
  start: number;
  end: number;
  text: string;
}

export type EditOp = "add_section" | "append_to_section" | "replace_section";

export interface SectionEdit {
  op: EditOp;
  path: string;
  text: string;
}

export type EditResult =
  | { ok: true; body: string }
  | { ok: false; reason: "missing_path" | "path_exists" | "missing_parent" };

const HEADING = /^(#{1,6}) (.*)$/;
const LIST_ITEM = /^(?:[-*+]|\d+\.) /;
const FENCE = "```";

function isFenceLine(line: string): boolean {
  return line.trim().startsWith(FENCE);
}

export function parseSections(body: string): Section[] {
  if (body === "") return [];
  const lines = body.split("\n");
  const headings: Array<{ index: number; level: number; path: string }> = [];
  let stack: Array<{ level: number; text: string }> = [];
  let fence = false;

  lines.forEach((line, index) => {
    if (isFenceLine(line)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    const match = HEADING.exec(line);
    if (!match) return;
    const level = match[1]!.length;
    const text = match[2]!.trim();
    stack = stack.filter((entry) => entry.level < level);
    stack.push({ level, text });
    headings.push({ index, level, path: stack.map((entry) => entry.text).join(" > ") });
  });

  const sections: Section[] = [];
  const first = headings[0];
  if (!first) return [{ path: "", level: 0, start: 0, end: lines.length - 1 }];
  if (first.index > 0) {
    sections.push({ path: "", level: 0, start: 0, end: first.index - 1 });
  }
  headings.forEach((heading, position) => {
    let end = lines.length - 1;
    for (let next = position + 1; next < headings.length; next += 1) {
      if (headings[next]!.level <= heading.level) {
        end = headings[next]!.index - 1;
        break;
      }
    }
    sections.push({ path: heading.path, level: heading.level, start: heading.index, end });
  });
  return sections;
}

export function duplicateHeadingPaths(body: string): string[] {
  const counts = new Map<string, number>();
  for (const section of parseSections(body)) {
    if (section.path === "") continue;
    counts.set(section.path, (counts.get(section.path) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([path]) => path);
}

export function markersIn(text: string): string[] {
  return [...text.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((match) => match[1]!);
}

export function wikilinksIn(body: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  let fence = false;
  for (const line of body.split("\n")) {
    if (isFenceLine(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    for (const match of line.matchAll(/\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g)) {
      const slug = match[1]!.trim();
      if (slug === "" || seen.has(slug)) continue;
      seen.add(slug);
      targets.push(slug);
    }
  }
  return targets;
}

function startsBlockLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    HEADING.test(line) ||
    isFenceLine(line) ||
    trimmed.startsWith("|") ||
    trimmed.startsWith(">") ||
    LIST_ITEM.test(line)
  );
}

export function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  const push = (kind: BlockKind, start: number, end: number) => {
    blocks.push({ kind, start, end, text: lines.slice(start, end + 1).join("\n") });
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      index += 1;
      continue;
    }
    if (isFenceLine(line)) {
      const start = index;
      index += 1;
      while (index < lines.length && !isFenceLine(lines[index]!)) index += 1;
      if (index < lines.length) index += 1;
      push("code", start, index - 1);
      continue;
    }
    if (HEADING.test(line)) {
      push("heading", index, index);
      index += 1;
      continue;
    }
    if (trimmed.startsWith("|")) {
      const start = index;
      while (index < lines.length && lines[index]!.trim().startsWith("|")) index += 1;
      push("table", start, index - 1);
      continue;
    }
    if (trimmed.startsWith(">")) {
      const start = index;
      while (index < lines.length && lines[index]!.trim().startsWith(">")) index += 1;
      push("quote", start, index - 1);
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const start = index;
      index += 1;
      while (index < lines.length && lines[index]!.trim() !== "" && /^\s/.test(lines[index]!)) {
        index += 1;
      }
      push("list", start, index - 1);
      continue;
    }
    const start = index;
    index += 1;
    while (index < lines.length && lines[index]!.trim() !== "" && !startsBlockLine(lines[index]!)) {
      index += 1;
    }
    push("paragraph", start, index - 1);
  }
  return blocks;
}

export function isMarkerBlock(block: Block): boolean {
  if (block.kind === "paragraph" || block.kind === "list") return true;
  if (block.kind !== "quote") return false;
  return !/^\s*> \[!conflict\]/.test(block.text);
}

export function blocksNeedingMarkers(text: string): string[] {
  return parseBlocks(text)
    .filter(isMarkerBlock)
    .map((block) => block.text);
}

function findSection(sections: ReadonlyArray<Section>, path: string): Section | undefined {
  return sections.find((section) => section.path === path);
}

function childStart(lines: ReadonlyArray<string>, section: Section): number {
  const sections = parseSections(lines.join("\n"));
  const position = sections.findIndex(
    (candidate) => candidate.start === section.start && candidate.path === section.path,
  );
  if (position < 0) return section.end + 1;
  for (let next = position + 1; next < sections.length; next += 1) {
    const candidate = sections[next]!;
    if (candidate.start <= section.end) return candidate.start;
  }
  return section.end + 1;
}

function textLines(text: string): string[] {
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines;
}

function insertBody(
  lines: ReadonlyArray<string>,
  index: number,
  body: ReadonlyArray<string>,
): string {
  const before = lines.slice(0, index);
  const after = lines.slice(index);
  const block: string[] = [];
  if (before.length > 0 && before[before.length - 1]!.trim() !== "") block.push("");
  block.push(...body);
  if (after.length > 0 && after[0]!.trim() !== "") block.push("");
  return [...before, ...block, ...after].join("\n");
}

export function sectionOwnContent(body: string, path: string): string {
  const lines = body.split("\n");
  const sections = parseSections(body);
  const section = findSection(sections, path);
  if (!section) return "";
  const start = path === "" ? section.start : section.start + 1;
  const end = childStart(lines, section) - 1;
  return lines
    .slice(start, end + 1)
    .join("\n")
    .trim();
}

export function applyEdit(body: string, edit: SectionEdit): EditResult {
  const lines = body === "" ? [] : body.split("\n");
  const sections = parseSections(body);
  const existing = findSection(sections, edit.path);

  if (edit.op === "add_section") {
    if (existing) return { ok: false, reason: "path_exists" };
    const segments = edit.path.split(" > ").map((segment) => segment.trim());
    const name = segments[segments.length - 1] ?? "";
    if (name === "") return { ok: false, reason: "missing_parent" };
    const parentPath = segments.slice(0, -1).join(" > ");
    let level = 2;
    let insertIndex = lines.length;
    if (parentPath !== "") {
      const parent = findSection(sections, parentPath);
      if (!parent) return { ok: false, reason: "missing_parent" };
      level = parent.level + 1;
      insertIndex = parent.end + 1;
    }
    const heading = `${"#".repeat(level)} ${name}`;
    return {
      ok: true,
      body: insertBody(lines, insertIndex, [heading, "", ...textLines(edit.text)]),
    };
  }

  if (!existing) return { ok: false, reason: "missing_path" };

  if (edit.op === "append_to_section") {
    const insertIndex = childStart(lines, existing);
    return { ok: true, body: insertBody(lines, insertIndex, textLines(edit.text)) };
  }

  const ownStart = existing.path === "" ? existing.start : existing.start + 1;
  const ownEnd = childStart(lines, existing) - 1;
  const head = lines.slice(0, ownStart);
  const tail = lines.slice(ownEnd + 1);
  const block = textLines(edit.text);
  const replaced: string[] = [...head];
  if (block.length > 0) {
    if (replaced.length > 0) replaced.push("");
    replaced.push(...block);
  }
  if (tail.length > 0 && tail[0]!.trim() !== "") replaced.push("");
  replaced.push(...tail);
  return { ok: true, body: replaced.join("\n") };
}
