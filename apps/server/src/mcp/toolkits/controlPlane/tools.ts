/** The standalone control plane an outside orchestrator drives: Maestro, Suites and the fleet. */
import {
  EnvironmentId,
  IsoDateTime,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadStatus,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  SuiteArtifactName,
  SuiteCommitment,
  SuiteGoal,
  SuiteInstructions,
  SuiteNeedsYouItem,
  SuiteSlug,
  SuiteThread,
  SuiteTitle,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as MaestroService from "../../../maestro/MaestroService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { SuiteSummary } from "../maestroSuites/tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ServerEnvironment.ServerEnvironmentIdentity,
  SuiteService.SuiteService,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
  MaestroService.MaestroService,
  PeerForwarding.PeerForwarding,
];

/** A Suite named the same way every Suite tool accepts: slug, an old slug it left behind, or id. */
export const SuiteRef = TrimmedNonEmptyString.annotate({
  description:
    'The Suite: its slug, an old slug it left behind, or its id, e.g. "project-kcode". Cross-environment refs are not supported yet.',
});

/** A Suite as the control plane lists it: Maestro's summary plus its slug and needs-you count. */
export const ControlPlaneSuiteSummary = Schema.Struct({
  ...SuiteSummary.fields,
  slug: Schema.String,
  needsYou: Schema.Number,
});
export type ControlPlaneSuiteSummary = typeof ControlPlaneSuiteSummary.Type;

export const SuiteListInput = Schema.Struct({
  includeArchived: Schema.optional(
    Schema.Boolean.annotate({ description: "Also list archived Suites. Defaults to false." }),
  ),
});
export type SuiteListInput = typeof SuiteListInput.Type;

export const SuiteListResult = Schema.Struct({
  suites: Schema.Array(ControlPlaneSuiteSummary),
});
export type SuiteListResult = typeof SuiteListResult.Type;

export const SuiteGetInput = Schema.Struct({ suite: SuiteRef });
export type SuiteGetInput = typeof SuiteGetInput.Type;

export const SuiteGetResult = Schema.Struct({
  suite: ControlPlaneSuiteSummary,
  instructions: SuiteInstructions,
  members: Schema.Array(SuiteThread),
  artifactNames: Schema.Array(SuiteArtifactName),
  needsYou: Schema.Array(SuiteNeedsYouItem),
  openCommitments: Schema.Array(SuiteCommitment),
  coordinatorThreadId: ThreadId,
});
export type SuiteGetResult = typeof SuiteGetResult.Type;

export const SuiteCreateInput = Schema.Struct({
  title: SuiteTitle.annotate({ description: "Short name the user will see, under 80 characters." }),
  goal: Schema.optional(SuiteGoal).annotate({
    description: "What this Suite is for, in the user's own terms. The Suite agent reads it.",
  }),
  slug: Schema.optional(SuiteSlug).annotate({
    description: "A stable URL-safe name. Omit to derive one from the title.",
  }),
});
export type SuiteCreateInput = typeof SuiteCreateInput.Type;

export const SuiteCreateResult = ControlPlaneSuiteSummary;
export type SuiteCreateResult = typeof SuiteCreateResult.Type;

export const SuiteUpdateInput = Schema.Struct({
  suite: SuiteRef,
  title: Schema.optional(SuiteTitle),
  goal: Schema.optional(SuiteGoal),
  instructions: Schema.optional(SuiteInstructions),
  slug: Schema.optional(
    SuiteSlug.annotate({
      description: "An explicit rename; the old slug keeps resolving as an alias.",
    }),
  ),
  archived: Schema.optional(Schema.Boolean),
  paused: Schema.optional(
    Schema.Boolean.annotate({ description: "Pause the Suite's own background turns." }),
  ),
});
export type SuiteUpdateInput = typeof SuiteUpdateInput.Type;

export const SuiteUpdateResult = ControlPlaneSuiteSummary;
export type SuiteUpdateResult = typeof SuiteUpdateResult.Type;

/** Every `kcode_thread_read` input except the thread, which the Suite or Maestro supplies. */
const ThreadReadArguments = Schema.Struct(
  (() => {
    const {
      environmentId: _environmentId,
      threadId: _threadId,
      ...fields
    } = OrchestratorMcpThreadReadInput.fields;
    return fields;
  })(),
);

/** Every `kcode_thread_wait` input except the thread, which the Suite or Maestro supplies. */
const ThreadWaitArguments = Schema.Struct(
  (() => {
    const {
      environmentId: _environmentId,
      threadId: _threadId,
      ...fields
    } = OrchestratorMcpThreadWaitInput.fields;
    return fields;
  })(),
);

export const MaestroSendInput = Schema.Struct({
  message: OrchestratorMcpThreadSendInput.fields.message.annotate({
    description: "What Maestro should do or answer.",
  }),
});
export type MaestroSendInput = typeof MaestroSendInput.Type;

export const SuiteSendInput = Schema.Struct({
  suite: SuiteRef,
  message: OrchestratorMcpThreadSendInput.fields.message.annotate({
    description: "What the Suite's coordinator should do or answer.",
  }),
});
export type SuiteSendInput = typeof SuiteSendInput.Type;

export const MaestroStatusResult = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  title: Schema.NullOr(Schema.String),
  status: Schema.NullOr(OrchestratorMcpThreadStatus),
  lastActivityAt: Schema.NullOr(IsoDateTime),
});
export type MaestroStatusResult = typeof MaestroStatusResult.Type;

