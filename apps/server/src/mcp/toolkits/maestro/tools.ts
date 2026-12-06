import {
  McpCapabilityUnavailableError,
  PositiveInt,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as ServerConfig from "../../../config.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  OrchestrationEngine.OrchestrationEngineService,
  ProjectionSnapshotQuery.ProjectionSnapshotQuery,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class MaestroThreadNotFoundError extends Schema.TaggedError<MaestroThreadNotFoundError>()(
  "MaestroThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found on this environment.`;
  }
}

export class MaestroSelfSteeringError extends Schema.TaggedError<MaestroSelfSteeringError>()(
  "MaestroSelfSteeringError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} is this Maestro conversation. Act on another thread instead.`;
  }
}

export class MaestroSpawnCapError extends Schema.TaggedError<MaestroSpawnCapError>()(
  "MaestroSpawnCapError",
  { limit: Schema.Int },
) {
  override get message(): string {
    return `This turn already spawned ${this.limit} threads, the maximum. Wait for them or ask the user before spawning more.`;
  }
}

export class MaestroProjectTargetError extends Schema.TaggedError<MaestroProjectTargetError>()(
  "MaestroProjectTargetError",
  {},
) {
  override get message(): string {
    return "Cannot spawn a thread in the Maestro project. Pass a real project (id or workspace path).";
  }
}

export class MaestroProjectNotFoundError extends Schema.TaggedError<MaestroProjectNotFoundError>()(
  "MaestroProjectNotFoundError",
  { project: Schema.String },
) {
  override get message(): string {
    return `Project '${this.project}' was not found. Call maestro_find_projects for the available ids and paths.`;
  }
}

export class MaestroModelUnavailableError extends Schema.TaggedError<MaestroModelUnavailableError>()(
  "MaestroModelUnavailableError",
  {},
) {
  override get message(): string {
    return "No model is available for this spawn. Pass model {providerInstanceId, model}, or set one on the project.";
  }
}

export class MaestroDispatchFailedError extends Schema.TaggedError<MaestroDispatchFailedError>()(
  "MaestroDispatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The orchestration engine rejected the command.";
  }
}

export class MaestroFileAccessDeniedError extends Schema.TaggedError<MaestroFileAccessDeniedError>()(
  "MaestroFileAccessDeniedError",
  { path: Schema.String },
) {
  override get message(): string {
    return `Refusing to read ${this.path}: it is outside the allowed roots (home directory and KCode state directory) or inside a secrets directory.`;
  }
}

export class MaestroFileTooLargeError extends Schema.TaggedError<MaestroFileTooLargeError>()(
  "MaestroFileTooLargeError",
  { path: Schema.String, sizeBytes: Schema.Int, limitBytes: Schema.Int },
) {
  override get message(): string {
    return `Refusing to read ${this.path}: ${this.sizeBytes} bytes exceeds the ${this.limitBytes} byte limit.`;
  }
}

export class MaestroFileReadFailedError extends Schema.TaggedError<MaestroFileReadFailedError>()(
  "MaestroFileReadFailedError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.path}.`;
  }
}

export const MaestroToolError = Schema.Union([
  McpCapabilityUnavailableError,
  MaestroThreadNotFoundError,
  MaestroSelfSteeringError,
  MaestroSpawnCapError,
  MaestroProjectTargetError,
  MaestroProjectNotFoundError,
  MaestroModelUnavailableError,
  MaestroDispatchFailedError,
  MaestroFileAccessDeniedError,
  MaestroFileTooLargeError,
  MaestroFileReadFailedError,
]);
export type MaestroToolError = typeof MaestroToolError.Type;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export const MaestroSpawnThreadInput = Schema.Struct({
  prompt: TrimmedNonEmptyString.annotate({
    description:
      "The full task prompt for the new thread. Be specific: goal, constraints, files to start from, and how to verify.",
  }),
  title: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Short thread title shown in the sidebar. Defaults to the prompt's first line.",
    }),
  ),
  project: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description:
        "Target project id, an existing workspace path, or a NEW absolute path (~/... allowed) — new paths create the project. Omit it when the environment has exactly one non-Maestro project.",
    }),
  ),
  model: Schema.optional(
    Schema.Struct({
      providerInstanceId: ProviderInstanceId.annotate({
        description: "Provider instance id, as returned by the environment's provider catalog.",
      }),
      model: TrimmedNonEmptyString.annotate({
        description: "Exact model slug for that provider instance. Never invent one.",
      }),
    }).annotate({
      description: "Model for the child thread. Defaults to the project's default model.",
    }),
  ),
  runtimeMode: Schema.optional(
    RuntimeMode.annotate({
      description:
        "Child runtime mode. Defaults to approval-required so the user approves the child's edits.",
    }),
  ),
});
export type MaestroSpawnThreadInput = typeof MaestroSpawnThreadInput.Type;

