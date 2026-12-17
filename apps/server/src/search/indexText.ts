export type Domain =
  | "memory"
  | "artifact"
  | "wiki"
  | "kanban"
  | "thread"
  | "project_memory"
  | "project_artifact"
  | "project_wiki";

const CHUNK_CHARS = 700;
const CHUNK_OVERLAP = 150;

export const hashOf = (text: string): string => {
  let first = 0x811c9dc5;
  let second = 0x1000193;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ (code + index), 0x811c9dc5) >>> 0;
  }
  return `${first.toString(16)}:${second.toString(16)}:${text.length}`;
};

interface Chunk {
  readonly text: string;
  readonly offset: number;
}

const chunksOf = (text: string): ReadonlyArray<Chunk> => {
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + CHUNK_CHARS);
    if (end < text.length) {
      // Bounded backward scan: a whole-string lastIndexOf rescans from the start on every
      // chunk when the text carries no whitespace near the boundary.
      const floor = start + CHUNK_CHARS / 2;
      for (let at = end - 1; at > floor; at--) {
        const char = text[at];
        if (char === "\n" || char === " ") {
          end = at;
          break;
        }
      }
    }
    const slice = text.slice(start, end);
    if (slice.trim().length > 0) chunks.push({ text: slice, offset: start });
    if (end >= text.length) break;
    const next = end - CHUNK_OVERLAP;
    start = next > start ? next : end;
  }
  return chunks;
};

export interface DesiredPassage {
  readonly key: string;
  readonly text: string;
  readonly offset: number;
  readonly messageId: string | null;
  readonly projectId: string | null;
}

export const passagesOf = (
  prefix: string,
  text: string,
  messageId: string | null,
  projectId: string | null,
): DesiredPassage[] =>
  chunksOf(text).map((chunk, index) => ({
    key: `${prefix}:${index}`,
    text: chunk.text,
    offset: chunk.offset,
    messageId,
    projectId,
  }));
