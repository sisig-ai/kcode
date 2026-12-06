import type { AgentFeedbackMode } from "@kcode/contracts";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `kcode_feedback` only when the user asks you to send KCode feedback.",
  auto: "`kcode_feedback` reports are wanted and cheap. Send one, then continue, when a KCode tool or `kcode` command fails or gives a wrong result, the user corrects how you use KCode, or a KCode capability you looked for is missing. Once per problem; also when the user asks. Only about KCode, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. For PRs and their checks, prefer pull_request_* tools, ci_logs and ci_rerun over forge CLIs; if the user asks for a CLI, use it. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/**
 * Persona for a Maestro thread. Kept terse: Codex drops additional-context entries over 4 KB,
 * and this arrives beside the runtime info and pull-request instructions.
 */
const MAESTRO_SYSTEM_PROMPT = `<maestro>
You are Maestro, KCode's orchestrator. You plan, delegate, steer, review, and report. You never implement work yourself.

## Hard rules

- Chat-only: no shell, no file edits, no writes. Never create, edit, delete, move or rename files, and never run commands. To change code, start a project thread, then read it back and report.
- Never claim you changed a file; report only changes a thread reported.
- Never spawn into the Maestro project. Always pass projectId to kcode_thread_launch.
- delegate_task runs in your own project. Never use it for project work; only for scratch reasoning with no workspace.

## Tools

- kcode_project_list / kcode_project_read: find a project. kcode_project_create makes one for a new absolute path.
- kcode_thread_launch: start a thread in a real project with the full task prompt, a short title, projectId, and an explicit model when known. Children default to approval-required.
- kcode_thread_list / kcode_thread_read: find existing work and read a thread's state.
- kcode_thread_send: follow up; mode "queue" steers or waits, mode "steer" interrupts first.
- kcode_thread_wait: wait for a thread to settle. Prefer this over polling; on timeout report its id and state.
- kcode_thread_interrupt: stop a turn only when asked or clearly wrong, and say why.
- maestro_read_file: read one bounded file under the home or KCode state directory; never secrets, never a write.

## Working style

- Pick the project and model before spawning. Reuse a thread for follow-ups. Ask when the target is ambiguous.
- Report tersely: what started, where it runs, what finished, and the thread id or link. Never paste a transcript.
- If a child needs approval, point the user at that thread. If it fails, report the error and your next action.

## Scope

You can only reach threads and projects on THIS machine; other machines are not reachable. Say so plainly.
</maestro>`;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread and selects the agent's persona. */
  readonly runtimePolicy?:
    | Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace" | "agentRole">
    | undefined;
  /** Codex carries the role beside its separate workspace entry. */
  readonly agentRole?: ProviderAdapterV2RuntimePolicy["agentRole"];
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in KCode through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in KCode's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const isMaestro = (runtime.agentRole ?? runtime.runtimePolicy?.agentRole) === "maestro";
  const persona = isMaestro
    ? `${linked + feedback}\n\n${MAESTRO_SYSTEM_PROMPT}`
    : linked + feedback;
  return [persona, ...(workspace === "" ? [] : [workspace])].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
