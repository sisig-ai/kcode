// Pure multiline prompt editor. The caller owns the TTY: it turns key events into actions
// (see `editorActionForKey`), renders `layoutEditor`, and decides submit versus newline.

import { visibleWidth } from "./ansi.ts";
import type { KeyEvent } from "./keys.ts";

export interface EditorState {
  readonly text: string;
  // UTF-16 offset into `text`, on a code point boundary.
  readonly cursor: number;
  // Submitted entries, oldest first.
  readonly history: readonly string[];
  // Index into `history` while browsing, null while editing the current draft.
  readonly historyIndex: number | null;
  // The in-progress draft saved when history browsing started.
  readonly draft: string | null;
}

export type EditorAction =
  | { readonly type: "insert"; readonly text: string }
  | { readonly type: "paste"; readonly text: string }
  | { readonly type: "newline" }
  | { readonly type: "backspace" }
  | { readonly type: "delete" }
  | { readonly type: "left" }
  | { readonly type: "right" }
  | { readonly type: "up" }
  | { readonly type: "down" }
  | { readonly type: "home" }
  | { readonly type: "end" }
  | { readonly type: "word-left" }
  | { readonly type: "word-right" }
  | { readonly type: "kill-to-start" }
  | { readonly type: "kill-to-end" }
  | { readonly type: "delete-word-back" }
  | { readonly type: "clear" }
  | { readonly type: "history-prev" }
  | { readonly type: "history-next" }
  | { readonly type: "submit" }
  | { readonly type: "set"; readonly text: string };

export function createEditorState(initialText = ""): EditorState {
  return {
    text: initialText,
    cursor: initialText.length,
    history: [],
    historyIndex: null,
    draft: null,
  };
}

function prevIndex(text: string, index: number): number {
  if (index <= 0) return 0;
  const unit = text.charCodeAt(index - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && index >= 2) {
    const lead = text.charCodeAt(index - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) return index - 2;
  }
  return index - 1;
}

