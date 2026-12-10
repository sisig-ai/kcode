// Terminal markdown renderer. Safe on partial input: unclosed fences render as code so
// far, unclosed emphasis renders literally, a header without a separator row renders as text.

import { truncate, visibleWidth, wrapText, type Style } from "./ansi.ts";

export interface MarkdownOptions {
  readonly width: number;
  readonly style: Style;
}

export interface StableMarkdownSplit {
  readonly stable: string;
  readonly tail: string;
}

const FENCE_PATTERN = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_PATTERN = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_PATTERN = /^\s{0,3}(?:-\s*){3,}$|^\s{0,3}(?:\*\s*){3,}$|^\s{0,3}(?:_\s*){3,}$/;
const LIST_PATTERN = /^([ \t]*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE_PATTERN = /^\s{0,3}>\s?(.*)$/;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

function findClosing(text: string, marker: string, from: number): number {
  return text.indexOf(marker, from);
}

function renderInline(text: string, style: Style): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const rest = text.slice(i);

    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|>~]/.test(text[i + 1]!)) {
      out += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === "`") {
      const ticksMatch = /^`+/.exec(rest);
      const ticks = ticksMatch?.[0] ?? "`";
      const close = text.indexOf(ticks, i + ticks.length);
      if (close >= 0) {
        const content = text.slice(i + ticks.length, close).replaceAll("\n", " ");
        out += style.cyan(content);
        i = close + ticks.length;
        continue;
      }
    }

    if (ch === "!" && rest.startsWith("![")) {
      const image = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (image !== null) {
        const alt = image[1] ?? "";
        const url = image[2] ?? "";
        out += (alt.length > 0 ? `${alt} ` : "") + style.dim(`(${url})`);
        i += image[0].length;
        continue;
      }
    }

    if (ch === "[") {
      const link = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (link !== null) {
        const label = link[1] ?? "";
        const url = link[2] ?? "";
        out += style.underline(renderInline(label, style));
        if (label !== url) out += style.dim(` (${url})`);
        i += link[0].length;
        continue;
      }
    }

    if (ch === "<") {
      const autolink = /^<(https?:\/\/[^>\s]+)>/.exec(rest);
      if (autolink !== null) {
        out += style.cyan(autolink[1] ?? "");
        i += autolink[0].length;
        continue;
      }
    }

    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const close = findClosing(text, marker, i + 2);
      if (close > i + 2) {
        out += style.bold(renderInline(text.slice(i + 2, close), style));
        i = close + 2;
        continue;
      }
    }

    if (rest.startsWith("~~")) {
      const close = findClosing(text, "~~", i + 2);
      if (close > i + 2) {
        out += style.strikethrough(renderInline(text.slice(i + 2, close), style));
        i = close + 2;
        continue;
      }
    }

    if (ch === "*") {
      const close = findClosing(text, "*", i + 1);
      if (close > i + 1) {
        out += style.italic(renderInline(text.slice(i + 1, close), style));
        i = close + 1;
        continue;
      }
    }

    if (ch === "_" && !isWordChar(text[i - 1])) {
      let close = text.indexOf("_", i + 1);
      while (close >= 0 && isWordChar(text[close + 1])) close = text.indexOf("_", close + 1);
      if (close > i + 1) {
        out += style.italic(renderInline(text.slice(i + 1, close), style));
        i = close + 1;
        continue;
      }
    }

    if (rest.startsWith("http://") || rest.startsWith("https://")) {
      const urlMatch = /^https?:\/\/[^\s<>\])]+/.exec(rest);
      if (urlMatch !== null) {
        let url = urlMatch[0];
        let trailing = "";
        while (url.length > 0 && /[.,;:!?]/.test(url[url.length - 1]!)) {
          trailing = url[url.length - 1]! + trailing;
          url = url.slice(0, -1);
        }
        out += style.cyan(url) + trailing;
        i += urlMatch[0].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  if (!line.includes("-") || !line.includes("|")) return false;
  const cells = splitTableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function renderTable(header: string[], rows: string[][], width: number, style: Style): string[] {
  const columnCount = header.length;
  const renderedRows = [header, ...rows].map((row) => row.map((cell) => renderInline(cell, style)));
  const available = Math.max(columnCount, width - (columnCount + 1) - columnCount * 2);
  const widths: number[] = [];
  for (let column = 0; column < columnCount; column += 1) {
    widths[column] = Math.max(1, ...renderedRows.map((row) => visibleWidth(row[column] ?? "")));
  }
  let total = widths.reduce((sum, value) => sum + value, 0);
  while (total > available) {
    let widest = -1;
    for (let column = 0; column < columnCount; column += 1) {
      if ((widths[column] ?? 0) > 3 && (widest < 0 || widths[column]! > widths[widest]!)) {
        widest = column;
      }
    }
    if (widest < 0) break;
    widths[widest] = widths[widest]! - 1;
    total -= 1;
  }
  while (total > available) {
    let widest = -1;
    for (let column = 0; column < columnCount; column += 1) {
      if ((widths[column] ?? 0) > 1 && (widest < 0 || widths[column]! > widths[widest]!)) {
        widest = column;
      }
    }
    if (widest < 0) break;
    widths[widest] = widths[widest]! - 1;
    total -= 1;
  }

  const border = (left: string, middle: string, right: string): string =>
    style.dim(left + widths.map((value) => "─".repeat(value + 2)).join(middle) + right);
  const renderRow = (row: string[]): string => {
    const cells = widths.map((columnWidth, column) => {
      const cell = truncate(row[column] ?? "", columnWidth);
      return cell + " ".repeat(Math.max(0, columnWidth - visibleWidth(cell)));
    });
    return `${style.dim("│")} ${cells.join(` ${style.dim("│")} `)} ${style.dim("│")}`;
  };

  const output: string[] = [border("┌", "┬", "┐")];
  output.push(renderRow(renderedRows[0] ?? []));
  output.push(border("├", "┼", "┤"));
  for (const row of renderedRows.slice(1)) output.push(renderRow(row));
  output.push(border("└", "┴", "┘"));
  return output;
}

interface ListItem {
  readonly level: number;
  readonly orderedNumber: number | null;
  readonly task: boolean | null;
  text: string;
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) width += ch === "\t" ? 2 : 1;
  return width;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (FENCE_PATTERN.test(line)) return true;
  if (HEADING_PATTERN.test(line)) return true;
  if (HR_PATTERN.test(line)) return true;
  if (QUOTE_PATTERN.test(line)) return true;
  if (LIST_PATTERN.test(line)) return true;
  const next = lines[index + 1];
  if (next !== undefined && line.includes("|") && isTableSeparator(next)) return true;
  return false;
}

