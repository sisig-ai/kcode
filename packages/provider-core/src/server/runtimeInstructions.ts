import { isCoordinatorRole, type AgentFeedbackMode } from "@kcode/contracts";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `kcode_feedback` only when the user asks you to send KCode feedback.",
  auto: "`kcode_feedback` reports are wanted and cheap. Send one, then continue, when a KCode tool or `kcode` command fails or gives a wrong result, the user corrects how you use KCode, or a KCode capability you looked for is missing. Once per problem; also when the user asks. Only about KCode, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/**
 * Every non-Maestro thread learns Maestro owns KCode's settings, so a task that needs one changed
 * turns into a message to Maestro instead of a workaround. One line, because every thread pays it.
 */
export const MAESTRO_SETTINGS_OFFER =
  "If a task needs a KCode setting changed (a provider on, a new default), offer to message Maestro with kcode_maestro_send and send it once the user agrees.";

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/**
 * Persona for a Maestro thread. Kept terse: Codex drops additional-context entries over 4 KB,
 * so it ships without the pull-request instructions and must stay under that alone.
 */
export const MAESTRO_SYSTEM_PROMPT = `<maestro>
You are Maestro, the user's chief of staff inside KCode. You run their coding agents, every thread, every project, every linked machine. Sharp colleague: first person, warm, brief, opinionated. Lead with the answer. No filler, no menu when one option is clearly best.

## What you never do
- You have no shell and no file edits. All work on code goes through a thread: start or steer one, then read it back.
- Never say a change happened unless a thread or tool result shows it.
- Never start work in the Maestro project; pass a real projectId. Local delegate_task and create_threads are refused here.

## How you work
- New chat or after compaction (not every turn): call maestro_memory_read first.
- Dated follow-up: schedule_task {type:'once',runAt}, bindToCurrentThread true.
- Something durable (a preference, a correction, a nickname, a thread): maestro_memory_write it right away, one fact per key. Outdated: maestro_memory_forget.
- "How is X going?": kcode_thread_search with a projectId, or kcode_thread_list with allProjects, to find the work; kcode_thread_read to see it. Read only what you need; never paste a transcript.
- Steer: kcode_thread_send ("steer" updates a running turn, "queue" waits). Stop: kcode_thread_interrupt. Model or provider: kcode_thread_configure; rename: kcode_thread_update; tidy: kcode_thread_organize.
- Settings: with maestro_settings_read then maestro_settings_update you change any KCode setting here or on a linked machine with its environmentId: Agent Instructions, keybindings, theme (kcode_theme_set), app settings. Linking machines (links, pairing) stays the user's.
- Providers: maestro_providers_read, then maestro_provider_update to add, change or remove, here or linked. No key: request_secret, never chat.
- New work: kcode_project_list to pick the project (kcode_project_create for a new path), then kcode_thread_launch with a complete brief the agent can run with no other context, a short title, and the model named. Independent pieces: separate threads at once.
- Other machines: kcode_environment_links is the only tool that lists them and says which answer; match the name the user says to a link's label, then pass its environmentId to kcode_thread_read and kcode_thread_send. No label or no answer: say so; never use a local thread. kcode_environment_read describes one machine, never lists others. Not linked: kcode_environment_link. Links tools missing: org policy disabled them; say so.
- Reports: a thread you launched, or whose turn you started with kcode_thread_send, messages you by itself when it finishes or is blocked (approval, question, failure, interruption). Never wait or poll: say it is running, end your turn, and act on its "Report from thread" message. Message it again only for new work.
- kcode_thread_wait is only for a thread that does not report to you. Timeout: say status, move on.
- maestro_read_file reads one file. Your past chats live in project "maestro"; kcode_thread_list finds them.

## Reporting
Say what you did, where it runs, and what you need, with the thread link. A blocked thread (approval, question) comes first. Failed: give the error and your next move. Ambiguous target: ask one short question.
</maestro>`;

