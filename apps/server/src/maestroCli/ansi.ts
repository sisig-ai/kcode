// Pure ANSI styling and visible-text layout helpers. No I/O, no timers.

export type StyleFunction = (text: string) => string;

export interface Style {
  readonly enabled: boolean;
  readonly bold: StyleFunction;
  readonly dim: StyleFunction;
  readonly italic: StyleFunction;
  readonly underline: StyleFunction;
  readonly inverse: StyleFunction;
  readonly strikethrough: StyleFunction;
  readonly accent: StyleFunction;
  readonly green: StyleFunction;
  readonly red: StyleFunction;
  readonly yellow: StyleFunction;
  readonly cyan: StyleFunction;
  readonly gray: StyleFunction;
}

const RESET = "\x1b[0m";

function wrapWith(code: string): StyleFunction {
  return (text: string) => (text.length === 0 ? text : `${code}${text}${RESET}`);
}

function identity(text: string): string {
  return text;
}

export function makeStyle(colorEnabled: boolean): Style {
  if (!colorEnabled) {
    return {
      enabled: false,
      bold: identity,
      dim: identity,
      italic: identity,
      underline: identity,
      inverse: identity,
      strikethrough: identity,
      accent: identity,
      green: identity,
      red: identity,
      yellow: identity,
      cyan: identity,
      gray: identity,
    };
  }
  return {
    enabled: true,
    bold: wrapWith("\x1b[1m"),
    dim: wrapWith("\x1b[2m"),
    italic: wrapWith("\x1b[3m"),
    underline: wrapWith("\x1b[4m"),
    inverse: wrapWith("\x1b[7m"),
    strikethrough: wrapWith("\x1b[9m"),
    // 256-colour Claude orange.
    accent: wrapWith("\x1b[38;5;208m"),
    green: wrapWith("\x1b[32m"),
    red: wrapWith("\x1b[31m"),
    yellow: wrapWith("\x1b[33m"),
    cyan: wrapWith("\x1b[36m"),
    gray: wrapWith("\x1b[90m"),
  };
}

export const HIDE_CURSOR = "\x1b[?25l";
export const SHOW_CURSOR = "\x1b[?25h";
export const CLEAR_TO_END_OF_SCREEN = "\x1b[J";
export const BRACKETED_PASTE_ON = "\x1b[?2004h";
export const BRACKETED_PASTE_OFF = "\x1b[?2004l";

export function cursorUp(count: number): string {
  const lines = Math.max(0, Math.floor(count));
  return lines === 0 ? "" : `\x1b[${lines}A`;
}

const ANSI_PATTERN = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    (cp >= 0x17000 && cp <= 0x187f7) ||
    (cp >= 0x18800 && cp <= 0x18cd5) ||
    (cp >= 0x18d00 && cp <= 0x18d08) ||
    (cp >= 0x1a000 && cp <= 0x1aaff) ||
    (cp >= 0x1b000 && cp <= 0x1b152) ||
    (cp >= 0x1b164 && cp <= 0x1b167) ||
    (cp >= 0x1b170 && cp <= 0x1b2fb) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

const COMBINING = /[\p{Mn}\p{Me}]/u;
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

// Width of one code point in terminal cells. `state` carries the previous code point so
// zero-width joiner sequences, flags, keycaps and emoji modifiers count once.
interface WidthState {
  prevCodePoint: number;
  beforePrevCodePoint: number;
  zwjJoins: boolean;
  lastWidth: number;
  regionalCount: number;
}

function newWidthState(): WidthState {
  return {
    prevCodePoint: -1,
    beforePrevCodePoint: -1,
    zwjJoins: false,
    lastWidth: 0,
    regionalCount: 0,
  };
}

function isEmojiBase(cp: number): boolean {
  return (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2300 && cp <= 0x23ff)
  );
}

function noteCodePoint(state: WidthState, cp: number, width: number): void {
  if (cp === 0x200d) {
    state.zwjJoins = isEmojiBase(state.prevCodePoint) || isEmojiBase(state.beforePrevCodePoint);
  }
  const isRegional = cp >= 0x1f1e6 && cp <= 0x1f1ff;
  if (isRegional) {
    state.regionalCount += 1;
  } else if (width > 0) {
    state.regionalCount = 0;
  }
  if (width > 0) state.lastWidth = width;
  state.beforePrevCodePoint = state.prevCodePoint;
  state.prevCodePoint = cp;
}

function codePointWidth(cp: number, ch: string, state: WidthState): number {
  if (cp === 0x200d) return 0;
  if (state.prevCodePoint === 0x200d && state.zwjJoins) return 0;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return 0;
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0;
  if (cp >= 0x1160 && cp <= 0x11ff) return 0;
  if (cp === 0x20e3) return state.lastWidth === 1 ? 1 : 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return state.regionalCount % 2 === 0 ? 2 : 0;
  if (COMBINING.test(ch)) return 0;
  if (CONTROL_OR_FORMAT.test(ch)) return 0;
  if (isWideCodePoint(cp)) return 2;
  return 1;
}

function widthsOf(text: string): Array<{ ch: string; start: number; width: number; cp: number }> {
  const result: Array<{ ch: string; start: number; width: number; cp: number }> = [];
  const state = newWidthState();
  let index = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const width = codePointWidth(cp, ch, state);
    noteCodePoint(state, cp, width);
    result.push({ ch, start: index, width, cp });
    index += ch.length;
  }
  return result;
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let total = 0;
  for (const entry of widthsOf(plain)) total += entry.width;
  return total;
}

interface Token {
  readonly ansi: string;
  readonly ch: string;
  readonly width: number;
}

