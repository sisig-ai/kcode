import { describe, expect, it } from "vite-plus/test";

import { MAESTRO_PERMISSION_RULES } from "./adapter.ts";

describe("Maestro OpenCode permission rules", () => {
  const effectOf = (action: string) =>
    MAESTRO_PERMISSION_RULES.find((entry) => entry.action === action)?.effect;

  it("denies every shell and file-mutation action", () => {
    for (const action of [
      "shell",
      "bash",
      "edit",
      "write",
      "patch",
      "apply_patch",
      "todowrite",
      "webfetch",
      "websearch",
      "codesearch",
    ]) {
      expect(effectOf(action), action).toBe("deny");
    }
  });

  it("keeps read-only tools usable", () => {
    for (const action of ["read", "grep", "glob", "list", "find"]) {
      expect(effectOf(action), action).toBe("allow");
    }
  });
});
