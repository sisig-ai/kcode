import { describe, expect, it } from "vite-plus/test";

import { makeStyle, stripAnsi, truncate, visibleWidth, wrapText } from "./ansi.ts";

const styled = makeStyle(true);
const plain = makeStyle(false);

describe("makeStyle", () => {
  it("returns input unchanged when colour is off", () => {
    expect(plain.bold("x")).toBe("x");
    expect(plain.accent("x")).toBe("x");
    expect(plain.enabled).toBe(false);
  });

  it("wraps with codes and reset when colour is on", () => {
    expect(styled.bold("x")).toBe("\x1b[1mx\x1b[0m");
    expect(styled.accent("x")).toContain("38;5;208");
    expect(styled.green("")).toBe("");
  });
});

describe("visibleWidth", () => {
  it("ignores ANSI escapes", () => {
    expect(visibleWidth(styled.bold("abc"))).toBe(3);
    expect(stripAnsi(styled.bold("abc"))).toBe("abc");
  });

  it("counts combining marks and joiners as zero", () => {
    expect(visibleWidth("e\u0301")).toBe(1);
    expect(visibleWidth("a\u200db")).toBe(2);
  });

  it("counts wide CJK and emoji as two", () => {
    expect(visibleWidth("你好")).toBe(4);
    expect(visibleWidth("😀")).toBe(2);
    expect(visibleWidth("👨‍👩‍👧")).toBe(2);
    expect(visibleWidth("🇺🇸")).toBe(2);
  });
});

describe("wrapText", () => {
  it("wraps on words and hard-breaks long words", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapText("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  });

  it("keeps styles intact across wrapped lines", () => {
    const wrapped = wrapText(styled.bold("one two three"), 7);
    expect(wrapped.map((line) => stripAnsi(line))).toEqual(["one two", "three"]);
    expect(wrapped[0]).toContain("\x1b[0m");
    expect(wrapped[1]?.startsWith("\x1b[1m")).toBe(true);
  });

  it("does not bleed a link style onto lines after the wrap point", () => {
    const text = `${styled.underline("link")} ${styled.dim("(https://x.y/z)")} plus a long plain paragraph that keeps going`;
    const wrapped = wrapText(`Some ${text}`, 26);
    const afterLink = wrapped.findIndex((line) => stripAnsi(line).includes("(https://x.y/z)"));
    expect(afterLink).toBeGreaterThanOrEqual(0);
    for (const line of wrapped.slice(afterLink + 1)) {
      expect(line).not.toContain("\x1b[2m");
      expect(line).not.toContain("\x1b[4m");
    }
    expect(wrapped.map((line) => stripAnsi(line)).join(" ")).toContain(
      "plus a long plain paragraph",
    );
  });

  it("preserves explicit newlines and empty lines", () => {
    expect(wrapText("a\n\nb", 10)).toEqual(["a", "", "b"]);
    expect(wrapText("", 10)).toEqual([""]);
  });
});

describe("truncate", () => {
  it("truncates by visible width with an ellipsis", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
    expect(truncate("你好世界", 5)).toBe("你好…");
    expect(truncate("abc", 0)).toBe("");
  });

  it("does not count ANSI codes toward the width", () => {
    const cut = truncate(styled.red("abcdef"), 4);
    expect(stripAnsi(cut)).toBe("abc…");
    expect(cut.endsWith("\x1b[0m")).toBe(true);
  });
});
