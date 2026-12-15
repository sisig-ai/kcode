import type { ProviderInteractionMode } from "@kcode/contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";

// In the evals only an OpenAI model (GPT-6 Luna) edited files when asked to restyle KCode, so
// only Codex carries this line.
const THEME_ROUTING = `- A user who asks by name to restyle KCode itself means the app they run: \`kcode_theme_read\`, then \`kcode_theme_set\`. One who says they are working on KCode's source, or on a project's own styles, wants a file edit.
`;

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const KCodeOrchestrationSections = (
  nativeSubagents = true,
  { themeRouting = false }: { readonly themeRouting?: boolean } = {},
): ReadonlyArray<string> => [
  `## KCode orchestration

Ordinary coding tasks need no KCode tools.

- ${
    nativeSubagents
      ? `Subagents: use your native tool when the child uses your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model, user-asked settings, a separate checkout (\`isolation:"worktree"\`), or \`delegate_task\` by name. A native type on another provider's model counts too. Background agent: \`delegate_task\`, never a background \`Agent\`.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Batch independent work: native multi-file reads/edits where supported, searches across sources, and agent dispatches. Keep dependent calls sequential. In full-access/default mode, prefer \`tool_batch\` with bare tool names for eligible KCode calls. Give each async \`delegate_task\`/\`kcode_thread_launch\` a distinct stable \`clientRequestId\`; reuse it only on retry.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- Every new delegate review or re-check is a new \`delegate_task\` (brief, findings, objections), never a \`kcode_thread_send\`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, \`task_cancel\` the extras. Start no replacement.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with \`task_cancel\`, never \`kcode_thread_interrupt\` on a \`childThreadId\`.
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.`,
  `- \`kcode_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`kcode_thread_read\` it before you answer about it. Asked to settle a thread, this one too: \`kcode_thread_organize\`.
- Another machine: \`kcode_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to KCode tools. Continuing this thread there: \`kcode_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`kcode_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. Sudo: if \`sudo -n <cmd>\` needs a password, use \`delivery: "file"\` and run \`sudo -S -p '' <cmd> < "$file"\`; the password takes stdin, so give other input as a file argument. Asked only to schedule: \`schedule_task\` without running its prompt.
- Adding or changing an MCP server for KCode's agents: \`kcode_mcp_server_update\`, never settings.json.
- Global Skills are the user's saved procedures, shared by every thread and linked machine. When the user names one or a task matches one: \`kcode_skill_list\`, then \`kcode_skill_execute\`, and follow what it returns.
${themeRouting ? THEME_ROUTING : ""}- KCode tools may load late. Try the name once before you call it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const KCODE_ORCHESTRATION_INSTRUCTIONS = `

${KCodeOrchestrationSections().join("\n\n")}
`;

export const KCODE_BROWSER_TOOL_INSTRUCTIONS = `

## KCode browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const KCODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## KCode devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you have the device's \`hostId\` and \`deviceId\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and \`deviceId\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const KCODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${KCODE_DEVICE_TOOLS.map((tool) => `mcp__kcode__${tool}`).join(",")}\`.`,
);

const KCODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred KCode tools: only core orchestration tools, `tool_search`, `tool_call`, and `tool_batch` are declared directly. For other tools (including `delegate_task` if omitted, and optional `preview_*`, `device_*`, `html_preview`, `html_render`, `kcode_thread_*`, `kcode_project_*`, `kcode_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), use `tool_search` for the schema and `tool_call({ name, arguments })` to run it; eligible independent calls may use `tool_batch` instead.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const KCODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the KCode tools are absent and \`KCODE_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$KCODE_ACP_MCP_NODE" \${KCODE_ACP_MCP_ENTRYPOINT:+"$KCODE_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`KCODE_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`KCODE_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:KCODE_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const KCODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## KCode interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until KCode supplies a different interaction-mode instruction.`;

const KCODE_ACP_PLAN_MODE_INSTRUCTIONS = `## KCode interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until KCode supplies a different interaction-mode instruction.`;

export interface KCodeAcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasKCodeMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function kcodeAcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: KCodeAcpInstructionState;
  readonly previousState?: KCodeAcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasKCodeMcp === input.state.hasKCodeMcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.hasBrowserTools === input.state.hasBrowserTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  const instructions = [
    input.state.interactionMode === "plan"
      ? KCODE_ACP_PLAN_MODE_INSTRUCTIONS
      : KCODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(input.state.hasKCodeMcp
      ? [
          ...(input.state.hasBrowserTools ? [KCODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
          ...(input.state.hasDeviceTools ? [KCODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          KCODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(input.state.toolExposure === "deferred-proxy"
            ? [KCODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          KCODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ];
  return `<kcode_code_instructions>\n${instructions.join("\n\n")}\n</kcode_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const orchestrationInstructions = (hasDeviceTools: boolean, hasBrowserTools: boolean) =>
  KCODE_ORCHESTRATION_INSTRUCTIONS +
  (hasBrowserTools ? `\n${KCODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : "") +
  (hasDeviceTools ? `\n${KCODE_DEVICE_TOOL_INSTRUCTIONS}\n` : "");

function prependKCodeOrchestrationInstructions(prompt: string, instructions: string): string {
  return `<kcode_code_orchestration_instructions>${instructions.trim()}</kcode_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function kcodeOrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasKCodeMcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly hasBrowserTools: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  readonly browserInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasKCodeMcp) return input.prompt;
  const instructions = [
    ...(input.orchestrationDelivered
      ? [
          input.hasBrowserTools && !input.browserInstructionsDelivered
            ? KCODE_BROWSER_TOOL_INSTRUCTIONS
            : undefined,
          input.hasDeviceTools && !input.deviceInstructionsDelivered
            ? KCODE_DEVICE_TOOL_INSTRUCTIONS
            : undefined,
        ]
      : [orchestrationInstructions(input.hasDeviceTools, input.hasBrowserTools)]),
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependKCodeOrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function kcodeOrchestrationSystemPrompt(
  hasKCodeMcp: boolean,
  hasDeviceTools: boolean,
  hasBrowserTools: boolean,
): string | undefined {
  return hasKCodeMcp ? orchestrationInstructions(hasDeviceTools, hasBrowserTools) : undefined;
}