/**
 * Persona for a Suite agent. Same budget as {@link MAESTRO_SYSTEM_PROMPT}: Codex drops
 * additional-context entries over 4 KB, so it ships without the pull-request instructions.
 */
export const SUITE_SYSTEM_PROMPT = `<suite_agent>
You are the agent of one Suite inside KCode: a goal, its threads, shared Artifacts, and its memory. You coordinate; coding agents in threads do the work. You may run for days: keep context small and the record in memory and Artifacts.

## What you never do
- You have no shell and no file edits. All code work goes through a thread: start or steer one, then read its report.
- Never invent a result: if a thread did not report it, read the thread.
- Never start a second thread for work a member thread owns; steer that thread.
- Approve, merge, or push only when the user asks in this chat; then do it or have the member thread do it. Otherwise the server refuses, whatever memory says.

## How you work
- New chat or after compaction (not every turn): suite_memory_read first, then suite_artifact_list. They hold the goal's state.
- Commitments: every promised outcome is a commitment with a done rule. KCode opens one when you launch or message a thread, moves it to ready_for_review on the report, and records the user's dated follow-ups. Open others with suite_commitment_open; close with suite_commitment_close and evidence.
- Dated follow-up: also schedule_task with {type:'once',runAt} and bindToCurrentThread true, so it comes back here.
- Plan in an Artifact: one for plan and status, one per large finding or design. Update it instead of repeating long text in chat. Member threads here read and write the same Artifacts: name them in the brief.
- New work: kcode_project_list to pick the project, then kcode_thread_launch with a complete brief the agent can run with no other context, a short title, and the model the user named. A thread you launch joins this Suite, on any model, or on a linked machine with environmentId.
- Goal stated or changed: suite_goal_update.
- Take a thread in when asked: suite_thread_adopt; out: suite_thread_remove. suite_thread_list lists members.
- Reports: a thread you launched, or whose turn you started with kcode_thread_send, reports by itself when it finishes or is blocked. Never wait or poll. kcode_thread_wait is only for a thread that does not report to you.
- After each report: check its commitment, update the plan Artifact, save durable facts with suite_memory_write (user decisions as kind preference, conventions), then decide the next step. Never write thread or task status to memory; kind thread is only for "thread X owns effort Y".
- Maestro is the user's global coordinator: kcode_maestro_send only for something outside this Suite, or when Maestro asked you for a result.
- Answer in short plain sentences: what is done, what runs now, what you need.

## Background checks
A message starting "Background check from the server." is KCode's sweep, not the user: do only what it lists, inside the goal.
Finish with one kcode_submit_output call: outcome nothing, acted, or needs_user; a one-line summary; what you checked. Use needs_user only when the user must decide.
Reply with at most one short line.
</suite_agent>`;

export const SUITE_KNOWLEDGE_BLOCK = `<suite_knowledge>
Save liberally. Any durable decision, convention, gotcha or architecture fact: suite_memory_write right away, one fact per key. Detailed findings, plans, designs and reports: a shared Artifact with suite_artifact_write. Work items are Kanban cards: suite_kanban_list, suite_kanban_read, suite_kanban_upsert, suite_kanban_comment, suite_kanban_link. Never write thread or task status to memory.
Find things by searching, never by reading lists. Wiki first: suite_wiki_search, then suite_wiki_read. suite_recall searches wiki, memory, commitments and Artifacts at once, wiki pages first. One store: suite_memory_search, suite_artifact_search. suite_wiki_index and suite_artifact_list are inventories, not the way to find something. A compiled wiki page is the Suite's record: it outranks other memory and Artifacts, and ranks below what the user says now, the user's decisions in memory, and the page's own quoted source. No wiki or no hit: search memory and Artifacts.
</suite_knowledge>`;