export const MaestroSendThreadInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "Thread to message." }),
  message: TrimmedNonEmptyString.annotate({ description: "Follow-up message text." }),
  mode: Schema.optional(
    Schema.Literals(["queue", "interrupt"]).annotate({
      description:
        "queue (default) steers or queues into the running turn, or starts a turn when idle. interrupt stops the current turn first.",
    }),
  ),
});
export type MaestroSendThreadInput = typeof MaestroSendThreadInput.Type;

export const MaestroReadThreadInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "Thread to read." }),
  limit: Schema.optional(
    PositiveInt.annotate({
      description: "Maximum recent messages to return. Defaults to 20, capped at 100.",
    }),
  ),
});
export type MaestroReadThreadInput = typeof MaestroReadThreadInput.Type;

export const MaestroListThreadsInput = Schema.Struct({
  query: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Optional search over titles and message text (at least 2 characters).",
    }),
  ),
  project: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Restrict to this project id or workspace path.",
    }),
  ),
  active: Schema.optional(
    Schema.Boolean.annotate({
      description: "Only threads that are not archived. Defaults to false.",
    }),
  ),
});
export type MaestroListThreadsInput = typeof MaestroListThreadsInput.Type;

export const MaestroWaitThreadInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "Thread to wait for." }),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_800_000 })).annotate({
      description:
        "Maximum wait in milliseconds. Defaults to 600000 (10 minutes), capped at 1800000.",
    }),
  ),
});
export type MaestroWaitThreadInput = typeof MaestroWaitThreadInput.Type;

export const MaestroInterruptThreadInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "Thread whose running turn should stop." }),
});
export type MaestroInterruptThreadInput = typeof MaestroInterruptThreadInput.Type;

export const MaestroReadFileInput = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({
    description:
      "Absolute path, or a path starting with ~. Files must be under the user's home directory or the KCode state directory, and never under a secrets directory.",
  }),
});
export type MaestroReadFileInput = typeof MaestroReadFileInput.Type;

export const MaestroFindProjectsInput = Schema.Struct({
  query: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Optional case-insensitive filter over project titles and workspace paths.",
    }),
  ),
});
export type MaestroFindProjectsInput = typeof MaestroFindProjectsInput.Type;

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

const MaestroTurnState = Schema.Literals(["running", "interrupted", "completed", "error"]);

export const MaestroLatestTurn = Schema.Struct({
  turnId: Schema.String,
  state: MaestroTurnState,
  requestedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
});
export type MaestroLatestTurn = typeof MaestroLatestTurn.Type;

const MaestroSessionStatus = Schema.NullOr(
  Schema.Literals(["idle", "starting", "running", "ready", "interrupted", "stopped", "error"]),
);

export const MaestroThreadMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant", "system", "reasoning"]),
  text: Schema.String.annotate({
    description: "Message text, truncated to its first 2000 characters.",
  }),
  attachments: Schema.Array(Schema.Struct({ type: Schema.String, name: Schema.String })),
  turnId: Schema.NullOr(Schema.String),
  streaming: Schema.Boolean,
  createdAt: Schema.String,
});
export type MaestroThreadMessage = typeof MaestroThreadMessage.Type;

export const MaestroThreadActivity = Schema.Struct({
  kind: Schema.String,
  summary: Schema.String,
  tone: Schema.Literals(["info", "tool", "approval", "error"]),
  createdAt: Schema.String,
});
export type MaestroThreadActivity = typeof MaestroThreadActivity.Type;

export const MaestroSpawnThreadResult = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  link: Schema.String.annotate({ description: "Relative app link the user can open." }),
});
export type MaestroSpawnThreadResult = typeof MaestroSpawnThreadResult.Type;

export const MaestroSendThreadResult = Schema.Struct({
  threadId: Schema.String,
  mode: Schema.Literals(["queue", "interrupt"]),
  threadWasRunning: Schema.Boolean,
});
export type MaestroSendThreadResult = typeof MaestroSendThreadResult.Type;

export const MaestroReadThreadResult = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  sessionStatus: MaestroSessionStatus,
  latestTurn: Schema.NullOr(MaestroLatestTurn),
  messages: Schema.Array(MaestroThreadMessage),
  activities: Schema.Array(MaestroThreadActivity),
});
export type MaestroReadThreadResult = typeof MaestroReadThreadResult.Type;

export const MaestroThreadSummary = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["running", "blocked", "idle", "archived"]),
  sessionStatus: MaestroSessionStatus,
  latestTurnState: Schema.NullOr(MaestroTurnState),
  updatedAt: Schema.String,
});
export type MaestroThreadSummary = typeof MaestroThreadSummary.Type;

export const MaestroListThreadsResult = Schema.Struct({
  threads: Schema.Array(MaestroThreadSummary),
});
export type MaestroListThreadsResult = typeof MaestroListThreadsResult.Type;

