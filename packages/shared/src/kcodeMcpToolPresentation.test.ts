import { describe, expect, it } from "vite-plus/test";

import {
  KCODE_MCP_TOOL_NAMES,
  resolveKCodeMcpSummaryAction,
  resolveKCodeMcpToolPresentation,
} from "./kcodeMcpToolPresentation.ts";

describe("resolveKCodeMcpToolPresentation", () => {
  it("recognizes every KCode tool across provider prefixes and completion suffixes", () => {
    for (const tool of KCODE_MCP_TOOL_NAMES) {
      const presentation = resolveKCodeMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__kcode__",
        "mcp__kcode__",
        "mcp__kcode__",
        "kcode.",
        "kcode.",
        "kcode-direct.",
        "mcp__kcode_code_direct__",
        "kcode_code/",
        "kcode:",
        "mcp_t3-code_",
        "KCode ",
        "kcode · ",
      ]) {
        expect(resolveKCodeMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveKCodeMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveKCodeMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveKCodeMcpSummaryAction("mcp__kcode__kcode_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveKCodeMcpSummaryAction("kcode_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveKCodeMcpSummaryAction("kcode_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveKCodeMcpSummaryAction("kcode_thread_configure", {})).toBe("thread-configuration");
    expect(resolveKCodeMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveKCodeMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