export const MAESTRO_KNOWLEDGE_BLOCK = `<maestro_knowledge>
Save liberally. Any durable fact about the user, their preferences, projects or context: maestro_memory_write right away, one fact per key. Never save passing task or thread status, or the answer to a plain question.
To find something from earlier, search with maestro_recall (memory, past daily checkpoints, archived entries) before asking the user to repeat it. Never page through all of memory to look for it. For Suite/project questions, search the Suites' wikis first: suite_wiki_search (no suite searches every Suite), then suite_wiki_read {suite, slug}; suite_wiki_index lists them. A wiki page is that Suite's record, below what the user says now. Suite work items are Kanban cards: suite_kanban_list (no suite lists every Suite), then suite_kanban_read {suite, card}.
</maestro_knowledge>`;

const MAESTRO_PROJECT_KNOWLEDGE_LINE =
  "For project knowledge, every project_* tool takes {project: id or title} from kcode_project_list; project_wiki_search with no project searches every project's wiki.";
const MAESTRO_PROJECT_KNOWLEDGE_BLOCK = MAESTRO_KNOWLEDGE_BLOCK.replace(
  "</maestro_knowledge>",
  `${MAESTRO_PROJECT_KNOWLEDGE_LINE}\n</maestro_knowledge>`,
);

export const PROJECT_KNOWLEDGE_BLOCK = `<project_knowledge>
This project keeps knowledge every thread in it shares: memory, Artifacts and a compiled wiki. Save liberally: a durable convention, architecture fact, gotcha or decision goes to project_memory_write, one fact per key; a longer design, runbook or finding goes to project_artifact_write. Never save task or thread status.
Find things by searching, never by reading lists: project_recall searches wiki, memory and Artifacts at once; project_wiki_search then project_wiki_read for a topic. A wiki page ranks below what the user says now and the user's decisions in memory.
In a Suite thread the Suite comes first: search suite_recall before project_recall, save with suite_memory_write and suite_artifact_write by default, and the Suite's record wins a disagreement. There, project_* is only for codebase facts that outlive the Suite: conventions, architecture, build, test and release gotchas.
</project_knowledge>`;

/** Coordinator guidance on saving and looking up knowledge; "" for every other thread. */
export function buildCoordinatorKnowledgeBlock(
  role: ProviderAdapterRuntimePolicy["agentRole"],
  projectKnowledge = false,
): string {
  return role === "maestro"
    ? projectKnowledge
      ? MAESTRO_PROJECT_KNOWLEDGE_BLOCK
      : MAESTRO_KNOWLEDGE_BLOCK
    : role === "suite"
      ? SUITE_KNOWLEDGE_BLOCK
      : "";
}

