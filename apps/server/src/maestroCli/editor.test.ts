import { describe, expect, it } from "vite-plus/test";

import {
  createEditorState,
  editorActionForKey,
  editorReduce,
  layoutEditor,
  shouldContinueLine,
  type EditorAction,
} from "./editor.ts";

const apply = (initial: string, ...actions: EditorAction[]): ReturnType<typeof createEditorState> =>
  actions.reduce(editorReduce, createEditorState(initial));

describe("editorReduce editing", () => {
  it("inserts, pastes without submitting and deletes by code point", () => {
    expect(apply("", { type: "insert", text: "ab" }).text).toBe("ab");
    const pasted = apply("x", { type: "paste", text: "line1\nline2" });
    expect(pasted.text).toBe("xline1\nline2");
    expect(pasted.history).toEqual([]);
    expect(apply("a😀b", { type: "left" }, { type: "backspace" }).text).toBe("ab");
  });

  it("moves by line and kills to line bounds", () => {
    const state = apply("one two\nthree four", { type: "up" });
    expect(state.cursor).toBe(7);
    expect(apply("hello world", { type: "left" }, { type: "kill-to-start" }).text).toBe("d");
    expect(apply("hello world", { type: "home" }, { type: "kill-to-end" }).text).toBe("");
    expect(apply("one\ntwo", { type: "up" }, { type: "kill-to-end" }).text).toBe("one\ntwo");
  });

  it("moves and deletes by word", () => {
    expect(apply("foo bar baz", { type: "word-left" }).cursor).toBe(8);
    expect(apply("foo bar", { type: "home" }, { type: "word-right" }).cursor).toBe(3);
    expect(apply("foo bar  ", { type: "delete-word-back" }).text).toBe("foo ");
  });

  it("turns backslash-enter into a newline", () => {
    const state = createEditorState("abc\\");
    expect(shouldContinueLine(state)).toBe(true);
    expect(shouldContinueLine(createEditorState("abc"))).toBe(false);
    const next = editorReduce(state, { type: "newline" });
    expect(next.text).toBe("abc\n");
    expect(next.cursor).toBe(4);
  });
});

describe("editorReduce history", () => {
  it("recalls entries, keeps the draft and dedupes consecutive submits", () => {
    let state = apply("", { type: "insert", text: "first" }, { type: "submit" });
    state = editorReduce(state, { type: "insert", text: "second" });
    state = editorReduce(state, { type: "submit" });
    state = editorReduce(state, { type: "submit" });
    expect(state.history).toEqual(["first", "second"]);
    state = editorReduce(state, { type: "insert", text: "draft" });
    state = editorReduce(state, { type: "history-prev" });
    expect(state.text).toBe("second");
    state = editorReduce(state, { type: "history-prev" });
    expect(state.text).toBe("first");
    state = editorReduce(state, { type: "history-next" });
    expect(state.text).toBe("second");
    state = editorReduce(state, { type: "history-next" });
    expect(state.text).toBe("draft");
  });

  it("navigates history only from the first and last lines on up and down", () => {
    const withHistory = { ...createEditorState("older"), history: ["older"] };
    const firstLine = { ...withHistory, text: "line1\nline2", cursor: 2 };
    expect(editorReduce(firstLine, { type: "up" }).text).toBe("older");
    const middle = { ...withHistory, text: "line1\nline2\nline3", cursor: 8 };
    expect(editorReduce(middle, { type: "up" }).text).toBe("line1\nline2\nline3");
    expect(editorReduce(middle, { type: "up" }).cursor).toBe(2);
  });
});

describe("editorActionForKey and layoutEditor", () => {
  it("maps keys and leaves enter and tab to the caller", () => {
    expect(editorActionForKey({ type: "text", text: "a" })).toEqual({ type: "insert", text: "a" });
    expect(editorActionForKey({ type: "alt-enter" })).toEqual({ type: "newline" });
    expect(editorActionForKey({ type: "ctrl", key: "w" })).toEqual({ type: "delete-word-back" });
    expect(editorActionForKey({ type: "enter" })).toBeNull();
    expect(editorActionForKey({ type: "tab" })).toBeNull();
    expect(editorActionForKey({ type: "ctrl", key: "c" })).toBeNull();
  });

  it("lays out wrapped lines with the cursor row and column", () => {
    const state = createEditorState("hello world");
    const layout = layoutEditor(state, 10, "❯ ");
    expect(layout.lines).toEqual(["❯ hello", "  world"]);
    expect(layout.cursorRow).toBe(1);
    expect(layout.cursorColumn).toBe(7);
  });

  it("keeps the cursor on the same logical line after wrapping", () => {
    const state = { ...createEditorState("hello world"), cursor: 5 };
    const layout = layoutEditor(state, 10, "❯ ");
    expect(layout.cursorRow).toBe(0);
    expect(layout.cursorColumn).toBe(7);
  });
});
