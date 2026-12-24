import type { ToolDecision, ToolPolicyInput } from "../types.ts";
import { isReadOnlySandbox } from "../tools/policy.ts";

export interface McpToolPolicyInput {
  readonly server: string;
  readonly tool: string;
  readonly readOnly: boolean;
  readonly kcode: boolean;
}

const run: ToolDecision = { type: "run" };

const deny = (reason: string): ToolDecision => ({ type: "deny", reason });

const ask = (tool: McpToolPolicyInput): ToolDecision => ({
  type: "ask",
  kind: "mcp-elicitation",
  prompt: `Allow ${tool.server} to run ${tool.tool}?`,
  appName: tool.server,
});

export const decideMcpTool = (tool: McpToolPolicyInput, policy: ToolPolicyInput): ToolDecision => {
  if (isReadOnlySandbox(policy)) {
    if (tool.kcode) {
      return tool.readOnly
        ? run
        : deny(`KCode tool ${tool.tool} is not available in a read-only sandbox.`);
    }
    return deny(`MCP server ${tool.server} is not available in a read-only sandbox.`);
  }

  if (policy.interactionMode === "plan") {
    if (tool.kcode) return run;
    return tool.readOnly
      ? ask(tool)
      : deny(`MCP server ${tool.server} can run only read-only tools in plan mode.`);
  }

  if (policy.runtimeMode === "full-access") return run;
  if (tool.kcode) return run;
  return ask(tool);
};
