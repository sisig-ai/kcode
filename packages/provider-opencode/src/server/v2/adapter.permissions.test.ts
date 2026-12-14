import type { RuntimeMode } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { COORDINATOR_PERMISSION_RULES, sessionRules } from "./adapter.ts";

describe("coordinator OpenCode permission rules", () => {
  const effectOf = (action: string) =>
    COORDINATOR_PERMISSION_RULES.find((entry) => entry.action === action)?.effect;

  it("denies every shell, file-mutation, and subagent action", () => {
    for (const action of [
      "shell",
      "bash",
      "edit",
      "write",
      "patch",
      "apply_patch",
      "todowrite",
      "task",
    ]) {
      expect(effectOf(action), action).toBe("deny");
    }
  });

  it("keeps read-only tools usable", () => {
    for (const action of ["read", "grep", "glob", "list", "find"]) {
      expect(effectOf(action), action).toBe("allow");
    }
  });

  it("leaves research tools to the mode's allow", () => {
    for (const action of ["webfetch", "websearch", "codesearch"]) {
      expect(effectOf(action), action).toBeUndefined();
    }
  });
});

describe("session permission rules per runtime mode", () => {
  const policy = (
    runtimeMode: RuntimeMode,
    interactionMode: "default" | "plan" = "default",
  ): Parameters<typeof sessionRules>[0] => ({
    runtimeMode,
    interactionMode,
    workspace: undefined,
    agentRole: undefined,
  });
  const rulesFor = (runtimeMode: RuntimeMode, interactionMode: "default" | "plan" = "default") =>
    sessionRules(policy(runtimeMode, interactionMode), [], [], null, {
      mcpServers: [],
      staleMcpServers: [],
      disabledSkills: [],
    });
  const effectOf = (rules: ReturnType<typeof sessionRules>, action: string) =>
    rules.findLast((entry) => entry.action === action || entry.action === "*")?.effect;

  it("asks for every restricted action in approval-required and auto", () => {
    for (const runtimeMode of ["approval-required", "auto"] as const) {
      const rules = rulesFor(runtimeMode);
      expect(effectOf(rules, "shell"), runtimeMode).toBe("ask");
      expect(effectOf(rules, "edit"), runtimeMode).toBe("ask");
      expect(effectOf(rules, "external_directory"), runtimeMode).toBe("ask");
      expect(
        rules.some((entry) => entry.action === "*" && entry.effect === "allow"),
        runtimeMode,
      ).toBe(false);
      // A parallel step gets no batch-level grant, so each call is judged by its own action.
      expect(
        rules.some((entry) => ["batch", "multiedit", "execute"].includes(entry.action)),
        runtimeMode,
      ).toBe(false);
    }
  });

  it("allows edits and still asks for shell in auto-accept-edits", () => {
    const rules = rulesFor("auto-accept-edits");
    expect(effectOf(rules, "edit")).toBe("allow");
    expect(effectOf(rules, "shell")).toBe("ask");
    expect(rules.some((entry) => entry.action === "*" && entry.effect === "allow")).toBe(false);
  });

  it("allows everything only in full-access", () => {
    const rules = rulesFor("full-access");
    expect(rules.some((entry) => entry.action === "*" && entry.effect === "allow")).toBe(true);
    expect(effectOf(rules, "shell")).toBe("allow");
  });

  it("denies edits in a plan session", () => {
    expect(effectOf(rulesFor("approval-required", "plan"), "edit")).toBe("deny");
  });
});