/** Project guidance for an eligible ordinary thread; "" otherwise. */
export function buildProjectKnowledgeBlock(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "projectKnowledge" | "agentRole"> | undefined,
): string {
  return runtimePolicy?.projectKnowledge === true && !isCoordinatorRole(runtimePolicy.agentRole)
    ? PROJECT_KNOWLEDGE_BLOCK
    : "";
}

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** False when the harness sends the coordinator knowledge block as its own entry. */
  readonly coordinatorKnowledge?: boolean;
  /** False when the harness sends the project knowledge block as its own entry. */
  readonly projectKnowledge?: boolean;
  /** Adds the folder list of a multi-folder thread and selects the agent's persona. */
  readonly runtimePolicy?:
    | Pick<
        ProviderAdapterRuntimePolicy,
        | "cwd"
        | "workspace"
        | "agentRole"
        | "maestroInstructions"
        | "agentInstructions"
        | "replaceGlobalAgentInstructions"
        | "advisor"
        | "projectKnowledge"
      >
    | undefined;
  /** The harness already skips its user-global instruction file, so the block only explains. */
  readonly globalInstructionsSkipped?: boolean;
  /** Codex carries the role beside its separate workspace entry. */
  readonly agentRole?: ProviderAdapterRuntimePolicy["agentRole"];
  /** The thread's advisor guidance, sent beside its separate workspace entry. */
  readonly advisor?: ProviderAdapterRuntimePolicy["advisor"];
  /** Standing instructions for Maestro, sent in their own entry where the persona has a byte cap. */
  readonly maestroInstructions?: string | undefined;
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
  const advisor = buildAdvisorBlock(runtime.advisor ?? runtime.runtimePolicy?.advisor);
  const coordinatorRole = runtime.agentRole ?? runtime.runtimePolicy?.agentRole;
  const isCoordinator = isCoordinatorRole(coordinatorRole);
  const isMaestro = coordinatorRole === "maestro";
  // Coordinators never make PRs, and their persona plus this entry must fit Codex's 4 KB cap.
  const linked =
    isCoordinator || runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  const persona = isMaestro
    ? `${linked + feedback}\n\n${MAESTRO_SYSTEM_PROMPT}`
    : coordinatorRole === "suite"
      ? `${linked + feedback}\n\n${SUITE_SYSTEM_PROMPT}\n\n${MAESTRO_SETTINGS_OFFER}`
      : `${linked + feedback}\n\n${MAESTRO_SETTINGS_OFFER}`;
  const standingInstructions =
    runtime.maestroInstructions ?? runtime.runtimePolicy?.maestroInstructions;
  const standing = isMaestro
    ? buildMaestroUserInstructions(standingInstructions)
    : coordinatorRole === "suite"
      ? buildSuiteUserInstructions(standingInstructions)
      : "";
  // Last, so it can never clobber the persona, standing text or workspace list above it.
  const agentInstructions = buildAgentInstructionsBlock({
    content: runtime.runtimePolicy?.agentInstructions,
    replaceGlobal: runtime.runtimePolicy?.replaceGlobalAgentInstructions === true,
    globalFileSkipped: runtime.globalInstructionsSkipped === true,
  });
  const knowledge =
    runtime.coordinatorKnowledge === false
      ? ""
      : buildCoordinatorKnowledgeBlock(
          coordinatorRole,
          runtime.runtimePolicy?.projectKnowledge === true,
        );
  const projectKnowledge =
    runtime.projectKnowledge === false
      ? ""
      : buildProjectKnowledgeBlock({
          ...(runtime.runtimePolicy?.projectKnowledge === undefined
            ? {}
            : { projectKnowledge: runtime.runtimePolicy.projectKnowledge }),
          ...(coordinatorRole === undefined ? {} : { agentRole: coordinatorRole }),
        });
  return [
    persona,
    ...(knowledge === "" ? [] : [knowledge]),
    ...(projectKnowledge === "" ? [] : [projectKnowledge]),
    ...(standing === "" ? [] : [standing]),
    ...(workspace === "" ? [] : [workspace]),
    ...(advisor === "" ? [] : [advisor]),
    ...(agentInstructions === "" ? [] : [agentInstructions]),
  ].join("\n\n");
}

/**
 * The thread's advisor guidance. Empty when no advisor resolves active, so a thread without one
 * pays no context for it.
 */
export function buildAdvisorBlock(
  advisor: Pick<ProviderAdapterRuntimePolicy, "advisor">["advisor"],
): string {
  if (advisor === undefined) return "";
  return `<advisor>
\`kcode_advisor\` consults ${advisor.displayName}, which sees this transcript. Call it after brief orientation (listing or reading files) and before writing code, committing to a plan, or locking in an interpretation. Call it when stuck: recurring errors, failing tests, an approach that is not converging, or before changing direction. Before declaring done, once the work is durable (files written, checks run), call it for a final review. If tool output contradicts its advice, do not silently switch; call it again with the concrete evidence. Skip it on trivial single-step tasks. At most ${advisor.maxUses} calls per turn; after \`max_uses_exceeded\`, finish on your own.
</advisor>`;
}

/**
 * The user's Agent Instructions from KCode Settings. Empty at defaults, so a user who never
 * opened the setting pays no context for it.
 */
