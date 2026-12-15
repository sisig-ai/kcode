import { describe, expect, it } from "@effect/vitest";
import type { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { resolveFeedbackSubject } from "./FeedbackReport.ts";

const listedPaths = (command: Command.Command.Any, prefix: string): ReadonlyArray<string> => {
  const path = prefix === "" ? command.name : `${prefix} ${command.name}`;
  return [
    path,
    ...command.subcommands.flatMap((group) =>
      group.commands
        .filter((child) => !child.unlisted)
        .flatMap((child) => listedPaths(child, path)),
    ),
  ];
};

describe("resolveFeedbackSubject", () => {
  it("keeps every listed kcode command as the subject", () => {
    const paths = listedPaths(makeCli({ cloudEnabled: true }), "");
    expect(paths).toContain("kcode thread send");
    expect(paths.filter((path) => resolveFeedbackSubject(path, []) !== path)).toEqual([]);
  });

  it("resolves an unlisted KCode tool under single- or double-underscore prefixes", () => {
    const tools = ["kcode_feedback", "tool_search", "tool_call"];
    for (const [name, subject] of [
      ["mcp_kcode_tool_search", "tool_search"],
      ["kcode_feedback", "kcode_feedback"],
      ["mcp__kcode__kcode_feedback", "kcode_feedback"],
      ["kcode_kcode_feedback", "kcode_feedback"],
      ["kcode-direct.tool_call", "tool_call"],
      ["mcp_kcode_not_a_tool", "general"],
      ["kcode-thread_1_not_a_tool", "general"],
    ] as const) {
      expect(resolveFeedbackSubject(name, tools), name).toBe(subject);
    }
  });
});
