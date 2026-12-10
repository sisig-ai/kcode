import { describe, expect, it } from "vite-plus/test";

import type { OrchestrationV2UserInputQuestion } from "@kcode/contracts";

import { makeStyle, stripAnsi } from "./ansi.ts";
import {
  approvalDecision,
  createApprovalPrompt,
  createFreeformPrompt,
  createSelectPrompt,
  createSecretPrompt,
  createUserInputPrompt,
  freeformReduce,
  renderFreeformPrompt,
  renderSecretPrompt,
  renderSelectPrompt,
  renderUserInputPrompt,
  secretReduce,
  selectReduce,
  userInputReduce,
} from "./inlinePrompts.ts";

const plain = makeStyle(false);
const renderOptions = { width: 60, style: plain };
const question = (
  fields: Partial<OrchestrationV2UserInputQuestion>,
): OrchestrationV2UserInputQuestion => ({
  id: "q1",
  header: "Scope",
  question: "Which scope?",
  options: [
    { label: "Private", description: "Only this repo", value: "private" },
    { label: "Public", description: "Everyone", value: "public" },
  ],
  ...fields,
});

describe("approval select", () => {
  it("defaults to the four approval choices and maps decisions", () => {
    let state = createApprovalPrompt("Run it?");
    expect(state.options.map((option) => option.value)).toEqual([
      "accept",
      "acceptForSession",
      "acceptAlways",
      "decline",
    ]);
    const rendered = renderSelectPrompt(state, renderOptions).map((line) => stripAnsi(line));
    expect(rendered[0]).toBe("Run it?");
    expect(rendered.join("\n")).toContain("❯ 1. Allow once");

    state = selectReduce(state, { type: "down" });
    state = selectReduce(state, { type: "enter" });
    expect(approvalDecision(state)).toBe("acceptForSession");
  });

  it("supports number keys and escape as cancel", () => {
    let state = createApprovalPrompt("Run it?");
    state = selectReduce(state, { type: "text", text: "4" });
    expect(approvalDecision(state)).toBe("decline");

    state = selectReduce(createApprovalPrompt("Run it?"), { type: "escape" });
    expect(approvalDecision(state)).toBe("cancel");
  });

  it("uses provider options when supplied", () => {
    const state = createApprovalPrompt("Run?", [
      { decision: "accept", label: "Yes" },
      { decision: "decline", label: "No way", warning: "It will stop" },
    ]);
    expect(state.options.map((option) => option.label)).toEqual(["Yes", "No way"]);
    expect(
      renderSelectPrompt(state, renderOptions)
        .map((line) => stripAnsi(line))
        .join("\n"),
    ).toContain("It will stop");
  });
});

