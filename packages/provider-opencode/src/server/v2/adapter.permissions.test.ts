import { describe, expect, it } from "vite-plus/test";

import { MAESTRO_PERMISSION_RULES } from "./adapter.ts";

describe("Maestro OpenCode permission rules", () => {
  const effectOf = (action: string) =>
    MAESTRO_PERMISSION_RULES.find((entry) => entry.action === action)?.effect;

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
