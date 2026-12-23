// oxlint-disable effecttsgo/node-builtin-import -- sha256 hashing is a pure local operation; Effect's crypto service would add a runtime dependency for no gain.
import * as NodeCrypto from "node:crypto";

import { utf8ByteLength } from "./prompts.ts";
import { UNIT_MAX_CHARS, type Unit, type UnitMeta } from "./types.ts";

const LARGE_UNIT_MAX_BYTES = 16 * 1024;

export function hashText(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

interface RawSection {
  path: string | null;
  lines: string[];
}

function artifactSections(content: string): RawSection[] {
  const lines = content.split("\n");
  const sections: RawSection[] = [];
  let current: RawSection = { path: null, lines: [] };
  let stack: Array<{ level: number; text: string }> = [];
  let fence = false;

  const flush = () => {
    if (current.lines.length > 0) sections.push(current);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      fence = !fence;
      current.lines.push(line);
      continue;
    }
    const heading = fence ? null : /^(#{1,6}) (.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      const text = heading[2]!.trim();
      stack = stack.filter((entry) => entry.level < level);
      stack.push({ level, text });
      current = { path: stack.map((entry) => entry.text).join(" > "), lines: [line] };
      continue;
    }
    current.lines.push(line);
  }
  flush();
  return sections;
}

function splitParagraphs(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/^\n+|\n+$/g, ""))
    .filter((paragraph) => paragraph.trim() !== "");
}

function codePointLengthAt(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

function safeCharEnd(text: string, start: number, maxChars: number): number {
  if (start >= text.length) return text.length;
  const rawEnd = Math.min(text.length, start + Math.max(1, maxChars));
  if (rawEnd >= text.length) return text.length;
  let end = rawEnd;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  if (end > start) return end;
  return Math.min(text.length, start + codePointLengthAt(text, start));
}

function chunkText(text: string): string[] {
  if (text.length <= UNIT_MAX_CHARS && utf8ByteLength(text) <= LARGE_UNIT_MAX_BYTES) return [text];

  const chunks: string[] = [];
  const splitOversized = (chunk: string): string[] =>
    utf8ByteLength(chunk) <= LARGE_UNIT_MAX_BYTES
      ? [chunk]
      : hardSplitByUtf8Bytes(chunk, LARGE_UNIT_MAX_BYTES);
  let current = "";
  const flush = () => {
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
  };
  for (let paragraph of splitParagraphs(text)) {
    if (paragraph.length > UNIT_MAX_CHARS) {
      const firstLength = codePointLengthAt(paragraph, 0);
      const room = current === "" ? 0 : UNIT_MAX_CHARS - current.length - 2;
      if (room >= firstLength) {
        const end = safeCharEnd(paragraph, 0, room);
        chunks.push(`${current}\n\n${paragraph.slice(0, end)}`);
        current = "";
        paragraph = paragraph.slice(end);
      } else {
        flush();
      }
      for (let offset = 0; offset < paragraph.length;) {
        const end = safeCharEnd(paragraph, offset, UNIT_MAX_CHARS);
        if (end <= offset) break;
        chunks.push(paragraph.slice(offset, end));
        offset = end;
      }
      continue;
    }
    if (current === "") {
      current = paragraph;
    } else if (current.length + 2 + paragraph.length <= UNIT_MAX_CHARS) {
      current = `${current}\n\n${paragraph}`;
    } else {
      flush();
      current = paragraph;
    }
  }
  flush();
  return chunks.flatMap(splitOversized);
}

function hardSplitByUtf8Bytes(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    let size: number;
    let units = 1;
    if (code < 0x80) {
      size = 1;
    } else if (code < 0x800) {
      size = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        size = 4;
        units = 2;
      } else {
        size = 3;
      }
    } else {
      size = 3;
    }
    if (bytes + size > maxBytes && index > start) {
      chunks.push(text.slice(start, index));
      start = index;
      bytes = 0;
    }
    bytes += size;
    index += units;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

function losslessParagraphs(text: string): string[] {
  const raw = text.split(/(\n{2,})/);
  const paragraphs: string[] = [];
  let pending = "";
  for (let index = 0; index < raw.length; index += 2) {
    let content = raw[index] ?? "";
    const separator = raw[index + 1];
    if (content === "" && separator !== undefined) {
      pending += separator;
      continue;
    }
    if (content === "") continue;
    if (pending !== "") {
      content = pending + content;
      pending = "";
    }
    if (separator !== undefined) {
      const nextContent = raw[index + 2];
      if (nextContent === undefined || nextContent === "") {
        content += separator;
      } else if (separator.length > 2) {
        content += separator.slice(2);
      }
    }
    paragraphs.push(content);
  }
  if (pending !== "") {
    if (paragraphs.length > 0) paragraphs[paragraphs.length - 1] += pending;
    else paragraphs.push(pending);
  }
  return paragraphs;
}

export function splitLargeUnit(unit: Unit): Unit[] {
  if (utf8ByteLength(unit.text) <= LARGE_UNIT_MAX_BYTES) return [unit];

  const pieces: string[] = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current !== "") {
      pieces.push(current);
      current = "";
      currentBytes = 0;
    }
  };
  for (const paragraph of losslessParagraphs(unit.text)) {
    const paragraphBytes = utf8ByteLength(paragraph);
    if (paragraphBytes > LARGE_UNIT_MAX_BYTES) {
      flush();
      pieces.push(...hardSplitByUtf8Bytes(paragraph, LARGE_UNIT_MAX_BYTES));
      continue;
    }
    if (current === "") {
      current = paragraph;
      currentBytes = paragraphBytes;
    } else if (currentBytes + 2 + paragraphBytes <= LARGE_UNIT_MAX_BYTES) {
      current = `${current}\n\n${paragraph}`;
      currentBytes += 2 + paragraphBytes;
    } else {
      flush();
      current = paragraph;
      currentBytes = paragraphBytes;
    }
  }
  flush();
  return pieces.map((text) => ({ ...unit, text, hash: hashText(text) }));
}

