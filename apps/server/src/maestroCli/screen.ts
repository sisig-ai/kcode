// Inline screen: committed lines scroll into the terminal scrollback once, and a live region
// at the bottom is erased and redrawn in place. The alternate screen is never used.

import {
  BRACKETED_PASTE_OFF,
  CLEAR_TO_END_OF_SCREEN,
  HIDE_CURSOR,
  SHOW_CURSOR,
  cursorUp,
  truncate,
  visibleWidth,
} from "./ansi.ts";

export interface ScreenTerminal {
  readonly write: (text: string) => void;
  readonly columns: number;
  readonly rows: number;
}

export interface LiveCursor {
  readonly row: number;
  readonly column: number;
}

const cursorRight = (columns: number): string =>
  columns <= 0 ? "" : `\x1b[${Math.floor(columns)}C`;

export class InlineScreen {
  private liveLines: string[] = [];
  private desiredCursorRow = 0;
  private desiredCursorColumn = 0;
  // What the last frame actually drew, so the next erase starts from the real cursor row.
  private drawnCount = 0;
  private drawnCursorRow = 0;

  private readonly terminal: ScreenTerminal;

  constructor(terminal: ScreenTerminal) {
    this.terminal = terminal;
  }

  setLive(lines: readonly string[], cursor: LiveCursor): void {
    const clipped = lines.map((line) => this.clipWidth(line));
    const maxRows = Math.max(1, Math.floor(this.terminal.rows));
    const dropped = Math.max(0, clipped.length - maxRows);
    this.liveLines = dropped > 0 ? clipped.slice(dropped) : clipped;
    this.desiredCursorRow = Math.max(0, cursor.row - dropped);
    this.desiredCursorColumn = Math.max(0, Math.floor(cursor.column));
  }

  flush(): void {
    this.terminal.write(this.frame([]));
  }

  commit(lines: readonly string[]): void {
    if (lines.length === 0) return;
    this.terminal.write(this.frame(lines.map((line) => this.clipWidth(line))));
  }

  clearViewport(headerLines: readonly string[]): void {
    this.terminal.write(
      this.frame(
        headerLines.map((line) => this.clipWidth(line)),
        true,
      ),
    );
  }

  handleResize(): void {
    // The terminal has reflowed at the new size; erase with the row the cursor was drawn at,
    // then redraw the (re-clipped) live region.
    this.liveLines = this.liveLines.map((line) => this.clipWidth(line));
    this.flush();
  }

  restoreText(): string {
    const erased = this.eraseText();
    this.drawnCount = 0;
    this.drawnCursorRow = 0;
    return `${erased}${BRACKETED_PASTE_OFF}${SHOW_CURSOR}`;
  }

  private clipWidth(line: string): string {
    const columns = Math.floor(this.terminal.columns);
    if (columns <= 0) return "";
    return visibleWidth(line) > columns ? truncate(line, columns) : line;
  }

  private eraseText(): string {
    if (this.drawnCount === 0) return "";
    return `${cursorUp(this.drawnCursorRow)}\r${CLEAR_TO_END_OF_SCREEN}`;
  }

  private frame(committed: readonly string[], clearViewport = false): string {
    const parts: string[] = [HIDE_CURSOR, this.eraseText()];
    if (clearViewport) parts.push("\x1b[2J\x1b[H");
    if (committed.length > 0) parts.push(committed.join("\r\n"), "\r\n");
    if (this.liveLines.length > 0) parts.push(this.liveLines.join("\r\n"));
    const count = this.liveLines.length;
    if (count > 0) {
      const up = count - 1 - this.desiredCursorRow;
      if (up > 0) parts.push(cursorUp(up));
      parts.push("\r", cursorRight(this.desiredCursorColumn));
    } else {
      parts.push("\r");
    }
    parts.push(SHOW_CURSOR);
    this.drawnCount = count;
    this.drawnCursorRow = count === 0 ? 0 : this.desiredCursorRow;
    return parts.join("");
  }
}