export const FleetStatusInput = Schema.Struct({
  includeArchived: Schema.optional(
    Schema.Boolean.annotate({ description: "Also report archived Suites. Defaults to false." }),
  ),
});
export type FleetStatusInput = typeof FleetStatusInput.Type;

export const FleetStatusResult = Schema.Struct({
  maestro: Schema.Struct({
    threadId: Schema.NullOr(ThreadId),
    status: Schema.NullOr(OrchestratorMcpThreadStatus),
    lastActivityAt: Schema.NullOr(IsoDateTime),
  }),
  suites: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      title: SuiteTitle,
      goal: SuiteGoal,
      archived: Schema.Boolean,
      status: OrchestratorMcpThreadStatus,
      needsYou: Schema.Number,
      openCommitments: Schema.Number,
      lastActivityAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  environments: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      reachable: Schema.Boolean,
    }),
  ),
});
export type FleetStatusResult = typeof FleetStatusResult.Type;

const readOnly = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false) as T;

const writing = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false) as T;

const FleetStatusTool = readOnly(
  Tool.make("kcode_fleet_status", {
    description:
      "Read the whole control plane at once: Maestro, every Suite with its status and open work, and linked environments. Example: call it at the start of a turn to decide what needs attention.",
    parameters: FleetStatusInput,
    success: FleetStatusResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Read the fleet status")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const MaestroStatusTool = readOnly(
  Tool.make("maestro_status", {
    description:
      "Read Maestro's conversation state: its thread id, run status, title and last activity. Example: call it before maestro_read to see whether Maestro is running.",
    success: MaestroStatusResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Read Maestro's status")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const MaestroReadTool = readOnly(
  Tool.make("maestro_read", {
    description:
      "Read Maestro's recent turns, like kcode_thread_read but without a thread id. Example: read here after maestro_status shows Maestro settled.",
    parameters: ThreadReadArguments,
    success: OrchestratorMcpThreadReadResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Read Maestro's conversation")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const MaestroSendTool = writing(
  Tool.make("maestro_send", {
    description:
      'Send Maestro a message, starting or queueing its turn. Example: maestro_send { message: "Check the deploy" }.',
    parameters: MaestroSendInput,
    success: OrchestratorMcpThreadSendResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Message Maestro")
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const MaestroWaitTool = readOnly(
  Tool.make("maestro_wait", {
    description:
      "Wait for Maestro's run to settle, like kcode_thread_wait but without a thread id. Example: maestro_wait { timeoutMs: 30000 }.",
    parameters: ThreadWaitArguments,
    success: OrchestratorMcpThreadWaitResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Wait for Maestro")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteListTool = readOnly(
  Tool.make("suite_list", {
    description:
      "List Suites with their slug, goal, status and open work. Example: suite_list {} shows every Suite the control plane can drive.",
    parameters: SuiteListInput,
    success: SuiteListResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "List Suites")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteGetTool = readOnly(
  Tool.make("suite_get", {
    description:
      'Read one Suite by slug, old slug or id: instructions, members, artifacts, needs-you items and open commitments. Example: suite_get { suite: "project-kcode" }.',
    parameters: SuiteGetInput,
    success: SuiteGetResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Read a Suite")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteCreateTool = writing(
  Tool.make("suite_create", {
    description:
      'Create a Suite owned by this control plane. Example: suite_create { title: "Release 3.0", slug: "release-3" }.',
    parameters: SuiteCreateInput,
    success: SuiteCreateResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Create a Suite")
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteUpdateTool = writing(
  Tool.make("suite_update", {
    description:
      'Change a Suite\'s title, goal, instructions, slug, archive or pause state. Example: suite_update { suite: "release-3", paused: true }.',
    parameters: SuiteUpdateInput,
    success: SuiteUpdateResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Update a Suite")
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteReadTool = readOnly(
  Tool.make("suite_read", {
    description:
      'Read a Suite\'s coordinator conversation, like kcode_thread_read but naming the Suite. Example: suite_read { suite: "release-3" }.',
    parameters: Schema.Struct({ suite: SuiteRef, ...ThreadReadArguments.fields }),
    success: OrchestratorMcpThreadReadResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Read a Suite's conversation")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteSendTool = writing(
  Tool.make("suite_send", {
    description:
      'Message a Suite\'s coordinator, starting or queueing its turn. Example: suite_send { suite: "release-3", message: "What is blocking the release?" }.',
    parameters: SuiteSendInput,
    success: OrchestratorMcpThreadSendResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Message a Suite's coordinator")
  .annotate(Tool.Idempotent, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

const SuiteWaitTool = readOnly(
  Tool.make("suite_wait", {
    description:
      'Wait for a Suite coordinator\'s run to settle, like kcode_thread_wait but naming the Suite. Example: suite_wait { suite: "release-3", timeoutMs: 30000 }.',
    parameters: Schema.Struct({ suite: SuiteRef, ...ThreadWaitArguments.fields }),
    success: OrchestratorMcpThreadWaitResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  }),
)
  .annotate(Tool.Title, "Wait for a Suite")
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToExternalControlOnly);

export const ControlPlaneToolkit = Toolkit.make(
  FleetStatusTool,
  MaestroStatusTool,
  MaestroReadTool,
  MaestroSendTool,
  MaestroWaitTool,
  SuiteListTool,
  SuiteGetTool,
  SuiteCreateTool,
  SuiteUpdateTool,
  SuiteReadTool,
  SuiteSendTool,
  SuiteWaitTool,
);