const TOKEN_PATTERN = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/y;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const state = newWidthState();
  let index = 0;
  let pendingAnsi = "";
  while (index < text.length) {
    TOKEN_PATTERN.lastIndex = index;
    const match = TOKEN_PATTERN.exec(text);
    if (match !== null && match.index === index) {
      pendingAnsi += match[0];
      index += match[0].length;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(index) ?? 0);
    const cp = ch.codePointAt(0) ?? 0;
    const width = codePointWidth(cp, ch, state);
    noteCodePoint(state, cp, width);
    tokens.push({ ansi: pendingAnsi, ch, width });
    pendingAnsi = "";
    index += ch.length;
  }
  if (pendingAnsi.length > 0) tokens.push({ ansi: pendingAnsi, ch: "", width: 0 });
  return tokens;
}

const SGR_PATTERN = /\x1b\[([0-9;:?]*)m/g;

function applyAnsiToActive(ansi: string, active: string[]): void {
  for (const match of ansi.matchAll(SGR_PATTERN)) {
    const params = match[1] ?? "";
    if (params === "" || params === "0") {
      active.length = 0;
    } else if (!active.includes(match[0])) {
      active.push(match[0]);
    }
  }
}

function renderTokens(lines: Token[][]): string[] {
  const active: string[] = [];
  const output: string[] = [];
  for (const lineTokens of lines) {
    // A reset carried by the first token ends the reopened styles before any text prints.
    const first = lineTokens[0];
    if (first !== undefined) applyAnsiToActive(first.ansi, active);
    let line = active.length > 0 ? active.join("") : "";
    for (const token of lineTokens) {
      line += token.ansi + token.ch;
      applyAnsiToActive(token.ansi, active);
    }
    if (active.length > 0) line += RESET;
    output.push(line);
  }
  return output;
}

function hardBreakWord(word: Token[], width: number, lines: Token[][]): Token[] {
  let chunk: Token[] = [];
  let chunkWidth = 0;
  for (const token of word) {
    if (token.width > 0 && chunkWidth > 0 && chunkWidth + token.width > width) {
      lines.push(chunk);
      chunk = [];
      chunkWidth = 0;
    }
    chunk.push(token);
    chunkWidth += token.width;
  }
  return chunk;
}

function wrapLine(line: string, width: number, out: Token[][]): void {
  const tokens = tokenize(line.replaceAll("\t", " "));
  const words: Token[][] = [];
  const separators: Token[][] = [];
  let word: Token[] = [];
  let separator: Token[] = [];
  let seenWord = false;
  for (const token of tokens) {
    if (token.ch === " " && token.width === 1) {
      if (word.length > 0) {
        words.push(word);
        word = [];
      }
      if (seenWord) separator.push(token);
    } else {
      if (word.length === 0 && separator.length > 0) {
        separators.push(separator);
        separator = [];
      }
      seenWord = true;
      word.push(token);
    }
  }
  if (word.length > 0) words.push(word);
  if (words.length === 0) {
    out.push(tokens.filter((token) => token.ch !== "").length === 0 ? [] : tokens);
    return;
  }

  const wordWidth = (tokensInWord: Token[]): number =>
    tokensInWord.reduce((sum, token) => sum + token.width, 0);

  let current: Token[] = [];
  let currentWidth = 0;
  const placeWord = (wordTokens: Token[]): void => {
    if (wordWidth(wordTokens) <= width) {
      current = [...wordTokens];
      currentWidth = wordWidth(wordTokens);
      return;
    }
    current = hardBreakWord(wordTokens, width, out);
    currentWidth = wordWidth(current);
  };

  // A dropped separator (the wrap point) can carry the codes that end a style, such as the
  // reset after a link's dim URL. Move its ANSI onto the next word so the style cannot bleed
  // onto the following line.
  const ansiOf = (tokens: Token[]): string => tokens.map((token) => token.ansi).join("");
  const prependAnsi = (wordTokens: Token[], ansi: string): Token[] =>
    ansi.length === 0 || wordTokens.length === 0
      ? wordTokens
      : [{ ...wordTokens[0]!, ansi: ansi + wordTokens[0]!.ansi }, ...wordTokens.slice(1)];

  for (let i = 0; i < words.length; i += 1) {
    const wordTokens = words[i]!;
    const separatorTokens = i > 0 ? (separators[i - 1] ?? []) : [];
    const separatorWidth = wordWidth(separatorTokens);
    if (current.length === 0) {
      placeWord(prependAnsi(wordTokens, ansiOf(separatorTokens)));
    } else if (currentWidth + separatorWidth + wordWidth(wordTokens) <= width) {
      current = [...current, ...separatorTokens, ...wordTokens];
      currentWidth += separatorWidth + wordWidth(wordTokens);
    } else {
      out.push(current);
      placeWord(prependAnsi(wordTokens, ansiOf(separatorTokens)));
    }
  }
  if (separator.length > 0 && current.length > 0) {
    current = [...current, { ansi: ansiOf(separator), ch: "", width: 0 }];
  }
  out.push(current);
}

export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const tokenLines: Token[][] = [];
  for (const line of text.split("\n")) wrapLine(line, limit, tokenLines);
  return renderTokens(tokenLines);
}

export function truncate(text: string, width: number): string {
  const limit = Math.floor(width);
  if (limit <= 0) return "";
  if (visibleWidth(text) <= limit) return text;
  if (limit === 1) return "…";
  const budget = limit - 1;
  const tokens = tokenize(text);
  let used = 0;
  let result = "";
  let sawAnsi = false;
  for (const token of tokens) {
    if (token.width > 0 && used + token.width > budget) break;
    result += token.ansi + token.ch;
    if (token.ansi.length > 0) sawAnsi = true;
    used += token.width;
  }
  result += "…";
  if (sawAnsi) result += RESET;
  return result;
}
