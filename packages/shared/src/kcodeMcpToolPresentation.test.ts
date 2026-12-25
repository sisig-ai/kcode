import { describe, expect, it } from "vite-plus/test";

import {
  KCODE_MCP_TOOL_NAMES,
  resolveKCodeMcpSummaryAction,
  resolveKCodeMcpToolId,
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
        "@kcode/",
        "mcp__kcode_code_direct__",
        "kcode_code/",
        "kcode:",
        "mcp_kcode_",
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

describe("resolveKCodeMcpToolId", () => {
  it("resolves provider and secret tools across provider prefixes", () => {
    for (const tool of [
      "maestro_providers_read",
      "maestro_provider_update",
      "maestro_settings_update",
      "request_secret",
    ]) {
      for (const prefix of [
        "mcp__kcode__",
        "mcp__kcode_code__",
        "mcp__kcode_code_direct__",
        "kcode.",
        "kcode-direct.",
        "@kcode/",
        "kcode_code/",
        "kcode:",
        "mcp_kcode_",
        "KCode ",
        "kcode · ",
        "kcode-123_",
      ]) {
        expect(resolveKCodeMcpToolId(`${prefix}${tool} completed`)).toBe(tool);
      }
      expect(resolveKCodeMcpToolId(`mcp__another-server__${tool}`)).toBeNull();
    }
    expect(resolveKCodeMcpToolId('mcp__kcode__maestro_provider_update: {"apiKey":"sk-x"}')).toBe(
      "maestro_provider_update",
    );
    expect(resolveKCodeMcpToolId("@kcode/maestro_settings_update")).toBe("maestro_settings_update");
    expect(resolveKCodeMcpToolId('request_secret: {"value":"x"}')).toBe("request_secret");
  });

  it("parses long whitespace runs without backtracking", () => {
    const spaces = " ".repeat(1_000_000);
    expect(resolveKCodeMcpToolId(`mcp__kcode__a${spaces}b`)).toBeNull();
    expect(resolveKCodeMcpToolId(`mcp__kcode__kcode_thread_list${spaces} completed`)).toBe(
      "kcode_thread_list",
    );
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