export const MaestroWaitThreadResult = Schema.Struct({
  threadId: Schema.String,
  timedOut: Schema.Boolean,
  sessionStatus: MaestroSessionStatus,
  latestTurn: Schema.NullOr(MaestroLatestTurn),
  latestAssistantMessage: Schema.NullOr(Schema.String),
});
export type MaestroWaitThreadResult = typeof MaestroWaitThreadResult.Type;

export const MaestroInterruptThreadResult = Schema.Struct({
  threadId: Schema.String,
  interrupted: Schema.Boolean,
});
export type MaestroInterruptThreadResult = typeof MaestroInterruptThreadResult.Type;

export const MaestroReadFileResult = Schema.Struct({
  path: Schema.String,
  contents: Schema.String,
  bytes: Schema.Int,
});
export type MaestroReadFileResult = typeof MaestroReadFileResult.Type;

export const MaestroProjectSummary = Schema.Struct({
  projectId: Schema.String,
  title: Schema.String,
  workspaceRoot: Schema.String,
  defaultModel: Schema.NullOr(Schema.String),
  defaultProviderInstanceId: Schema.NullOr(Schema.String),
});
export type MaestroProjectSummary = typeof MaestroProjectSummary.Type;

export const MaestroFindProjectsResult = Schema.Struct({
  projects: Schema.Array(MaestroProjectSummary),
});
export type MaestroFindProjectsResult = typeof MaestroFindProjectsResult.Type;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const MaestroSpawnThreadTool = Tool.make("maestro_spawn_thread", {
  description:
    "Create a thread in a real project and start its first turn with the given prompt. Use this for every implementation, investigation, or verification task. Returns the thread id and an app link. Example: {prompt:'Fix the failing auth test', project:'kcode', model:{providerInstanceId:'claude', model:'claude-sonnet-4-5'}}. Spawns default to approval-required; at most 8 per turn.",
  parameters: MaestroSpawnThreadInput,
  success: MaestroSpawnThreadResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Spawn a delegated thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MaestroSendThreadTool = Tool.make("maestro_send_thread", {
  description:
    "Send a follow-up to one thread. mode 'queue' (default) steers or queues into the running turn, or starts a turn when the thread is idle. mode 'interrupt' stops the current turn and starts the new message. Example: {threadId:'abc', message:'Also update the changelog', mode:'queue'}.",
  parameters: MaestroSendThreadInput,
  success: MaestroSendThreadResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Message a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MaestroReadThreadTool = Tool.make("maestro_read_thread", {
  description:
    "Read a thread's compact state: recent messages (text head), latest turn status, and the newest activities. Use it after a wait or when the user asks what a thread is doing. Example: {threadId:'abc', limit:10}.",
  parameters: MaestroReadThreadInput,
  success: MaestroReadThreadResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Read a thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MaestroListThreadsTool = Tool.make("maestro_list_threads", {
  description:
    "List or search threads on this environment with their status and last update. Use it to find existing work before spawning a duplicate. Example: {query:'flappy', active:true}.",
  parameters: MaestroListThreadsInput,
  success: MaestroListThreadsResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "List threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MaestroWaitThreadTool = Tool.make("maestro_wait_thread", {
  description:
    "Wait until a thread's turn is no longer running, then return its final status and latest assistant message. Prefer this over repeatedly reading. Example: {threadId:'abc', timeoutMs:600000}.",
  parameters: MaestroWaitThreadInput,
  success: MaestroWaitThreadResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Wait for a thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MaestroInterruptThreadTool = Tool.make("maestro_interrupt_thread", {
  description:
    "Stop a thread's running turn. Use only when the user asked or the work is clearly wrong; say why in your reply. Example: {threadId:'abc'}.",
  parameters: MaestroInterruptThreadInput,
  success: MaestroInterruptThreadResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

const MaestroReadFileTool = Tool.make("maestro_read_file", {
  description:
    "Read one file (up to 256 KiB) from the user's home directory or the KCode state directory. Secrets directories are refused. Use it for context, never to write. Example: {path:'~/Developer/kcode/package.json'}.",
  parameters: MaestroReadFileInput,
  success: MaestroReadFileResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Read a file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MaestroFindProjectsTool = Tool.make("maestro_find_projects", {
  description:
    "List projects on this environment with their ids and workspace roots, optionally filtered. Call it before spawning when you do not know the target project. Example: {query:'kcode'}.",
  parameters: MaestroFindProjectsInput,
  success: MaestroFindProjectsResult,
  failure: MaestroToolError,
  dependencies,
})
  .annotate(Tool.Title, "Find projects")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const MaestroToolkit = Toolkit.make(
  MaestroSpawnThreadTool,
  MaestroSendThreadTool,
  MaestroReadThreadTool,
  MaestroListThreadsTool,
  MaestroWaitThreadTool,
  MaestroInterruptThreadTool,
  MaestroReadFileTool,
  MaestroFindProjectsTool,
);
