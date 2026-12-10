import { describe, expect, it } from "vite-plus/test";

import { stripAnsi, visibleWidth } from "./ansi.ts";
import { InlineScreen, type ScreenTerminal } from "./screen.ts";

class FakeTerminal implements ScreenTerminal {
  readonly writes: string[] = [];
  columns = 20;
  rows = 5;
  readonly write = (text: string): void => {
    this.writes.push(text);
  };
  get text(): string {
    return this.writes.join("");
  }
}

describe("InlineScreen", () => {
  it("draws the live region and erases it on the next frame", () => {
    const terminal = new FakeTerminal();
    const screen = new InlineScreen(terminal);
    screen.setLive(["one", "two"], { row: 1, column: 3 });
    screen.flush();
    expect(stripAnsi(terminal.text)).toContain("one\r\ntwo");
    const first = terminal.writes.length;
    screen.setLive(["three"], { row: 0, column: 5 });
    screen.flush();
    const frame = terminal.writes.slice(first).join("");
    expect(frame).toContain("\x1b[1A");
    expect(frame).toContain("\r\x1b[J");
    expect(stripAnsi(frame)).toContain("three");
  });

  it("commits lines above the live region without drawing them again", () => {
    const terminal = new FakeTerminal();
    const screen = new InlineScreen(terminal);
    screen.setLive(["prompt"], { row: 0, column: 6 });
    screen.flush();
    screen.commit(["committed line"]);
    const committed = terminal.writes.at(-1) ?? "";
    expect(stripAnsi(committed)).toContain("committed line");
    expect(stripAnsi(committed)).toContain("prompt");
    screen.flush();
    const redraw = terminal.writes.at(-1) ?? "";
    expect(stripAnsi(redraw)).not.toContain("committed line");
  });

  it("clips the live region to the terminal height and width", () => {
    const terminal = new FakeTerminal();
    const screen = new InlineScreen(terminal);
    screen.setLive(
      Array.from({ length: 20 }, (_, index) => `line ${index} ${"x".repeat(40)}`),
      { row: 19, column: 4 },
    );
    screen.flush();
    const frame = stripAnsi(terminal.writes.at(-1) ?? "");
    const lines = frame.replaceAll("\x1b[?25l", "").replaceAll("\x1b[?25h", "").split("\r\n");
    expect(lines.length).toBeLessThanOrEqual(5);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
  });

  it("restore ends with bracketed-paste-off and show-cursor after erasing", () => {
    const terminal = new FakeTerminal();
    const screen = new InlineScreen(terminal);
    screen.setLive(["live"], { row: 0, column: 4 });
    screen.flush();
    const restored = screen.restoreText();
    expect(restored.endsWith("\x1b[?2004l\x1b[?25h")).toBe(true);
    expect(restored).toContain("\x1b[J");
  });

  it("clears the viewport for /clear without the alternate screen", () => {
    const terminal = new FakeTerminal();
    const screen = new InlineScreen(terminal);
    screen.setLive(["input"], { row: 0, column: 5 });
    screen.clearViewport(["header"]);
    const frame = terminal.writes.at(-1) ?? "";
    expect(frame).toContain("\x1b[2J\x1b[H");
    expect(frame).not.toContain("\x1b[?1049h");
    expect(frame).not.toContain("\x1b[3J");
  });
});
