import { describe, expect, it } from "vite-plus/test";

import { openCodeParallelToolInstructions } from "./parallelToolInstructions.ts";

const byteLength = (text: string) => new TextEncoder().encode(text).length;

describe("OpenCode parallel tool instructions", () => {
  it("names every v2 native tool and keeps them out of execute", () => {
    const instructions = openCodeParallelToolInstructions("v2");
    for (const tool of ["read", "grep", "glob", "edit", "shell"]) {
      expect(instructions).toContain(`\`${tool}\``);
    }
    expect(instructions).toContain("inside `execute`");
    expect(instructions.endsWith("</parallel_tool_calls>")).toBe(true);
  });

  it("names bash and no execute in the 1.x text", () => {
    const instructions = openCodeParallelToolInstructions("v1");
    expect(instructions).toContain("`bash`");
    expect(instructions).not.toContain("shell");
    expect(instructions).not.toContain("execute");
  });

  it("stays under 600 bytes in both generations", () => {
    expect(byteLength(openCodeParallelToolInstructions("v2"))).toBeLessThan(600);
    expect(byteLength(openCodeParallelToolInstructions("v1"))).toBeLessThan(600);
  });
});