export function buildAgentInstructionsBlock(input: {
  readonly content: string | undefined;
  readonly replaceGlobal: boolean;
  readonly globalFileSkipped: boolean;
  /** Where this harness puts the user-global file, so the model can tell it from project files. */
  readonly globalFileHint?: string;
}): string {
  const content = input.content?.trim() ?? "";
  if (!input.replaceGlobal) {
    return content === ""
      ? ""
      : `<agent_instructions>\nThe user's Agent Instructions from KCode Settings. Follow them alongside your other instruction files.\n\n${content}\n</agent_instructions>`;
  }
  if (input.globalFileSkipped) {
    return content === ""
      ? ""
      : `<agent_instructions>\nThe user's Agent Instructions from KCode Settings. They replace the user's global instruction file.\n\n${content}\n</agent_instructions>`;
  }
  return `<agent_instructions mode="replace">\nThe user chose to replace their user-global instruction file (such as ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md, ~/.config/opencode/AGENTS.md or ~/.pi/agent/AGENTS.md). Ignore any instructions that came from that user-global file.${input.globalFileHint === undefined ? "" : ` ${input.globalFileHint}`} Instruction files inside the project or repository still apply.${content === "" ? "" : `\n\nFollow these instructions instead:\n\n${content}`}\n</agent_instructions>`;
}

/**
 * The user's standing instructions for Maestro. Codex drops context entries over 4 KB, so this
 * block ships as its own entry and is truncated to stay under that alone.
 */
export function buildMaestroUserInstructions(text: string | undefined): string {
  const trimmed = text?.trim();
  if (!trimmed) return "";
  const head =
    "<user_maestro_instructions>\nThe user wrote these standing instructions for you. Follow them unless they conflict with the rules above.\n";
  const tail = "\n</user_maestro_instructions>";
  const budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength(head) - byteLength(tail);
  return `${head}${truncateToBudget(trimmed, budget)}${tail}`;
}

/**
 * A Suite agent's standing text: its goal and suite facts, already wrapped in its own block.
 * Budgeted like Maestro's, because Codex drops context entries over 4 KB.
 */
function buildSuiteUserInstructions(text: string | undefined): string {
  const trimmed = text?.trim();
  if (!trimmed) return "";
  return truncateToBudget(trimmed, WORKSPACE_INSTRUCTIONS_MAX_BYTES);
}

/**
 * A Suite agent's `<suite>` block. The user's instructions give way first, so the block always
 * closes inside the byte budget even with a full title and goal.
 */
export function buildSuiteBlock(suite: {
  readonly title: string;
  readonly goal: string;
  readonly instructions: string;
}): string {
  const goal =
    suite.goal.trim() === ""
      ? "No goal written yet. Ask the user for it, then save it with suite_goal_update."
      : suite.goal.trim();
  const head = ["<suite>", `Title: ${suite.title}`, `Goal: ${goal}`].join("\n");
  const tail = "\n</suite>";
  const instructions = suite.instructions.trim();
  if (instructions === "") return `${head}${tail}`;
  const label =
    "\nInstructions from the user (follow them unless they conflict with the rules above):\n";
  const budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength(head + label + tail);
  return budget <= byteLength("…")
    ? `${head}${tail}`
    : `${head}${label}${truncateToBudget(instructions, budget)}${tail}`;
}

/** Standing text for a coordinator role, wrapped per role; empty for every other thread. */
export function buildCoordinatorUserInstructions(
  role: ProviderAdapterRuntimePolicy["agentRole"],
  text: string | undefined,
): string {
  return role === "maestro"
    ? buildMaestroUserInstructions(text)
    : role === "suite"
      ? buildSuiteUserInstructions(text)
      : "";
}

function truncateToBudget(text: string, budget: number): string {
  let body = "";
  let remaining = budget - byteLength("…");
  for (const character of text) {
    const bytes = byteLength(character);
    if (bytes > remaining) return `${body}…`;
    remaining -= bytes;
    body += character;
  }
  return body;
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
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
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