export function renderMarkdown(source: string, options: MarkdownOptions): string[] {
  const width = Math.max(1, Math.floor(options.width));
  const style = options.style;
  const lines = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  const output: string[] = [];
  const startBlock = (): void => {
    if (output.length > 0 && output[output.length - 1] !== "") output.push("");
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const fence = FENCE_PATTERN.exec(line);
    if (fence !== null) {
      const marker = fence[2] ?? "```";
      const markerChar = marker[0]!;
      const language = (fence[3] ?? "").trim().split(/\s+/)[0] ?? "";
      startBlock();
      if (language.length > 0) output.push(style.dim(language));
      i += 1;
      while (i < lines.length) {
        const codeLine = lines[i]!;
        const closing = FENCE_PATTERN.exec(codeLine);
        if (
          closing !== null &&
          (closing[2] ?? "").startsWith(markerChar) &&
          (closing[2] ?? "").length >= marker.length &&
          (closing[3] ?? "").trim() === ""
        ) {
          i += 1;
          break;
        }
        output.push(`  ${style.dim(codeLine)}`);
        i += 1;
      }
      continue;
    }

    const heading = HEADING_PATTERN.exec(line);
    if (heading !== null) {
      const level = (heading[1] ?? "#").length;
      const content = renderInline(heading[2] ?? "", style);
      const prefix = `${"#".repeat(level)} `;
      const styledPrefix = level === 1 ? style.bold(style.accent(prefix)) : style.bold(prefix);
      startBlock();
      output.push(...wrapText(styledPrefix + content, width));
      i += 1;
      continue;
    }

    if (HR_PATTERN.test(line)) {
      startBlock();
      output.push(style.dim("─".repeat(width)));
      i += 1;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const header = splitTableCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        const row = splitTableCells(lines[i]!);
        while (row.length < header.length) row.push("");
        rows.push(row.slice(0, header.length));
        i += 1;
      }
      startBlock();
      output.push(...renderTable(header, rows, width, style));
      continue;
    }

    if (QUOTE_PATTERN.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const quote = QUOTE_PATTERN.exec(lines[i]!);
        if (quote === null) break;
        inner.push(quote[1] ?? "");
        i += 1;
      }
      startBlock();
      const rendered = renderMarkdown(inner.join("\n"), {
        width: Math.max(1, width - 2),
        style,
      });
      for (const innerLine of rendered) {
        output.push(innerLine === "" ? style.dim("│") : `${style.dim("│")} ${innerLine}`);
      }
      continue;
    }

    if (LIST_PATTERN.test(line)) {
      const items: ListItem[] = [];
      const counters: number[] = [];
      while (i < lines.length) {
        const current = lines[i]!;
        const itemMatch = LIST_PATTERN.exec(current);
        if (itemMatch !== null) {
          const level = Math.min(4, Math.floor(indentWidth(itemMatch[1] ?? "") / 2));
          const marker = itemMatch[2] ?? "-";
          let content = itemMatch[3] ?? "";
          let task: boolean | null = null;
          const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(content);
          if (taskMatch !== null && !/^\d/.test(marker)) {
            task = (taskMatch[1] ?? " ").toLowerCase() === "x";
            content = taskMatch[2] ?? "";
          }
          let orderedNumber: number | null = null;
          if (/^\d/.test(marker)) {
            const written = Number.parseInt(marker, 10);
            const next = (counters[level] ?? written - 1) + 1;
            counters[level] = next;
            counters.length = level + 1;
            orderedNumber = next;
          } else {
            counters.length = level;
          }
          items.push({ level, orderedNumber, task, text: content.trim() });
          i += 1;
          continue;
        }
        if (current.trim() === "") break;
        const indent = indentWidth(/^[ \t]*/.exec(current)?.[0] ?? "");
        const lastItem = items[items.length - 1];
        if (lastItem !== undefined && indent >= lastItem.level * 2 + 2) {
          lastItem.text = `${lastItem.text} ${current.trim()}`.trim();
          i += 1;
          continue;
        }
        break;
      }
      startBlock();
      for (const item of items) {
        const marker =
          item.task !== null
            ? item.task
              ? "☑"
              : "☐"
            : item.orderedNumber !== null
              ? `${item.orderedNumber}.`
              : "•";
        const prefix = `${" ".repeat(item.level * 2)}${marker} `;
        const contentLines = wrapText(
          renderInline(item.text, style),
          Math.max(1, width - prefix.length),
        );
        contentLines.forEach((contentLine, index) => {
          output.push(
            index === 0 ? prefix + contentLine : `${" ".repeat(prefix.length)}${contentLine}`,
          );
        });
      }
      continue;
    }

    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i]!.trim() !== "" && !isBlockStart(lines, i)) {
      paragraph.push(lines[i]!.trim());
      i += 1;
    }
    startBlock();
    output.push(...wrapText(renderInline(paragraph.join(" "), style), width));
  }

  return output;
}

export function splitStableMarkdown(source: string): StableMarkdownSplit {
  const normalized = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  let stableEnd = 0;
  let offset = 0;
  let fenceChar = "";
  let fenceLength = 0;

  for (const line of lines) {
    const nextOffset = Math.min(normalized.length, offset + line.length + 1);
    const fence = FENCE_PATTERN.exec(line);
    const isFenceLine =
      fence !== null &&
      (fence[2] ?? "").length >= 3 &&
      ((fence[2] ?? "")[0] === fenceChar || fenceChar === "");
    if (fenceChar === "" && line.trim() === "") {
      stableEnd = nextOffset;
    }
    if (fence !== null && isFenceLine) {
      if (fenceChar === "") {
        fenceChar = (fence[2] ?? "")[0] ?? "";
        fenceLength = (fence[2] ?? "").length;
      } else if (
        (fence[2] ?? "").startsWith(fenceChar) &&
        (fence[2] ?? "").length >= fenceLength &&
        (fence[3] ?? "").trim() === ""
      ) {
        fenceChar = "";
        fenceLength = 0;
      }
    }
    offset = nextOffset;
  }

  return { stable: normalized.slice(0, stableEnd), tail: normalized.slice(stableEnd) };
}
