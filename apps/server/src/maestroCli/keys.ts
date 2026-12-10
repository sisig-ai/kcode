// Incremental raw-terminal key parser. Pure state machine: bytes or text in, key events out.
// No stdin access happens here; the caller owns the TTY and its timers.

import * as NodeUtil from "node:util";

export type KeyEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "paste"; readonly text: string }
  | { readonly type: "enter" }
  | { readonly type: "shift-enter" }
  | { readonly type: "alt-enter" }
  | { readonly type: "ctrl-enter" }
  | { readonly type: "tab" }
  | { readonly type: "shift-tab" }
  | { readonly type: "backspace" }
  | { readonly type: "delete" }
  | { readonly type: "alt-backspace" }
  | { readonly type: "up" }
  | { readonly type: "down" }
  | { readonly type: "left" }
  | { readonly type: "right" }
  | { readonly type: "alt-left" }
  | { readonly type: "alt-right" }
  | { readonly type: "ctrl-left" }
  | { readonly type: "ctrl-right" }
  | { readonly type: "home" }
  | { readonly type: "end" }
  | { readonly type: "page-up" }
  | { readonly type: "page-down" }
  | { readonly type: "escape" }
  | { readonly type: "ctrl"; readonly key: string };

export interface KeyParser {
  push(chunk: string | Uint8Array): KeyEvent[];
  // The caller runs `flush` after a short timeout with no input. A still-pending lone ESC
  // (or a dead partial sequence) becomes an `escape` event then, and only then.
  flush(): KeyEvent[];
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function normalizePastedText(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

// Kitty / legacy modifier parameter: 1 plus bit flags shift=1, alt=2, ctrl=4.
function modifierBits(modifier: number): { shift: boolean; alt: boolean; ctrl: boolean } {
  const bits = Math.max(0, modifier - 1);
  return { shift: (bits & 1) !== 0, alt: (bits & 2) !== 0, ctrl: (bits & 4) !== 0 };
}

interface EscapeResult {
  readonly consumed: number;
  readonly event: KeyEvent | null;
  readonly pasteStart?: boolean;
  readonly swallowLfAfter?: boolean;
}

function keyForCodepoint(codePoint: number, modifier: number): KeyEvent | null {
  const mods = modifierBits(modifier);
  if (codePoint === 13) {
    if (mods.ctrl) return { type: "ctrl-enter" };
    if (mods.alt) return { type: "alt-enter" };
    if (mods.shift) return { type: "shift-enter" };
    return { type: "enter" };
  }
  if (codePoint === 27) return mods.alt || mods.ctrl || mods.shift ? null : { type: "escape" };
  if (codePoint === 127 || codePoint === 8) {
    return mods.alt ? { type: "alt-backspace" } : { type: "backspace" };
  }
  if (codePoint === 9) return mods.shift ? { type: "shift-tab" } : { type: "tab" };
  if (modifier === 1 && codePoint >= 0x20 && codePoint !== 0x7f) {
    return { type: "text", text: String.fromCodePoint(codePoint) };
  }
  if (mods.ctrl && codePoint >= 0x61 && codePoint <= 0x7a) {
    return { type: "ctrl", key: String.fromCodePoint(codePoint) };
  }
  return null;
}

function arrowEvent(final: string, modifier: number): KeyEvent | null {
  const mods = modifierBits(modifier);
  switch (final) {
    case "A":
      return { type: "up" };
    case "B":
      return { type: "down" };
    case "C":
      return mods.alt
        ? { type: "alt-right" }
        : mods.ctrl
          ? { type: "ctrl-right" }
          : { type: "right" };
    case "D":
      return mods.alt ? { type: "alt-left" } : mods.ctrl ? { type: "ctrl-left" } : { type: "left" };
    case "H":
      return { type: "home" };
    case "F":
      return { type: "end" };
    default:
      return null;
  }
}

export function createKeyParser(): KeyParser {
  const decoder = new NodeUtil.TextDecoder("utf-8");
  let buffer = "";
  let inPaste = false;
  let swallowLf = false;

  function parseCsi(): EscapeResult | null {
    let index = 2;
    while (index < buffer.length) {
      const code = buffer.charCodeAt(index);
      if (code >= 0x40 && code <= 0x7e) break;
      index += 1;
    }
    if (index >= buffer.length) return null;
    const final = buffer[index]!;
    const consumed = index + 1;
    const rawParams = buffer.slice(2, index);
    const params = rawParams.split(";").map((part) => {
      const value = Number.parseInt(part, 10);
      return Number.isNaN(value) ? 0 : value;
    });

    if (rawParams === "200" && final === "~") {
      return { consumed, event: null, pasteStart: true };
    }
    if (final === "~") {
      const code = params[0] ?? 0;
      if (code === 27 && params.length >= 3) {
        return { consumed, event: keyForCodepoint(params[2] ?? 0, params[1] ?? 1) };
      }
      switch (code) {
        case 1:
        case 7:
          return { consumed, event: { type: "home" } };
        case 3:
          return { consumed, event: { type: "delete" } };
        case 4:
        case 8:
          return { consumed, event: { type: "end" } };
        case 5:
          return { consumed, event: { type: "page-up" } };
        case 6:
          return { consumed, event: { type: "page-down" } };
        default:
          return { consumed, event: null };
      }
    }
    if (final === "u") {
      return { consumed, event: keyForCodepoint(params[0] ?? 0, params[1] ?? 1) };
    }
    if (final === "Z") return { consumed, event: { type: "shift-tab" } };
    if ("ABCDFH".includes(final)) {
      const modifier =
        params.length > 1
          ? (params[1] ?? 1)
          : params[0] !== undefined && params[0] !== 1
            ? params[0]
            : 1;
      return { consumed, event: arrowEvent(final, modifier) };
    }
    return { consumed, event: null };
  }

  function parseEscape(): EscapeResult | null {
    if (buffer.length < 2) return null;
    const second = buffer[1]!;
    if (second === "[") return parseCsi();
    if (second === "O") {
      if (buffer.length < 3) return null;
      const third = buffer[2]!;
      const event = arrowEvent(third, 1);
      return {
        consumed: 3,
        event: event ?? (third === "H" ? { type: "home" } : third === "F" ? { type: "end" } : null),
      };
    }
    if (second === "\r" || second === "\n") {
      return {
        consumed: 2,
        event: { type: "alt-enter" },
        swallowLfAfter: second === "\r",
      };
    }
    if (second === "\x1b") return { consumed: 1, event: { type: "escape" } };
    if (second === "\x7f" || second === "\b")
      return { consumed: 2, event: { type: "alt-backspace" } };
    if (second === "b" || second === "B") return { consumed: 2, event: { type: "alt-left" } };
    if (second === "f" || second === "F") return { consumed: 2, event: { type: "alt-right" } };
    // Unknown alt combination: report the ESC and let the next loop handle the character.
    return { consumed: 1, event: { type: "escape" } };
  }

  function parseControl(): { consumed: number; event: KeyEvent | null; swallowLfAfter?: boolean } {
    const ch = buffer[0]!;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 13) return { consumed: 1, event: { type: "enter" }, swallowLfAfter: true };
    if (cp === 10) return { consumed: 1, event: { type: "enter" } };
    if (cp === 9) return { consumed: 1, event: { type: "tab" } };
    if (cp === 127 || cp === 8) return { consumed: 1, event: { type: "backspace" } };
    if (cp === 0) return { consumed: 1, event: null };
    if (cp >= 1 && cp <= 26) {
      return { consumed: 1, event: { type: "ctrl", key: String.fromCharCode(96 + cp) } };
    }
    if (cp >= 28 && cp <= 31) {
      return { consumed: 1, event: { type: "ctrl", key: String.fromCharCode(64 + cp) } };
    }
    return { consumed: 1, event: null };
  }

  function push(chunk: string | Uint8Array): KeyEvent[] {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let input = text;
    if (swallowLf && input.length > 0) {
      if (input.startsWith("\n")) input = input.slice(1);
      swallowLf = false;
    }
    buffer += input;
    const events: KeyEvent[] = [];

    while (buffer.length > 0) {
      if (swallowLf) {
        if (buffer.startsWith("\n")) buffer = buffer.slice(1);
        swallowLf = false;
        if (buffer.length === 0) break;
      }
      if (inPaste) {
        const end = buffer.indexOf(PASTE_END);
        if (end < 0) break;
        events.push({ type: "paste", text: normalizePastedText(buffer.slice(0, end)) });
        buffer = buffer.slice(end + PASTE_END.length);
        inPaste = false;
        continue;
      }
      if (buffer.startsWith(PASTE_START)) {
        buffer = buffer.slice(PASTE_START.length);
        inPaste = true;
        continue;
      }
      const first = buffer[0]!;
      if (first === "\x1b") {
        const result = parseEscape();
        if (result === null) break;
        buffer = buffer.slice(result.consumed);
        if (result.pasteStart === true) {
          inPaste = true;
        } else if (result.event !== null) {
          events.push(result.event);
        }
        if (result.swallowLfAfter === true) swallowLf = true;
        continue;
      }
      const firstCode = first.codePointAt(0) ?? 0;
      if (firstCode < 0x20 || firstCode === 0x7f) {
        const result = parseControl();
        buffer = buffer.slice(result.consumed);
        if (result.event !== null) events.push(result.event);
        if (result.swallowLfAfter === true) swallowLf = true;
        continue;
      }
      // Printable run up to the next ESC or control character.
      let end = 0;
      while (end < buffer.length) {
        const code = buffer.charCodeAt(end);
        if (code < 0x20 || code === 0x7f || code === 0x1b) break;
        end += 1;
      }
      let runEnd = end;
      if (end === buffer.length && end > 0) {
        const lastUnit = buffer.charCodeAt(end - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) runEnd = end - 1;
      }
      if (runEnd === 0) break;
      events.push({ type: "text", text: buffer.slice(0, runEnd) });
      buffer = buffer.slice(runEnd);
    }
    return events;
  }

  function flush(): KeyEvent[] {
    const events: KeyEvent[] = [];
    const rest = decoder.decode();
    if (rest.length > 0) buffer += rest;
    if (inPaste) {
      if (buffer.length > 0) {
        events.push({ type: "paste", text: normalizePastedText(buffer) });
      }
      buffer = "";
      inPaste = false;
      swallowLf = false;
      return events;
    }
    if (buffer.startsWith("\x1b")) {
      buffer = "";
      swallowLf = false;
      return [{ type: "escape" }];
    }
    if (buffer.length > 0) {
      events.push({ type: "text", text: buffer });
      buffer = "";
    }
    swallowLf = false;
    return events;
  }

  return { push, flush };
}
