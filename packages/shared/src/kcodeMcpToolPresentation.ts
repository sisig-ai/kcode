export type KCodeMcpToolLogo = "kcode";

export interface KCodeMcpToolPresentation {
  readonly displayName: string;
  readonly logo: KCodeMcpToolLogo;
}

export type KCodeMcpToolSummaryAction =
  | "capabilities"
  | "delegate"
  | "task-status"
  | "task-cancel"
  | "schedule-run"
  | "schedule-create"
  | "schedule-list"
  | "schedule-update"
  | "schedule-delete"
  | "thread-create"
  | "thread-list"
  | "thread-read"
  | "thread-send"
  | "thread-wait"
  | "thread-interrupt"
  | "workflow-stop"
  | "background-wait"
  | "thread-configuration"
  | "thread-configure"
  | "thread-fork"
  | "thread-merge"
  | "thread-search"
  | "thread-transfers"
  | "thread-organize"
  | "thread-update"
  | "queue-list"
  | "queue-read"
  | "queue-edit"
  | "queue-cancel"
  | "queue-reorder"
  | "queue-steer"
  | "question-list"
  | "question-read"
  | "question-respond"
  | "secret-request"
  | "worktree-handoff"
  | "worktree-list"
  | "worktree-status"
  | "project-list"
  | "project-read"
  | "project-create"
  | "project-update"
  | "project-delete"
  | "project-clone"
  | "environment-read"
  | "environment-links"
  | "environment-link"
  | "environment-unlink"
  | "environment-update"
  | "theme-read"
  | "theme-set"
  | "skill-list"
  | "skill-read"
  | "skill-create"
  | "skill-update"
  | "skill-delete"
  | "skill-run"
  | "widget-set"
  | "widget-list"
  | "widget-delete"
  | "mcp-server-list"
  | "mcp-server-update"
  | "mcp-server-remove"
  | "attachment-prepare"
  | "attachment-discard"
  | "attachment-send"
  | "link-pr"
  | "unlink-pr"
  | "list-prs"
  | "watch-pr"
  | "unwatch-pr"
  | "write-pr-guides"
  | "read-pr-guide"
  | "list-issues"
  | "read-issue"
  | "create-issue"
  | "comment-issue"
  | "set-issue-state"
  | "link-issue"
  | "unlink-issue"
  | "list-thread-issues"
  | "read-pr"
  | "list-repo-prs"
  | "search-repo-prs"
  | "create-pr"
  | "update-pr"
  | "respond-pr"
  | "merge-pr"
  | "review-pr"
  | "ci-logs"
  | "ci-rerun"
  | "browser"
  | "device"
  | "html-preview"
  | "html-render"
  | "send-to-user"
  | "feedback"
  | "tool-search";

export interface KCodeMcpToolDefinition {
  readonly displayName: string;
  readonly labels: readonly [action: string, running: string, completed: string, detail: string];
  readonly icon: "kcode" | "browser" | "device" | "pull-request";
  readonly summaryAction: KCodeMcpToolSummaryAction;
}

function tool(
  labels: KCodeMcpToolDefinition["labels"],
  summaryAction: KCodeMcpToolSummaryAction,
  icon: KCodeMcpToolDefinition["icon"] = "kcode",
  displayName = `${labels[0]} ${labels[3]}`,
): KCodeMcpToolDefinition {
  return { displayName, labels, icon, summaryAction };
}

// Codex registers "kcode-direct" for KCode tools kept out of Code Mode.
const KCODE_MCP_SERVER_ALIASES = new Set([
  "kcode",
  "kcode_code",
  "kcodecode",
  "kcode-direct",
  "kcode_code_direct",
]);

// `server: null` removes the server, so that call reads as a removal.
const MCP_SERVER_REMOVE = tool(
  ["Remove", "Removing", "Removed", "an MCP server"],
  "mcp-server-remove",
);

const PULL_REQUEST_SEARCH = tool(
  ["Search", "Searching", "Searched", "pull requests"],
  "search-repo-prs",
  "pull-request",
);

/** The agent's tool, and the row the server writes when it reports a thread to Maestro itself. */
export const KCODE_MAESTRO_SEND_TOOL = "kcode_maestro_send";

/** The agent's tool, and the row the server writes when it reports a thread to its Suite. */
export const KCODE_SUITE_SEND_TOOL = "kcode_suite_send";