function nextIndex(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const unit = text.charCodeAt(index);
  if (unit >= 0xd800 && unit <= 0xdbff) return Math.min(text.length, index + 2);
  return index + 1;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineBounds(text: string, index: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const next = text.indexOf("\n", index);
  return { start, end: next < 0 ? text.length : next };
}

function cursorLine(text: string, cursor: number): number {
  let line = 0;
  for (let i = 0; i < cursor && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

function isWordCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const ch = String.fromCodePoint(text.codePointAt(index) ?? 0);
  return /[\p{L}\p{N}_]/u.test(ch);
}

function wordLeftPosition(text: string, cursor: number): number {
  let index = cursor;
  while (index > 0 && !isWordCharAt(text, prevIndex(text, index))) {
    index = prevIndex(text, index);
  }
  while (index > 0 && isWordCharAt(text, prevIndex(text, index))) {
    index = prevIndex(text, index);
  }
  return index;
}

function wordRightPosition(text: string, cursor: number): number {
  let index = cursor;
  while (index < text.length && !isWordCharAt(text, index)) {
    index = nextIndex(text, index);
  }
  while (index < text.length && isWordCharAt(text, index)) {
    index = nextIndex(text, index);
  }
  return index;
}

function historyPrev(state: EditorState): EditorState {
  if (state.history.length === 0) return state;
  if (state.historyIndex === null) {
    const index = state.history.length - 1;
    const text = state.history[index]!;
    return { ...state, draft: state.text, historyIndex: index, text, cursor: text.length };
  }
  if (state.historyIndex === 0) return state;
  const index = state.historyIndex - 1;
  const text = state.history[index]!;
  return { ...state, historyIndex: index, text, cursor: text.length };
}

function historyNext(state: EditorState): EditorState {
  if (state.historyIndex === null) return state;
  if (state.historyIndex >= state.history.length - 1) {
    const text = state.draft ?? "";
    return { ...state, historyIndex: null, draft: null, text, cursor: text.length };
  }
  const index = state.historyIndex + 1;
  const text = state.history[index]!;
  return { ...state, historyIndex: index, text, cursor: text.length };
}

function insertAt(state: EditorState, rawText: string): EditorState {
  const inserted = rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (inserted.length === 0) return state;
  const text = state.text.slice(0, state.cursor) + inserted + state.text.slice(state.cursor);
  return { ...state, text, cursor: state.cursor + inserted.length };
}

// True when the character before the cursor is a backslash: Enter then inserts a newline
// and removes the backslash instead of submitting.
export function shouldContinueLine(state: EditorState): boolean {
  return state.cursor > 0 && state.text[state.cursor - 1] === "\\";
}

export function editorReduce(state: EditorState, action: EditorAction): EditorState {
  const { text, cursor } = state;
  switch (action.type) {
    case "insert":
    case "paste":
      return insertAt(state, action.text);
    case "set":
      return {
        ...state,
        text: action.text,
        cursor: action.text.length,
        historyIndex: null,
        draft: null,
      };
    case "newline": {
      const removeBackslash = shouldContinueLine(state);
      const prefix = text.slice(0, removeBackslash ? cursor - 1 : cursor);
      const nextText = `${prefix}\n${text.slice(cursor)}`;
      return { ...state, text: nextText, cursor: prefix.length + 1 };
    }
    case "backspace": {
      if (cursor === 0) return state;
      const start = prevIndex(text, cursor);
      return { ...state, text: text.slice(0, start) + text.slice(cursor), cursor: start };
    }
    case "delete": {
      if (cursor >= text.length) return state;
      const end = nextIndex(text, cursor);
      return { ...state, text: text.slice(0, cursor) + text.slice(end) };
    }
    case "left": {
      const next = prevIndex(text, cursor);
      return next === cursor ? state : { ...state, cursor: next };
    }
    case "right": {
      const next = nextIndex(text, cursor);
      return next === cursor ? state : { ...state, cursor: next };
    }
    case "up": {
      const starts = lineStarts(text);
      const line = cursorLine(text, cursor);
      if (line === 0) return historyPrev(state);
      const column = cursor - (starts[line] ?? 0);
      const targetStart = starts[line - 1] ?? 0;
      const targetEnd = lineBounds(text, targetStart).end;
      let next = Math.min(targetStart + column, targetEnd);
      if (next > targetStart && next < text.length) {
        const unit = text.charCodeAt(next);
        if (unit >= 0xdc00 && unit <= 0xdfff) next -= 1;
      }
      return { ...state, cursor: next };
    }
    case "down": {
      const starts = lineStarts(text);
      const line = cursorLine(text, cursor);
      if (line >= starts.length - 1) return historyNext(state);
      const column = cursor - (starts[line] ?? 0);
      const targetStart = starts[line + 1] ?? text.length;
      const targetEnd = lineBounds(text, targetStart).end;
      let next = Math.min(targetStart + column, targetEnd);
      if (next > targetStart && next < text.length) {
        const unit = text.charCodeAt(next);
        if (unit >= 0xdc00 && unit <= 0xdfff) next -= 1;
      }
      return { ...state, cursor: next };
    }
    case "home":
      return { ...state, cursor: lineBounds(text, cursor).start };
    case "end":
      return { ...state, cursor: lineBounds(text, cursor).end };
    case "word-left":
      return { ...state, cursor: wordLeftPosition(text, cursor) };
    case "word-right":
      return { ...state, cursor: wordRightPosition(text, cursor) };
    case "kill-to-start": {
      const { start } = lineBounds(text, cursor);
      if (cursor === start) return state;
      return { ...state, text: text.slice(0, start) + text.slice(cursor), cursor: start };
    }
    case "kill-to-end": {
      const { end } = lineBounds(text, cursor);
      if (cursor === end) return state;
      return { ...state, text: text.slice(0, cursor) + text.slice(end) };
    }
    case "delete-word-back": {
      const start = wordLeftPosition(text, cursor);
      if (start === cursor) return state;
      return { ...state, text: text.slice(0, start) + text.slice(cursor), cursor: start };
    }
    case "clear":
      return { ...state, text: "", cursor: 0, historyIndex: null, draft: null };
    case "history-prev":
      return historyPrev(state);
    case "history-next":
      return historyNext(state);
    case "submit": {
      const submitted = text;
      const history =
        submitted.trim().length === 0 || state.history[state.history.length - 1] === submitted
          ? state.history
          : [...state.history, submitted];
      return { ...state, text: "", cursor: 0, history, historyIndex: null, draft: null };
    }
  }
}

// Maps a key event to an editor action. Returns null for keys the caller handles itself:
// enter (submit), tab (completion), escape and other ctrl chords.
export function editorActionForKey(event: KeyEvent): EditorAction | null {
  switch (event.type) {
    case "text":
      return { type: "insert", text: event.text };
    case "paste":
      return { type: "paste", text: event.text };
    case "shift-enter":
    case "alt-enter":
      return { type: "newline" };
    case "backspace":
      return { type: "backspace" };
    case "alt-backspace":
      return { type: "delete-word-back" };
    case "delete":
      return { type: "delete" };
    case "left":
      return { type: "left" };
    case "right":
      return { type: "right" };
    case "up":
      return { type: "up" };
    case "down":
      return { type: "down" };
    case "alt-left":
    case "ctrl-left":
      return { type: "word-left" };
    case "alt-right":
    case "ctrl-right":
      return { type: "word-right" };
    case "home":
      return { type: "home" };
    case "end":
      return { type: "end" };
    case "ctrl":
      switch (event.key) {
        case "a":
          return { type: "home" };
        case "e":
          return { type: "end" };
        case "w":
          return { type: "delete-word-back" };
        case "u":
          return { type: "kill-to-start" };
        case "k":
          return { type: "kill-to-end" };
        case "d":
          return { type: "delete" };
        default:
          return null;
      }
    default:
      return null;
  }
}

export interface EditorLayout {
  readonly lines: string[];
  readonly cursorRow: number;
  // Visible column of the cursor within its line, prompt included.
  readonly cursorColumn: number;
}

interface Segment {
  readonly start: number;
  readonly end: number;
}

interface WrapToken {
  readonly start: number;
  readonly end: number;
  readonly width: number;
  readonly isSpace: boolean;
}

function wrapLineSegments(line: string, width: number): Segment[] {
  const tokens: WrapToken[] = [];
  let index = 0;
  while (index < line.length) {
    const first = String.fromCodePoint(line.codePointAt(index) ?? 0);
    const isSpace = first === " ";
    let end = index;
    let tokenWidth = 0;
    while (end < line.length) {
      const ch = String.fromCodePoint(line.codePointAt(end) ?? 0);
      if ((ch === " ") !== isSpace) break;
      tokenWidth += visibleWidth(ch);
      end += ch.length;
    }
    tokens.push({ start: index, end, width: tokenWidth, isSpace });
    index = end;
  }
  if (tokens.length === 0) return [{ start: 0, end: 0 }];

  const segments: Segment[] = [];
  let current: { start: number; end: number; width: number } | null = null;
  let pendingSpace: WrapToken | null = null;

  const placeWord = (word: WrapToken): void => {
    if (word.width <= width) {
      current = { start: word.start, end: word.end, width: word.width };
      return;
    }
    let chunkStart = word.start;
    let chunkEnd = word.start;
    let chunkWidth = 0;
    let position = word.start;
    while (position < word.end) {
      const ch = String.fromCodePoint(line.codePointAt(position) ?? 0);
      const charWidth = visibleWidth(ch);
      if (charWidth > 0 && chunkWidth > 0 && chunkWidth + charWidth > width) {
        segments.push({ start: chunkStart, end: chunkEnd });
        chunkStart = position;
        chunkWidth = 0;
      }
      chunkEnd = position + ch.length;
      chunkWidth += charWidth;
      position += ch.length;
    }
    current = { start: chunkStart, end: chunkEnd, width: chunkWidth };
  };

  for (const token of tokens) {
    if (token.isSpace) {
      if (current === null) {
        current = { start: token.start, end: token.end, width: token.width };
      } else {
        pendingSpace = token;
      }
      continue;
    }
    const spaceWidth = pendingSpace?.width ?? 0;
    if (current === null) {
      placeWord(token);
    } else if (current.width + spaceWidth + token.width <= width) {
      current = {
        start: current.start,
        end: token.end,
        width: current.width + spaceWidth + token.width,
      };
    } else {
      segments.push({ start: current.start, end: current.end });
      placeWord(token);
    }
    pendingSpace = null;
  }
  if (current !== null) {
    if (
      pendingSpace !== null &&
      current.width + pendingSpace.width <= width &&
      pendingSpace.start >= current.end
    ) {
      current = { ...current, end: pendingSpace.end, width: current.width + pendingSpace.width };
    }
    segments.push({ start: current.start, end: current.end });
  }
  return segments.length === 0 ? [{ start: 0, end: 0 }] : segments;
}

export function layoutEditor(state: EditorState, width: number, prompt: string): EditorLayout {
  const promptWidth = visibleWidth(prompt);
  const available = Math.max(1, Math.floor(width) - promptWidth);
  const logicalLines = state.text.split("\n");
  const starts = lineStarts(state.text);
  const cursorLineIndex = cursorLine(state.text, state.cursor);
  const cursorOffsetInLine = state.cursor - (starts[cursorLineIndex] ?? 0);

  const lines: string[] = [];
  let cursorRow = 0;
  let cursorColumn = promptWidth;

  logicalLines.forEach((logicalLine, lineIndex) => {
    const segments = wrapLineSegments(logicalLine, available);
    segments.forEach((segment, segmentIndex) => {
      const row = lines.length;
      const segmentText = logicalLine.slice(segment.start, segment.end);
      lines.push(row === 0 ? prompt + segmentText : " ".repeat(promptWidth) + segmentText);
      if (lineIndex === cursorLineIndex) {
        const isLast = segmentIndex === segments.length - 1;
        const next = segments[segmentIndex + 1];
        const contains =
          (cursorOffsetInLine >= segment.start && cursorOffsetInLine < segment.end) ||
          (cursorOffsetInLine === segment.end &&
            (isLast || next === undefined || next.start > cursorOffsetInLine)) ||
          (isLast && cursorOffsetInLine >= segment.start);
        const inSkippedSpaces =
          !contains &&
          next !== undefined &&
          cursorOffsetInLine > segment.end &&
          cursorOffsetInLine < next.start;
        if (contains || inSkippedSpaces) {
          cursorRow = row;
          const clamped = Math.max(segment.start, Math.min(cursorOffsetInLine, segment.end));
          cursorColumn = promptWidth + visibleWidth(logicalLine.slice(segment.start, clamped));
        }
      }
    });
  });

  return { lines, cursorRow, cursorColumn };
}