describe("user input questions", () => {
  it("answers a single-select question with the option value", () => {
    let state = createUserInputPrompt([question({})]);
    state = userInputReduce(state, { type: "down" });
    state = userInputReduce(state, { type: "enter" });
    expect(state.result).toEqual({ status: "submitted", answers: { q1: "public" } });
  });

  it("answers by label when the option has no value", () => {
    let state = createUserInputPrompt([
      question({ options: [{ label: "Alpha", description: "first" }] }),
    ]);
    state = userInputReduce(state, { type: "enter" });
    expect(state.result).toEqual({ status: "submitted", answers: { q1: "Alpha" } });
  });

  it("toggles multi-select options with space and answers with an array", () => {
    let state = createUserInputPrompt([
      question({ id: "pick", multiSelect: true, minSelections: 2 }),
    ]);
    state = userInputReduce(state, { type: "enter" });
    expect(state.result).toBeNull();
    state = userInputReduce(state, { type: "text", text: " " });
    state = userInputReduce(state, { type: "down" });
    state = userInputReduce(state, { type: "text", text: " " });
    state = userInputReduce(state, { type: "enter" });
    expect(state.result).toEqual({
      status: "submitted",
      answers: { pick: ["private", "public"] },
    });
  });

  it("takes a custom answer through the Other row", () => {
    let state = createUserInputPrompt([question({})]);
    state = userInputReduce(state, { type: "down" });
    state = userInputReduce(state, { type: "down" });
    state = userInputReduce(state, { type: "enter" });
    expect(state.mode).toBe("other");
    state = userInputReduce(state, { type: "text", text: "somewhere else" });
    state = userInputReduce(state, { type: "enter" });
    expect(state.result).toEqual({
      status: "submitted",
      answers: { q1: "somewhere else" },
    });
  });

  it("advances one question at a time and cancels on escape", () => {
    let state = createUserInputPrompt([
      question({}),
      question({ id: "q2", header: "Next", question: "Second?" }),
    ]);
    const rendered = renderUserInputPrompt(state, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(rendered).toContain("(1/2)");
    expect(rendered).toContain("Other…");
    state = userInputReduce(state, { type: "enter" });
    expect(state.questionIndex).toBe(1);
    expect(state.result).toBeNull();
    state = userInputReduce(state, { type: "escape" });
    expect(state.result).toEqual({ status: "cancelled" });
  });
});

describe("select windowing, current mark and filtering", () => {
  const manyOptions = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      label: `Option ${index + 1}`,
      value: `v${index + 1}`,
    }));

  it("windows long lists, keeps the title, and scrolls to the selection", () => {
    const state = createSelectPrompt("Pick one", manyOptions(25), 24, { filterable: true });
    const lines = renderSelectPrompt(state, { width: 60, style: plain, rows: 12 }).map((line) =>
      stripAnsi(line),
    );
    expect(lines[0]).toBe("Pick one");
    expect(lines.filter((line) => line.includes("Option"))).toHaveLength(4);
    expect(lines.join("\n")).toContain("↑ 21 more");
    expect(lines.join("\n")).toContain("Option 25");
    expect(lines.join("\n")).not.toContain("Option 1");
  });

  it("marks the current option and preselects it", () => {
    const state = createSelectPrompt(
      "Pick",
      [
        { label: "Alpha", value: "a" },
        { label: "Beta", value: "b", current: true },
      ],
      1,
    );
    expect(state.selectedIndex).toBe(1);
    const rendered = renderSelectPrompt(state, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(rendered).toContain("Beta (current)");
  });

  it("filters by typed text, backspace widens, enter submits the filtered value", () => {
    let state = createSelectPrompt(
      "Pick",
      [
        { label: "Alpha", value: "a" },
        { label: "Beta", value: "b" },
        { label: "Alphabet", value: "ab" },
      ],
      0,
      { filterable: true },
    );
    state = selectReduce(state, { type: "text", text: "alp" });
    let rendered = renderSelectPrompt(state, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(rendered).toContain("Alpha");
    expect(rendered).toContain("Alphabet");
    expect(rendered).not.toContain("Beta");
    state = selectReduce(state, { type: "down" });
    state = selectReduce(state, { type: "enter" });
    expect(state.result).toEqual({ status: "submitted", value: "ab" });

    let widened = createSelectPrompt(
      "Pick",
      [
        { label: "Alpha", value: "a" },
        { label: "Beta", value: "b" },
      ],
      0,
      { filterable: true },
    );
    widened = selectReduce(widened, { type: "text", text: "zzz" });
    widened = selectReduce(widened, { type: "backspace" });
    widened = selectReduce(widened, { type: "backspace" });
    widened = selectReduce(widened, { type: "backspace" });
    rendered = renderSelectPrompt(widened, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(rendered).toContain("Beta");
  });

  it("shows a distinct user-input description inline and hides a label-equal one", () => {
    const state = createUserInputPrompt([
      question({
        options: [
          { label: "Strict schemas (Recommended)", description: "Strict schemas (Recommended)" },
          { label: "Loose schemas", description: "Accept extra fields" },
        ],
      }),
    ]);
    const lines = renderUserInputPrompt(state, renderOptions).map((line) => stripAnsi(line));
    const strict = lines.find((line) => line.includes("Strict schemas"))!;
    expect(strict).toBe("❯ Strict schemas (Recommended)");
    const loose = lines.find((line) => line.includes("Loose schemas"))!;
    expect(loose).toContain("Accept extra fields");
  });
});

describe("freeform and secret prompts", () => {
  it("edits and submits freeform text", () => {
    let state = createFreeformPrompt("Name?");
    state = freeformReduce(state, { type: "text", text: "abc" });
    state = freeformReduce(state, { type: "left" });
    state = freeformReduce(state, { type: "text", text: "X" });
    expect(state.value).toBe("abXc");
    expect(
      renderFreeformPrompt(state, renderOptions)
        .map((line) => stripAnsi(line))
        .join("\n"),
    ).toContain("abXc");
    state = freeformReduce(state, { type: "enter" });
    expect(state.result).toEqual({ status: "submitted", value: "abXc" });
  });

  it("masks secret input and never renders the value", () => {
    let state = createSecretPrompt("API key?", "sk-...");
    const initial = renderSecretPrompt(state, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(initial).toContain("sk-...");

    state = secretReduce(state, { type: "text", text: "hunter2" });
    const rendered = renderSecretPrompt(state, renderOptions)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(rendered).not.toContain("hunter2");
    expect(rendered).toContain("•••••••");

    state = secretReduce(state, { type: "enter" });
    expect(state.result).toEqual({ status: "submitted", value: "hunter2" });
  });

  it("cancels secret input on escape", () => {
    const state = secretReduce(createSecretPrompt("Key?"), { type: "escape" });
    expect(state.result).toEqual({ status: "cancelled" });
  });
});