export function splitArtifactUnits(meta: UnitMeta, content: string): Unit[] {
  const units: Unit[] = [];
  for (const section of artifactSections(content)) {
    const text = section.lines.join("\n").trim();
    if (text === "") continue;
    const chunks = chunkText(text);
    chunks.forEach((chunk, index) => {
      const path =
        section.path === null
          ? null
          : index === 0
            ? section.path
            : `${section.path} (${index + 1})`;
      units.push({ ...meta, path, text: chunk, hash: hashText(chunk) });
    });
  }
  return units;
}

export function memoryUnit(meta: UnitMeta, key: string, text: string): Unit {
  const unitText = `${key}: ${text}`;
  return { ...meta, path: null, text: unitText, hash: hashText(unitText) };
}

export function reportUnit(meta: UnitMeta, text: string): Unit {
  return { ...meta, path: null, text, hash: hashText(text) };
}

export function batchUnits(units: ReadonlyArray<Unit>, maxChars: number): Unit[][] {
  const batches: Unit[][] = [];
  let current: Unit[] = [];
  let size = 0;
  for (const unit of units) {
    if (current.length > 0 && size + unit.text.length > maxChars) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += unit.text.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function isSkippedArtifact(name: string, skipList: ReadonlyArray<string>): boolean {
  return name === "memory-archive" || name.endsWith(" (conflict)") || skipList.includes(name);
}

export function isFinishedReport(text: string): boolean {
  const index = text.indexOf("): ");
  if (index < 0) return false;
  return text.slice(index + 3).startsWith("finished.");
}

export function reportBody(text: string): string {
  const index = text.indexOf("): ");
  if (index < 0) return text.trim();
  const rest = text.slice(index + 3);
  if (rest.startsWith("finished.")) return rest.slice("finished.".length).trim();
  return rest.trim();
}
