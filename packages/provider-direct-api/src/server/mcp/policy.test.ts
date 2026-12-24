import { assert, describe, it } from "@effect/vitest";

import type { ToolDecision, ToolPolicyInput } from "../types.ts";
import { decideMcpTool } from "./policy.ts";

const policy = (overrides: Partial<ToolPolicyInput> = {}): ToolPolicyInput => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

const kcodeTool = (readOnly: boolean) => ({
  server: "kcode",
  tool: readOnly ? "read_thread" : "delegate_task",
  readOnly,
  kcode: true,
});

const otherTool = (readOnly: boolean) => ({
  server: "docs",
  tool: readOnly ? "search" : "write_page",
  readOnly,
  kcode: false,
});

describe("decideMcpTool", () => {
  it("denies non-read-only KCode tools and all other servers in a read-only sandbox", () => {
    const readOnlySandbox = policy({
      runtimeMode: "full-access",
      sandboxPolicy: { type: "readOnly" },
    });
    assert.deepEqual(decideMcpTool(kcodeTool(true), readOnlySandbox), { type: "run" });
    assert.equal(decideMcpTool(kcodeTool(false), readOnlySandbox).type, "deny");
    assert.equal(decideMcpTool(otherTool(true), readOnlySandbox).type, "deny");
    assert.equal(decideMcpTool(otherTool(false), readOnlySandbox).type, "deny");
  });

  it("runs KCode tools, asks for read-only other tools and denies other tools in plan mode", () => {
    const plan = policy({ runtimeMode: "full-access", interactionMode: "plan" });
    assert.deepEqual(decideMcpTool(kcodeTool(true), plan), { type: "run" });
    assert.deepEqual(decideMcpTool(kcodeTool(false), plan), { type: "run" });
    assert.deepEqual(decideMcpTool(otherTool(true), plan), {
      type: "ask",
      kind: "mcp-elicitation",
      prompt: "Allow docs to run search?",
      appName: "docs",
    });
    assert.equal(decideMcpTool(otherTool(false), plan).type, "deny");
  });

  it("runs every tool in full-access mode", () => {
    for (const tool of [kcodeTool(true), kcodeTool(false), otherTool(true), otherTool(false)]) {
      assert.deepEqual(decideMcpTool(tool, policy({ runtimeMode: "full-access" })), {
        type: "run",
      });
    }
  });

  it("runs KCode tools and asks for other servers in other runtime modes", () => {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      const mode = policy({ runtimeMode });
      assert.deepEqual(decideMcpTool(kcodeTool(false), mode), { type: "run" });
      for (const readOnly of [true, false]) {
        const expected: ToolDecision = {
          type: "ask",
          kind: "mcp-elicitation",
          prompt: `Allow docs to run ${readOnly ? "search" : "write_page"}?`,
          appName: "docs",
        };
        assert.deepEqual(decideMcpTool(otherTool(readOnly), mode), expected);
      }
    }
  });

  it("uses the same table for coordinator roles", () => {
    for (const agentRole of ["maestro", "suite"] as const) {
      assert.deepEqual(
        decideMcpTool(kcodeTool(false), policy({ runtimeMode: "full-access", agentRole })),
        { type: "run" },
      );
      assert.equal(
        decideMcpTool(otherTool(true), policy({ runtimeMode: "full-access", agentRole })).type,
        "run",
      );
      assert.equal(
        decideMcpTool(
          otherTool(true),
          policy({
            runtimeMode: "full-access",
            agentRole,
            sandboxPolicy: { type: "readOnly" },
          }),
        ).type,
        "deny",
      );
    }
  });
});
