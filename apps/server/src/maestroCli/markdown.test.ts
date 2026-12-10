import { describe, expect, it } from "vite-plus/test";

import { makeStyle, stripAnsi } from "./ansi.ts";
import { renderMarkdown, splitStableMarkdown } from "./markdown.ts";

const style = makeStyle(false);
const styled = makeStyle(true);
const render = (source: string, width = 40): string[] =>
  renderMarkdown(source, { width, style }).map((line) => stripAnsi(line));

describe("renderMarkdown blocks", () => {
  it("renders headings and wrapped paragraphs", () => {
    expect(render("# Title\n\nhello world this wraps")).toEqual([
      "# Title",
      "",
      "hello world this wraps",
    ]);
    expect(render("hello world this wraps", 12)).toEqual(["hello world", "this wraps"]);
  });

  it("renders nested and task lists", () => {
    const lines = render("- one\n  - nested\n- [ ] todo\n- [x] done\n\n1. first\n2. second");
    expect(lines).toContain("- one".replace("-", "•"));
    expect(lines.some((line) => line.includes("nested") && line.startsWith("  •"))).toBe(true);
    expect(lines.some((line) => line.includes("☐ todo"))).toBe(true);
    expect(lines.some((line) => line.includes("☑ done"))).toBe(true);
    expect(lines).toContain("1. first");
    expect(lines).toContain("2. second");
  });

  it("renders blockquotes and horizontal rules", () => {
    const lines = render("> quoted text\n\n---");
    expect(lines[0]).toBe("│ quoted text");
    expect(lines.some((line) => /^─+$/.test(line))).toBe(true);
  });

  it("renders fenced code with language and never wraps it", () => {
    const longLine = "x".repeat(50);
    const lines = render("```ts\nconst a = 1;\n" + longLine + "\n```", 20);
    expect(lines).toContain("ts");
    expect(lines.some((line) => line.includes("const a = 1;"))).toBe(true);
    expect(lines.some((line) => line.includes(longLine))).toBe(true);
  });

  it("renders an unclosed fence as code so far", () => {
    const lines = render("```\npartial code");
    expect(lines.some((line) => line.includes("partial code"))).toBe(true);
  });
});

describe("renderMarkdown inline", () => {
  it("strips emphasis, code and link markup to readable text", () => {
    const lines = render(
      "a **bold** and *italic* and `code` and [docs](https://example.com) and https://x.dev/a",
    );
    expect(lines.join(" ")).toContain("a bold and italic and code and docs (https://example.com)");
    expect(lines.join(" ")).toContain("https://x.dev/a");
  });

  it("renders unclosed emphasis literally", () => {
    expect(render("a **unclosed")).toEqual(["a **unclosed"]);
  });

  it("does not bleed a link style onto wrapped following lines", () => {
    const lines = renderMarkdown(
      "Some intro words [link](https://x.y/z) plus a long paragraph of plain words that keeps going and going",
      { width: 26, style: styled },
    );
    const linkLine = lines.findIndex((line) => stripAnsi(line).includes("(https://x.y/z)"));
    expect(linkLine).toBeGreaterThanOrEqual(0);
    for (const line of lines.slice(linkLine + 1)) {
      expect(line).not.toContain("\x1b[2m");
      expect(line).not.toContain("\x1b[4m");
    }
  });

  it("applies styles when colour is on", () => {
    const lines = renderMarkdown("**bold**", { width: 20, style: styled });
    expect(lines[0]).toContain("\x1b[1m");
    expect(stripAnsi(lines[0] ?? "")).toBe("bold");
  });
});

describe("renderMarkdown tables", () => {
  it("renders a GFM table with box borders that fit the width", () => {
    const lines = render("| Name | Value |\n| --- | --- |\n| alpha | 1 |\n| beta | 22 |", 30);
    expect(lines[0]).toBe("┌───────┬───────┐");
    expect(lines.join("\n")).toContain("alpha");
    expect(lines.at(-1)).toBe("└───────┴───────┘");
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(30);
  });

  it("renders a half table as text", () => {
    const lines = render("| Name | Value |\n| alpha | 1 |");
    expect(lines.join("\n")).toContain("| Name | Value |");
  });
});

describe("splitStableMarkdown", () => {
  it("splits after the last blank line outside a fence", () => {
    expect(splitStableMarkdown("one\n\ntwo\n\nthree")).toEqual({
      stable: "one\n\ntwo\n\n",
      tail: "three",
    });
    expect(splitStableMarkdown("no blank")).toEqual({ stable: "", tail: "no blank" });
  });

  it("does not split on blank lines inside a code fence", () => {
    const source = "before\n\n```\ncode\n\nstill code\n```\nafter";
    expect(splitStableMarkdown(source)).toEqual({
      stable: "before\n\n",
      tail: "```\ncode\n\nstill code\n```\nafter",
    });
  });
});