const KCODE_MCP_TOOL_DEFINITIONS = {
  link_pull_request: tool(
    ["Link", "Linking", "Linked", "a pull request"],
    "link-pr",
    "pull-request",
  ),
  link_pull_requests: tool(
    ["Link", "Linking", "Linked", "pull requests"],
    "link-pr",
    "pull-request",
  ),
  unlink_pull_request: tool(
    ["Unlink", "Unlinking", "Unlinked", "a pull request"],
    "unlink-pr",
    "pull-request",
  ),
  unlink_pull_requests: tool(
    ["Unlink", "Unlinking", "Unlinked", "pull requests by state"],
    "unlink-pr",
    "pull-request",
  ),
  list_thread_pull_requests: tool(
    ["Check", "Checking", "Checked", "linked pull requests"],
    "list-prs",
    "pull-request",
  ),
  watch_pull_request: tool(
    ["Watch", "Watching", "Watching", "a pull request"],
    "watch-pr",
    "pull-request",
  ),
  unwatch_pull_request: tool(
    ["Stop watching", "Unwatching", "Stopped watching", "a pull request"],
    "unwatch-pr",
    "pull-request",
  ),
  write_pull_request_guides: tool(
    ["Write", "Writing", "Started writing", "review guides"],
    "write-pr-guides",
    "pull-request",
  ),
  read_pull_request_guide: tool(
    ["Read", "Reading", "Read", "a review guide"],
    "read-pr-guide",
    "pull-request",
  ),
  list_issues: tool(["List", "Listing", "Listed", "issues"], "list-issues"),
  read_issue: tool(["Read", "Reading", "Read", "an issue"], "read-issue"),
  create_issue: tool(["File", "Filing", "Filed", "an issue"], "create-issue"),
  comment_on_issue: tool(
    ["Comment on", "Commenting on", "Commented on", "an issue"],
    "comment-issue",
  ),
  set_issue_state: tool(["Change", "Changing", "Changed", "an issue's state"], "set-issue-state"),
  link_issue: tool(["Link", "Linking", "Linked", "an issue"], "link-issue"),
  unlink_issue: tool(["Unlink", "Unlinking", "Unlinked", "an issue"], "unlink-issue"),
  list_thread_issues: tool(["Check", "Checking", "Checked", "linked issues"], "list-thread-issues"),
  pull_request_read: tool(["Read", "Reading", "Read", "a pull request"], "read-pr", "pull-request"),
  pull_request_list: tool(
    ["List", "Listing", "Listed", "pull requests"],
    "list-repo-prs",
    "pull-request",
  ),
  pull_request_create: tool(
    ["Open", "Opening", "Opened", "a pull request"],
    "create-pr",
    "pull-request",
  ),
  pull_request_update: tool(
    ["Update", "Updating", "Updated", "a pull request"],
    "update-pr",
    "pull-request",
  ),
  pull_request_respond: tool(
    ["Respond", "Responding", "Responded", "on a pull request"],
    "respond-pr",
    "pull-request",
  ),
  pull_request_review: tool(
    ["Review", "Reviewing", "Reviewed", "a pull request"],
    "review-pr",
    "pull-request",
  ),
  ci_logs: tool(["Read", "Reading", "Read", "CI logs"], "ci-logs", "pull-request"),
  ci_rerun: tool(["Re-run", "Re-running", "Re-ran", "CI"], "ci-rerun", "pull-request"),
  pull_request_merge: tool(
    ["Merge", "Merging", "Merged", "a pull request"],
    "merge-pr",
    "pull-request",
  ),
  orchestrator_capabilities: tool(
    ["Get", "Getting", "Got", "orchestration capabilities"],
    "capabilities",
  ),
  delegate_task: tool(["Delegate", "Delegating", "Delegated", "a child task"], "delegate"),
  task_status: tool(["Get", "Getting", "Got", "delegated task status"], "task-status"),
  task_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a delegated task"],
    "task-cancel",
  ),
  schedule_task: tool(["Schedule", "Scheduling", "Scheduled", "a task"], "schedule-create"),
  list_scheduled_tasks: tool(["List", "Listing", "Listed", "scheduled tasks"], "schedule-list"),
  update_scheduled_task: tool(
    ["Update", "Updating", "Updated", "a scheduled task"],
    "schedule-update",
  ),
  delete_scheduled_task: tool(
    ["Delete", "Deleting", "Requested deletion of", "a scheduled task"],
    "schedule-delete",
  ),
  request_secret: tool(["Ask for", "Asking for", "Asked for", "a secret"], "secret-request"),
  create_threads: tool(["Create", "Creating", "Created", "KCode threads"], "thread-create"),
  kcode_thread_start: tool(["Start", "Starting", "Started", "a KCode thread"], "thread-create"),
  kcode_thread_list: tool(["List", "Listing", "Listed", "KCode threads"], "thread-list"),
  kcode_thread_read: tool(["Read", "Reading", "Read", "a KCode thread"], "thread-read"),
  kcode_thread_send: tool(["Message", "Messaging", "Messaged", "a KCode thread"], "thread-send"),
  [KCODE_MAESTRO_SEND_TOOL]: tool(["Message", "Messaging", "Messaged", "Maestro"], "thread-send"),
  [KCODE_SUITE_SEND_TOOL]: tool(
    ["Message", "Messaging", "Messaged", "the Suite agent"],
    "thread-send",
  ),
  kcode_thread_wait: tool(["Wait", "Waiting", "Waited", "for a KCode thread"], "thread-wait"),
  kcode_workflow_stop: tool(
    ["Stop", "Stopping", "Requested a stop for", "a workflow"],
    "workflow-stop",
  ),
  kcode_background_wait: tool(
    ["Update", "Updating", "Updated", "background waits"],
    "background-wait",
  ),
  kcode_thread_interrupt: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a KCode thread"],
    "thread-interrupt",
  ),
  kcode_thread_force_stop: tool(
    ["Interrupt", "Interrupting", "Requested an interrupt of", "a KCode thread"],
    "thread-interrupt",
  ),
  kcode_worktree_handoff: tool(
    ["Hand off", "Handing off", "Handed off", "thread to a git worktree"],
    "worktree-handoff",
  ),
  kcode_worktree_status: tool(
    ["Get", "Getting", "Got", "thread worktree status"],
    "worktree-status",
  ),
  preview_status: tool(["Get", "Getting", "Got", "preview browser status"], "browser", "browser"),
  preview_open: tool(
    ["Open", "Opening", "Opened", "a page in the preview browser"],
    "browser",
    "browser",
  ),
  preview_navigate: tool(
    ["Navigate", "Navigating", "Navigated", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_dialog: tool(
    ["Respond", "Responding", "Responded", "to a preview browser dialog"],
    "browser",
    "browser",
  ),
  preview_snapshot: tool(
    ["Take a snapshot of", "Taking a snapshot of", "Took a snapshot of", "the preview page"],
    "browser",
    "browser",
    "Snapshot the preview page",
  ),
  preview_act: tool(["Use", "Using", "Used", "the preview browser"], "browser", "browser"),
  preview_click: tool(
    ["Click", "Clicking", "Clicked", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_press: tool(
    ["Press", "Pressing", "Pressed", "a key in the preview browser"],
    "browser",
    "browser",
  ),
  preview_type: tool(["Type", "Typing", "Typed", "in the preview browser"], "browser", "browser"),
  preview_hover: tool(
    ["Hover", "Hovering", "Hovered", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_select: tool(
    ["Choose", "Choosing", "Chose", "an option in the preview browser"],
    "browser",
    "browser",
  ),
  preview_drag: tool(
    ["Drag", "Dragging", "Dragged", "in the preview browser"],
    "browser",
    "browser",
  ),
  preview_upload: tool(
    ["Upload", "Uploading", "Uploaded", "files to the preview browser"],
    "browser",
    "browser",
  ),
  preview_scroll: tool(
    ["Scroll", "Scrolling", "Scrolled", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_resize: tool(
    ["Resize", "Resizing", "Resized", "the preview browser"],
    "browser",
    "browser",
  ),
  preview_evaluate: tool(
    ["Evaluate", "Evaluating", "Evaluated", "script in the preview browser"],
    "browser",
    "browser",
  ),
  preview_wait_for: tool(
    ["Wait", "Waiting", "Waited", "for the preview page"],
    "browser",
    "browser",
  ),
  preview_set_appearance: tool(
    ["Set", "Setting", "Set", "preview browser appearance"],
    "browser",
    "browser",
  ),
  preview_recording_start: tool(
    ["Start", "Starting", "Started", "recording the preview browser"],
    "browser",
    "browser",
  ),
  preview_recording_stop: tool(
    ["Stop", "Stopping", "Stopped", "recording the preview browser"],
    "browser",
    "browser",
  ),
  device_list: tool(["List", "Listing", "Listed", "simulators and emulators"], "device", "device"),
  device_open: tool(
    ["Open", "Opening", "Opened", "a device in the Device panel"],
    "device",
    "device",
  ),
  device_screenshot: tool(
    ["Take a screenshot of", "Taking a screenshot of", "Took a screenshot of", "the device"],
    "device",
    "device",
  ),
  device_close: tool(["Close", "Closing", "Closed", "a device"], "device", "device"),
  run_scheduled_task_now: tool(
    ["Run", "Running", "Requested a run of", "a scheduled task"],
    "schedule-run",
  ),
  kcode_queue: tool(["Manage", "Managing", "Managed", "queued messages"], "queue-edit"),
  kcode_pending_request: tool(
    ["Handle", "Handling", "Handled", "pending questions"],
    "question-respond",
  ),
  kcode_workflow: tool(["Use", "Using", "Used", "workflow runs"], "thread-send"),
  kcode_submit_output: tool(["Submit", "Submitting", "Submitted", "the result"], "thread-send"),
  kcode_queue_list: tool(["List", "Listing", "Listed", "queued messages"], "queue-list"),
  kcode_queue_read: tool(["Read", "Reading", "Read", "a queued message"], "queue-read"),
  kcode_queue_edit: tool(["Edit", "Editing", "Edited", "a queued message"], "queue-edit"),
  kcode_queue_cancel: tool(
    ["Cancel", "Canceling", "Requested cancellation of", "a queued run"],
    "queue-cancel",
  ),
  kcode_queue_reorder: tool(
    ["Reorder", "Reordering", "Reordered", "a queued run"],
    "queue-reorder",
  ),
  kcode_queue_promote_to_steer: tool(
    ["Steer with", "Steering with", "Requested steering with", "a queued message"],
    "queue-steer",
  ),
  kcode_pending_request_list: tool(
    ["List", "Listing", "Listed", "pending questions"],
    "question-list",
  ),
  kcode_pending_request_read: tool(
    ["Read", "Reading", "Read", "pending questions"],
    "question-read",
  ),
  kcode_pending_request_respond: tool(
    ["Answer", "Answering", "Answered", "pending questions"],
    "question-respond",
  ),
  kcode_thread_configuration: tool(
    ["Read", "Reading", "Read", "thread configuration"],
    "thread-configuration",
  ),
  kcode_thread_configure: tool(
    ["Use", "Using", "Used", "thread model settings"],
    "thread-configure",
  ),
  kcode_thread_transfer: tool(["Use", "Using", "Used", "thread transfers"], "thread-fork"),
  kcode_thread_fork: tool(["Fork", "Forking", "Requested a fork of", "this thread"], "thread-fork"),
  kcode_thread_merge_back: tool(
    ["Merge", "Merging", "Requested a merge of", "thread context"],
    "thread-merge",
  ),
  kcode_thread_search: tool(["Search", "Searching", "Searched", "thread content"], "thread-search"),
  kcode_thread_transfers: tool(["Read", "Reading", "Read", "thread transfers"], "thread-transfers"),
  kcode_thread_organize: tool(
    ["Organize", "Organizing", "Organized", "a thread"],
    "thread-organize",
  ),
  kcode_thread_group: tool(["Organize", "Organizing", "Organized", "a thread"], "thread-organize"),
  kcode_thread_update: tool(
    ["Update", "Updating", "Updated", "KCode thread metadata"],
    "thread-update",
  ),
  kcode_worktree_list: tool(["List", "Listing", "Listed", "workspace branches"], "worktree-list"),
  kcode_preview_list: tool(["List", "Listing", "Listed", "preview tabs"], "browser", "browser"),
  kcode_preview_close: tool(["Close", "Closing", "Closed", "a preview tab"], "browser", "browser"),
  kcode_environment_read: tool(
    ["Read", "Reading", "Read", "environment preferences"],
    "environment-read",
  ),
  kcode_thread_handoff: tool(
    ["Ask", "Asking", "Asked", "to move this thread to another environment"],
    "thread-update",
  ),
  kcode_environment_links: tool(
    ["List", "Listing", "Listed", "linked environments"],
    "environment-links",
  ),
  kcode_environment_link: tool(
    ["Ask to link", "Asking to link", "Asked to link", "an environment"],
    "environment-link",
  ),
  kcode_environment_unlink: tool(
    ["Forget", "Forgetting", "Forgot", "a linked environment"],
    "environment-unlink",
  ),
  kcode_environment_preferences_update: tool(
    ["Update", "Updating", "Updated", "environment preferences"],
    "environment-update",
  ),
  kcode_theme_read: tool(["Read", "Reading", "Read", "themes"], "theme-read"),
  kcode_theme_set: tool(["Set", "Setting", "Set", "the theme"], "theme-set"),
  kcode_skill_list: tool(["List", "Listing", "Listed", "Global Skills"], "skill-list"),
  kcode_skill_get: tool(["Read", "Reading", "Read", "a Global Skill"], "skill-read"),
  kcode_skill_create: tool(["Create", "Creating", "Created", "a Global Skill"], "skill-create"),
  kcode_skill_update: tool(["Update", "Updating", "Updated", "a Global Skill"], "skill-update"),
  kcode_skill_delete: tool(["Delete", "Deleting", "Deleted", "a Global Skill"], "skill-delete"),
  kcode_skill_execute: tool(["Run", "Running", "Ran", "a Global Skill"], "skill-run"),
  kcode_widget_set: tool(["Set", "Setting", "Set", "a Home Screen widget"], "widget-set"),
  kcode_widget_list: tool(["List", "Listing", "Listed", "Home Screen widgets"], "widget-list"),
  kcode_widget_delete: tool(
    ["Delete", "Deleting", "Deleted", "a Home Screen widget"],
    "widget-delete",
  ),
  kcode_mcp_servers_read: tool(["List", "Listing", "Listed", "MCP servers"], "mcp-server-list"),
  kcode_mcp_server_update: tool(
    ["Set up", "Setting up", "Set up", "an MCP server"],
    "mcp-server-update",
  ),
  kcode_thread_launch: tool(["Launch", "Launching", "Launched", "thread"], "thread-create"),
  kcode_thread_import: tool(
    ["Import", "Importing", "Imported", "a thread from another environment"],
    "thread-create",
  ),
  kcode_project_list: tool(["List", "Listing", "Listed", "projects"], "project-list"),
  kcode_project_read: tool(["Read", "Reading", "Read", "a project"], "project-read"),
  kcode_project_create: tool(
    ["Register", "Registering", "Registered", "a project"],
    "project-create",
  ),
  kcode_project_update: tool(["Update", "Updating", "Updated", "a project"], "project-update"),
  kcode_project_delete: tool(["Delete", "Deleting", "Deleted", "a project"], "project-delete"),
  kcode_project_clone: tool(["Clone", "Cloning", "Cloned", "a repository"], "project-clone"),
  kcode_attachment_prepare_upload: tool(
    ["Prepare", "Preparing", "Prepared", "an attachment upload"],
    "attachment-prepare",
  ),
  kcode_attachment_discard: tool(
    ["Discard", "Discarding", "Discarded", "a pending attachment"],
    "attachment-discard",
  ),
  kcode_thread_send_attachments: tool(
    ["Send", "Sending", "Sent", "attachments"],
    "attachment-send",
  ),
  html_preview: tool(["Preview", "Previewing", "Previewed", "an HTML page"], "html-preview"),
  html_render: tool(["Render", "Rendering", "Rendered", "an HTML page"], "html-render"),
  send_to_user: tool(["Send", "Sending", "Sent", "a message"], "send-to-user"),
  kcode_feedback: tool(["Write", "Writing", "Wrote", "KCode feedback"], "feedback"),
  tool_search: tool(["Search", "Searching", "Searched", "KCode tools"], "tool-search"),
} satisfies Record<string, KCodeMcpToolDefinition>;

/** Every KCode MCP tool with row and summary copy; the server type-checks its toolkits against it. */
export type KCodeMcpToolId = keyof typeof KCODE_MCP_TOOL_DEFINITIONS;

const KCODE_MCP_TOOLS: Readonly<Record<string, KCodeMcpToolDefinition>> =
  KCODE_MCP_TOOL_DEFINITIONS;

// Server-side Maestro tools have no work-log presentation, but saved tool calls still need
// their canonical names (for example to redact secret arguments).
const KCODE_MCP_UNPRESENTED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "maestro_provider_update",
  "maestro_providers_read",
  "maestro_settings_update",
]);

const KCODE_MCP_RESOLVABLE_TOOL_NAMES: ReadonlyArray<string> = [
  ...Object.keys(KCODE_MCP_TOOLS),
  ...KCODE_MCP_UNPRESENTED_TOOL_NAMES,
];

const isKCodeMcpToolName = (name: string): boolean =>
  Object.hasOwn(KCODE_MCP_TOOLS, name) || KCODE_MCP_UNPRESENTED_TOOL_NAMES.has(name);

export const KCODE_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(KCODE_MCP_TOOLS));
export const KCODE_MCP_KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(
  KCODE_MCP_RESOLVABLE_TOOL_NAMES,
);

const stripToolArguments = (value: string): string => {
  const colon = value.indexOf(":");
  return colon === -1 ? value : value.slice(0, colon).trimEnd();
};

function normalizeKCodeMcpToolLabel(value: string): string {
  const trimmed = value.trimEnd();
  const lower = trimmed.toLowerCase();
  const suffix = lower.endsWith("completed")
    ? "completed"
    : lower.endsWith("complete")
      ? "complete"
      : undefined;
  if (suffix === undefined) return trimmed.trim();
  const prefix = trimmed.slice(0, -suffix.length);
  return prefix.length > 0 && /\s$/.test(prefix) ? prefix.trimEnd().trim() : trimmed.trim();
}

// Timelines resolve every work row's tool name on each update; names repeat across updates.
// ACP titles can carry whole commands, so long labels are parsed but not kept.
const toolNameCache = new Map<string, string | null>();
const TOOL_NAME_CACHE_LIMIT = 10_000;
const TOOL_NAME_CACHE_MAX_KEY_LENGTH = 256;

function resolveKCodeMcpToolName(value: string): string | null {
  if (value.length > TOOL_NAME_CACHE_MAX_KEY_LENGTH) return parseKCodeMcpToolName(value);
  const cached = toolNameCache.get(value);
  if (cached !== undefined) return cached;
  const name = parseKCodeMcpToolName(value);
  if (toolNameCache.size >= TOOL_NAME_CACHE_LIMIT) toolNameCache.clear();
  toolNameCache.set(value, name);
  return name;
}

// ACP tool prefixes vary; match loosely but require a known display-name entry.
function parseKCodeMcpToolName(value: string): string | null {
  const label = normalizeKCodeMcpToolLabel(value).replace(/^@/, "");
  const mcpMatch = /^mcp__(?<server>.+?)__(?<tool>.+)$/i.exec(label);
  if (mcpMatch?.groups) {
    const { server, tool } = mcpMatch.groups;
    return server !== undefined &&
      tool !== undefined &&
      KCODE_MCP_SERVER_ALIASES.has(server.toLowerCase())
      ? stripToolArguments(tool)
      : null;
  }

  const namespaceMatch =
    /^(?<server>kcode(?:[-_ ]?code)?(?:[-_]direct)?)(?:[.:/]|\s*·\s*)(?<tool>.+)$/i.exec(label);
  if (namespaceMatch?.groups) {
    return stripToolArguments(namespaceMatch.groups.tool ?? "");
  }

  const prefixed =
    /^(?:mcp[-_]{1,2})?kcode(?:[-_ ]?code)?(?:[-_]direct)?(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);
  const candidate = stripToolArguments(prefixed?.groups?.tool ?? label);
  if (isKCodeMcpToolName(candidate)) return candidate;
  if (candidate !== label && isKCodeMcpToolName(label)) return label;
  // OpenCode 2 thread prefixes can contain underscores; choose the longest known tool-name suffix.
  if (!/^kcode-/i.test(label)) return null;
  let longest: string | null = null;
  for (const tool of KCODE_MCP_RESOLVABLE_TOOL_NAMES) {
    if (label.endsWith(`_${tool}`) && tool.length > (longest?.length ?? 0)) longest = tool;
  }
  return longest;
}

export function isKCodeMcpServerName(server: string): boolean {
  return KCODE_MCP_SERVER_ALIASES.has(server.toLowerCase());
}

export function resolveKCodeMcpToolId(toolName: string | null | undefined): string | null {
  const name = toolName == null ? null : resolveKCodeMcpToolName(toolName);
  return name !== null && isKCodeMcpToolName(name) ? name : null;
}

type SummaryInput = Readonly<Record<string, unknown>>;

const asSummaryInput = (input: unknown): SummaryInput | undefined =>
  typeof input === "object" && input !== null ? (input as SummaryInput) : undefined;

/** Action tools present each call as the single-purpose tool its action replaced. */
const ACTION_TOOLS: Readonly<Record<string, (action: string) => string | undefined>> = {
  preview_act: (action) => `preview_${action}`,
  kcode_queue: (action) => `kcode_queue_${action}`,
  kcode_pending_request: (action) => `kcode_pending_request_${action}`,
  kcode_thread_transfer: (action) =>
    ({
      fork: "kcode_thread_fork",
      merge_back: "kcode_thread_merge_back",
      status: "kcode_thread_transfers",
    })[action],
};

/** Pass the call's input so an action tool resolves to the labels and summary of its action. */
export function resolveKCodeMcpToolDefinition(
  toolName: string | null | undefined,
  input?: unknown,
): KCodeMcpToolDefinition | null {
  const name = toolName == null ? null : resolveKCodeMcpToolName(toolName);
  if (name === null || !Object.hasOwn(KCODE_MCP_TOOLS, name)) return null;
  const fields = asSummaryInput(input);
  if (name === "pull_request_list") {
    const query = fields?.query ?? asSummaryInput(fields?.args)?.query;
    if (typeof query === "string" && query.trim() !== "") return PULL_REQUEST_SEARCH;
  }
  if (name === "kcode_mcp_server_update" && fields?.server === null) return MCP_SERVER_REMOVE;
  if (name === KCODE_SUITE_SEND_TOOL) {
    const suite = fields?.suite;
    if (typeof suite === "string" && suite.trim() !== "") return suiteSendTo(suite.trim());
  }
  const action = fields?.action;
  const actionTool = typeof action === "string" ? ACTION_TOOLS[name]?.(action) : undefined;
  return actionTool !== undefined && Object.hasOwn(KCODE_MCP_TOOLS, actionTool)
    ? KCODE_MCP_TOOLS[actionTool]!
    : KCODE_MCP_TOOLS[name]!;
}

/** Tools whose summary depends on which fields a call sets. */
const ACTION_SUMMARIES: Readonly<
  Record<string, (input: SummaryInput) => KCodeMcpToolSummaryAction | undefined>
> = {
  kcode_thread_configure: ({ modelSelection }) =>
    modelSelection === undefined ? "thread-configuration" : "thread-configure",
  schedule_task: ({ scheduledTaskId }) =>
    scheduledTaskId === undefined ? "schedule-create" : "schedule-update",
};

export function resolveKCodeMcpSummaryAction(
  toolName: string | null | undefined,
  input: unknown,
): KCodeMcpToolSummaryAction | null {
  const definition = resolveKCodeMcpToolDefinition(toolName, input);
  if (definition === null) return null;
  const summarize = ACTION_SUMMARIES[resolveKCodeMcpToolName(toolName!) ?? ""];
  const fields = asSummaryInput(input);
  return (fields && summarize?.(fields)) ?? definition.summaryAction;
}

/** A Suite report row names the Suite it went to; a title is data, so it is only cached. */
const suiteSendDefinitions = new Map<string, KCodeMcpToolDefinition>();

function suiteSendTo(title: string): KCodeMcpToolDefinition {
  const cached = suiteSendDefinitions.get(title);
  if (cached !== undefined) return cached;
  if (suiteSendDefinitions.size >= TOOL_NAME_CACHE_LIMIT) suiteSendDefinitions.clear();
  const definition = tool(["Message", "Messaging", "Messaged", title], "thread-send");
  suiteSendDefinitions.set(title, definition);
  return definition;
}

export function resolveKCodeMcpToolPresentation(
  toolName: string | null | undefined,
  input?: unknown,
): KCodeMcpToolPresentation | null {
  const definition = resolveKCodeMcpToolDefinition(toolName, input);
  return definition === null ? null : { displayName: definition.displayName, logo: "kcode" };
}
