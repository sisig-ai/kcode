import { describe, expect, it } from "vite-plus/test";

import { normalizeKcodeMcpToolName } from "./kcodeMcpToolName.ts";

const knownTools = new Set([
  "suite_wiki_search",
  "suite_kanban_search",
  "kcode_environment_links",
  "kcode_thread_search",
  "kcode_project_list",
  "kcode_thread_launch",
  "tool_batch",
  "tool_call",
  "tool_search",
  "delegate_task",
]);

const normalize = (rawName: string) =>
  normalizeKcodeMcpToolName(rawName, (name) => knownTools.has(name));

describe("normalizeKcodeMcpToolName", () => {
  it.each([...knownTools])("leaves bare name %s unchanged", (name) => {
    expect(normalize(name)).toBe(name);
  });

  it("trims surrounding whitespace", () => {
    expect(normalize("  kcode_thread_search  ")).toBe("kcode_thread_search");
    expect(normalize("\tsuite_kanban_search\n")).toBe("suite_kanban_search");
  });

  it.each([
    "mcp__kcode__",
    "mcp__kcode-direct__",
    "mcp_kcode_",
    "kcode:",
    "kcode/",
    "kcode.",
    "kcode-direct:",
    "kcode-direct/",
    "kcode-direct.",
    "kcode-0123456789abcdef_",
  ])("strips %s prefix from known tools", (prefix) => {
    expect(normalize(`${prefix}suite_kanban_search`)).toBe("suite_kanban_search");
    expect(normalize(`${prefix}kcode_environment_links`)).toBe("kcode_environment_links");
  });

  it.each([
    ["kcode_suite_kanban_search", "suite_kanban_search"],
    ["kcode_kcode_environment_links", "kcode_environment_links"],
    ["kcode_not_a_tool", "kcode_not_a_tool"],
    ["mcp__kcode__tool_batch", "tool_batch"],
    ["mcp__kcode__tool_call", "tool_call"],
    ["kcode.tool_search", "tool_search"],
    ["mcp__github__create_issue", "mcp__github__create_issue"],
    ["mcp__macmini__kcode_thread_list", "mcp__macmini__kcode_thread_list"],
    ["mcp__kcode_evil__suite_wiki_search", "mcp__kcode_evil__suite_wiki_search"],
    ["mcp__kcodex__x", "mcp__kcodex__x"],
    ["github.suite_wiki_search", "github.suite_wiki_search"],
    ["mcp__kcode__mcp__kcode__suite_wiki_search", "mcp__kcode__suite_wiki_search"],
    ["kcode-0123456789ABCDEF_x", "kcode-0123456789ABCDEF_x"],
    ["kcode-0123_x", "kcode-0123_x"],
  ] as const)("%s normalizes to %s", (rawName, expected) => {
    expect(normalize(rawName)).toBe(expected);
  });
});
