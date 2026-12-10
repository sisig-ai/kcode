import { describe, expect, it } from "vite-plus/test";

import { createKeyParser } from "./keys.ts";

describe("createKeyParser text and controls", () => {
  it("coalesces printable runs and handles enter, tab and backspace", () => {
    const parser = createKeyParser();
    expect(parser.push("héllo")).toEqual([{ type: "text", text: "héllo" }]);
    expect(parser.push("\r")).toEqual([{ type: "enter" }]);
    expect(parser.push("\t")).toEqual([{ type: "tab" }]);
    expect(parser.push("\x7f")).toEqual([{ type: "backspace" }]);
    expect(parser.push("\x1b[Z")).toEqual([{ type: "shift-tab" }]);
  });

  it("maps control bytes to ctrl events", () => {
    const parser = createKeyParser();
    expect(parser.push("\x01\x03\x17")).toEqual([
      { type: "ctrl", key: "a" },
      { type: "ctrl", key: "c" },
      { type: "ctrl", key: "w" },
    ]);
  });

  it("does not double-enter on CRLF split across chunks", () => {
    const parser = createKeyParser();
    expect(parser.push("\r")).toEqual([{ type: "enter" }]);
    expect(parser.push("\n")).toEqual([]);
  });
});

describe("createKeyParser sequences", () => {
  it("parses arrows, home, end and delete", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual([
      { type: "up" },
      { type: "down" },
      { type: "right" },
      { type: "left" },
    ]);
    expect(parser.push("\x1b[H\x1b[F\x1b[3~")).toEqual([
      { type: "home" },
      { type: "end" },
      { type: "delete" },
    ]);
  });

  it("parses alt and ctrl word motions in CSI and SS3 forms", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1bb\x1bf")).toEqual([{ type: "alt-left" }, { type: "alt-right" }]);
    expect(parser.push("\x1b[1;3D\x1b[1;3C")).toEqual([
      { type: "alt-left" },
      { type: "alt-right" },
    ]);
    expect(parser.push("\x1b[1;5D\x1b[1;5C")).toEqual([
      { type: "ctrl-left" },
      { type: "ctrl-right" },
    ]);
    expect(parser.push("\x1bOD")).toEqual([{ type: "left" }]);
  });

  it("handles sequences split across chunks", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b[")).toEqual([]);
    expect(parser.push("1;5")).toEqual([]);
    expect(parser.push("C")).toEqual([{ type: "ctrl-right" }]);
  });

  it("parses shift-enter and alt-enter variants", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b\r")).toEqual([{ type: "alt-enter" }]);
    expect(parser.push("\x1b[13;2u")).toEqual([{ type: "shift-enter" }]);
    expect(parser.push("\x1b[27;3;13~")).toEqual([{ type: "alt-enter" }]);
    expect(parser.push("\x1b[13;3u")).toEqual([{ type: "alt-enter" }]);
  });
});

describe("createKeyParser escape and paste", () => {
  it("holds a lone ESC until flush, then emits escape", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b")).toEqual([]);
    expect(parser.flush()).toEqual([{ type: "escape" }]);
  });

  it("does not emit escape for a completed sequence after a lone ESC prefix", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b")).toEqual([]);
    expect(parser.push("[A")).toEqual([{ type: "up" }]);
    expect(parser.flush()).toEqual([]);
  });

  it("delivers bracketed paste as one event with newlines intact", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b[200~line one\r\nline two\x1b[201~")).toEqual([
      { type: "paste", text: "line one\nline two" },
    ]);
  });

  it("handles paste markers split across chunks", () => {
    const parser = createKeyParser();
    expect(parser.push("\x1b[20")).toEqual([]);
    expect(parser.push("0~ab")).toEqual([]);
    expect(parser.push("c\x1b[20")).toEqual([]);
    expect(parser.push("1~d")).toEqual([
      { type: "paste", text: "abc" },
      { type: "text", text: "d" },
    ]);
  });

  it("decodes UTF-8 split across byte chunks", () => {
    const parser = createKeyParser();
    const bytes = new TextEncoder().encode("é");
    expect(parser.push(bytes.slice(0, 1))).toEqual([]);
    expect(parser.push(bytes.slice(1))).toEqual([{ type: "text", text: "é" }]);
  });
});
