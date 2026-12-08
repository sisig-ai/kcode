import { describe, expect, it } from "@effect/vitest";

import {
  ADVISOR_DEFAULT_REQUEST,
  ADVISOR_DIGEST_MAX_CHARS,
  buildAdvisorPrompt,
} from "./advisorPrompt.ts";

describe("buildAdvisorPrompt", () => {
  it("always includes the thread goal and says it cannot run tools", () => {
    const prompt = buildAdvisorPrompt({
      title: "Fix the parser",
      goal: "Make the parser accept tabs.",
      items: [],
    });
    expect(prompt).toContain("Make the parser accept tabs.");
    expect(prompt).toContain("You cannot run tools");
    expect(prompt).toContain(ADVISOR_DEFAULT_REQUEST);
  });

  it("keeps the newest items when the digest is over budget", () => {
    const items = Array.from({ length: 60 }, (_, index) => ({
      label: "command_execution",
      text: `item-${index} ${"x".repeat(1_500)}`,
    }));
    const prompt = buildAdvisorPrompt({
      title: "Long thread",
      goal: "Ship it.",
      items,
      question: "What next?",
    });
    expect(prompt).toContain("item-59");
    expect(prompt).not.toContain("item-0 ");
    expect(prompt.length).toBeLessThanOrEqual(ADVISOR_DIGEST_MAX_CHARS + 4_000);
  });

  it("puts the question and focus after the transcript", () => {
    const prompt = buildAdvisorPrompt({
      title: "Parser",
      goal: "Fix it.",
      items: [{ label: "assistant_message", text: "I changed the lexer." }],
      question: "Is the lexer right?",
      focus: "lexer",
    });
    expect(prompt.indexOf("[assistant_message]")).toBeLessThan(prompt.indexOf("Question:"));
    expect(prompt).toContain("Is the lexer right?");
    expect(prompt).toContain("Focus:\nlexer");
  });
});
