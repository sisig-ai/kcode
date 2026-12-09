// @effect-diagnostics nodeBuiltinImport:off -- sha256 hashing is a pure local operation; Effect's crypto service would add a runtime dependency for no gain.
import * as NodeCrypto from "node:crypto";

import { EXTRACT_BATCH_MAX_CHARS, UNIT_MAX_CHARS, type Unit, type UnitMeta } from "./types.ts";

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

function chunkText(text: string): string[] {
  if (text.length <= UNIT_MAX_CHARS) return [text];

  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
  };
  for (let paragraph of splitParagraphs(text)) {
    if (paragraph.length > UNIT_MAX_CHARS) {
      const room = current === "" ? 0 : UNIT_MAX_CHARS - current.length - 2;
      if (room > 0) {
        chunks.push(`${current}\n\n${paragraph.slice(0, room)}`);
        current = "";
        paragraph = paragraph.slice(room);
      } else {
        flush();
      }
      for (let offset = 0; offset < paragraph.length; offset += UNIT_MAX_CHARS) {
        chunks.push(paragraph.slice(offset, offset + UNIT_MAX_CHARS));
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
  return chunks;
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

export function batchUnits(
  units: ReadonlyArray<Unit>,
  maxChars: number = EXTRACT_BATCH_MAX_CHARS,
): Unit[][] {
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
