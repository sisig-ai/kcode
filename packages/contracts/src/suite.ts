/** Reserved Suites identity, its RPC schemas, and the coordinator role it shares with Maestro. */
import {
  EnvironmentId,
  ProjectId,
  SuiteId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import {
  MAESTRO_PROJECT_ID,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
} from "./maestro.ts";
import { ModelSelection } from "./modelSelection.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Reserved project id that hosts every Suite agent on this environment. */
export const SUITES_PROJECT_ID = ProjectId.make("suites");

/** Title shown for the Suites project in the UI. */
export const SUITES_PROJECT_TITLE = "Suites";

/** Directory (under the server base dir) used as the Suites project workspace root. */
export const SUITES_WORKSPACE_DIRNAME = "suites";

/** Marks a thread's provider session as a Suite coordinator for adapters. */
export const SUITE_AGENT_ROLE = "suite" as const;

/** A chat that coordinates other chats, whether Maestro or one Suite agent. */
export const isCoordinatorProjectId = (projectId: ProjectId | string | null | undefined): boolean =>
  projectId === MAESTRO_PROJECT_ID || projectId === SUITES_PROJECT_ID;

export const SUITE_TITLE_MAX_LENGTH = 80;
export const SUITE_GOAL_MAX_LENGTH = 2000;
export const SUITE_INSTRUCTIONS_MAX_LENGTH = 3000;
export const SUITE_ARTIFACT_NAME_MAX_LENGTH = 80;
export const SUITE_ARTIFACT_CONTENT_MAX_LENGTH = 200_000;
export const SUITE_ARTIFACT_MAX_COUNT = 100;
export const SUITE_MEMORY_MAX_ENTRIES = 200;

export const SuiteTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(SUITE_TITLE_MAX_LENGTH));
export type SuiteTitle = typeof SuiteTitle.Type;

export const SuiteGoal = TrimmedString.check(Schema.isMaxLength(SUITE_GOAL_MAX_LENGTH));
export type SuiteGoal = typeof SuiteGoal.Type;

export const SuiteInstructions = TrimmedString.check(
  Schema.isMaxLength(SUITE_INSTRUCTIONS_MAX_LENGTH),
);
export type SuiteInstructions = typeof SuiteInstructions.Type;

export const SuiteArtifactName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SUITE_ARTIFACT_NAME_MAX_LENGTH),
);
export type SuiteArtifactName = typeof SuiteArtifactName.Type;

export const SuiteArtifactContent = Schema.String.check(
  Schema.isMaxLength(SUITE_ARTIFACT_CONTENT_MAX_LENGTH),
);
export type SuiteArtifactContent = typeof SuiteArtifactContent.Type;

export const SuiteThreadSource = Schema.Literals(["launched", "adopted"]);
export type SuiteThreadSource = typeof SuiteThreadSource.Type;

/** A deliberate subset of `ProjectIconColor`, so the web reuses the project swatch classes. */
export const SuiteColor = Schema.Literals([
  "blue",
  "purple",
  "pink",
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "gray",
]);
export type SuiteColor = typeof SuiteColor.Type;

/** A thread that belongs to a Suite, on this environment or a linked one. */
export const SuiteThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  source: SuiteThreadSource,
  addedAt: Schema.String,
  /** True when the member's thread is settled on the server that owns it; absent otherwise. */
  settled: Schema.optionalKey(Schema.Boolean),
});
export type SuiteThread = typeof SuiteThread.Type;

export const SuiteArtifactSummary = Schema.Struct({
  name: SuiteArtifactName,
  revision: Schema.Number,
  updatedAt: Schema.String,
  updatedByThreadId: Schema.NullOr(ThreadId),
  size: Schema.Number,
});
export type SuiteArtifactSummary = typeof SuiteArtifactSummary.Type;

export const SuiteArtifact = Schema.Struct({
  ...SuiteArtifactSummary.fields,
  content: SuiteArtifactContent,
});
export type SuiteArtifact = typeof SuiteArtifact.Type;

/**
 * Who stands behind a memory entry: the user (`owner`), the Suite agent (`coordinator`), or another
 * thread in the Suite (`member`). A member cannot replace an owner entry, only propose a change.
 */
export const SuiteMemoryOrigin = Schema.Literals(["owner", "coordinator", "member"]);
export type SuiteMemoryOrigin = typeof SuiteMemoryOrigin.Type;

/** One durable fact a Suite keeps across its threads. */
export const SuiteMemoryEntry = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  updatedAt: Schema.String,
  /** The thread that last wrote the entry; absent from servers older than this field. */
  updatedByThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  /** Absent from servers older than this field. */
  origin: Schema.optionalKey(SuiteMemoryOrigin),
  /** How many older versions the Suite's own machine keeps, for undo; only in the memory list. */
  versions: Schema.optionalKey(Schema.Number),
});
export type SuiteMemoryEntry = typeof SuiteMemoryEntry.Type;

export const SuiteCommitmentState = Schema.Literals([
  "open",
  "ready_for_review",
  "waiting_user",
  "done",
  "dropped",
]);
export type SuiteCommitmentState = typeof SuiteCommitmentState.Type;

export const SuiteCommitmentOwner = Schema.Literals(["user", "coordinator", "thread"]);
export type SuiteCommitmentOwner = typeof SuiteCommitmentOwner.Type;

/** How a commitment started: the Suite agent's tool, its launch or message to a thread, or the user. */
export const SuiteCommitmentSource = Schema.Literals(["agent", "launch", "steer", "user_intent"]);
export type SuiteCommitmentSource = typeof SuiteCommitmentSource.Type;

export const SUITE_COMMITMENT_OUTCOME_MAX_LENGTH = 300;
export const SUITE_COMMITMENT_TEXT_MAX_LENGTH = 1000;
export const SUITE_COMMITMENT_MAX_OPEN = 100;

/** One promised outcome the Suite tracks until it is done or dropped. Kept on the Suite's own machine. */
export const SuiteCommitment = Schema.Struct({
  id: TrimmedNonEmptyString,
  outcome: Schema.String,
  doneWhen: Schema.String,
  owner: SuiteCommitmentOwner,
  threadEnvironmentId: Schema.NullOr(EnvironmentId),
  threadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(Schema.String),
  state: SuiteCommitmentState,
  dueAt: Schema.NullOr(Schema.String),
  retryAt: Schema.NullOr(Schema.String),
  resolution: Schema.NullOr(Schema.String),
  evidence: Schema.NullOr(Schema.String),
  /** Keys of the owner decisions this commitment was briefed with. */
  reliesOn: Schema.Array(MaestroMemoryKey),
  /** Set when a decision it relies on changed after it opened; cleared by any update. */
  flag: Schema.NullOr(Schema.String),
  source: SuiteCommitmentSource,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
});
export type SuiteCommitment = typeof SuiteCommitment.Type;

export const Suite = Schema.Struct({
  id: SuiteId,
  title: SuiteTitle,
  goal: SuiteGoal,
  // Older servers on linked machines do not send instructions yet.
  instructions: SuiteInstructions.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Older servers on linked machines do not send a color yet.
  color: SuiteColor.pipe(Schema.withDecodingDefault(Effect.succeed("blue" as const))),
  coordinatorThreadId: ThreadId,
  createdAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  members: Schema.Array(SuiteThread),
  artifacts: Schema.Array(SuiteArtifactSummary),
  memoryCount: Schema.Number,
  /** Every unclosed commitment and the newest closed ones; older servers send none. */
  commitments: Schema.Array(SuiteCommitment).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type Suite = typeof Suite.Type;

export const SuitesSnapshot = Schema.Struct({
  suites: Schema.Array(Suite),
});
export type SuitesSnapshot = typeof SuitesSnapshot.Type;

export const SuiteCreateInput = Schema.Struct({
  title: SuiteTitle,
  goal: Schema.optionalKey(SuiteGoal),
  color: Schema.optionalKey(SuiteColor),
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type SuiteCreateInput = typeof SuiteCreateInput.Type;

export const SuiteUpdateInput = Schema.Struct({
  suiteId: SuiteId,
  title: Schema.optionalKey(SuiteTitle),
  goal: Schema.optionalKey(SuiteGoal),
  instructions: Schema.optionalKey(SuiteInstructions),
  color: Schema.optionalKey(SuiteColor),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type SuiteUpdateInput = typeof SuiteUpdateInput.Type;

export const SuiteRemoveThreadInput = Schema.Struct({
  suiteId: SuiteId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type SuiteRemoveThreadInput = typeof SuiteRemoveThreadInput.Type;

export const SuiteReadArtifactInput = Schema.Struct({
  suiteId: SuiteId,
  name: SuiteArtifactName,
});
export type SuiteReadArtifactInput = typeof SuiteReadArtifactInput.Type;

export const SuiteWriteArtifactInput = Schema.Struct({
  suiteId: SuiteId,
  name: SuiteArtifactName,
  content: SuiteArtifactContent,
  expectedRevision: Schema.optionalKey(Schema.Number),
});
export type SuiteWriteArtifactInput = typeof SuiteWriteArtifactInput.Type;

export const SuiteDeleteArtifactInput = Schema.Struct({
  suiteId: SuiteId,
  name: SuiteArtifactName,
});
export type SuiteDeleteArtifactInput = typeof SuiteDeleteArtifactInput.Type;

export const SuiteDeleteArtifactResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type SuiteDeleteArtifactResult = typeof SuiteDeleteArtifactResult.Type;

export const SuiteListMemoriesInput = Schema.Struct({ suiteId: SuiteId });
export type SuiteListMemoriesInput = typeof SuiteListMemoriesInput.Type;

export const SuiteListMemoriesResult = Schema.Struct({
  entries: Schema.Array(SuiteMemoryEntry),
});
export type SuiteListMemoriesResult = typeof SuiteListMemoriesResult.Type;

export const SuiteForgetMemoryInput = Schema.Struct({
  suiteId: SuiteId,
  key: MaestroMemoryKey,
});
export type SuiteForgetMemoryInput = typeof SuiteForgetMemoryInput.Type;

export const SuiteForgetMemoryResult = Schema.Struct({
  removed: Schema.Boolean,
  total: Schema.Number,
});
export type SuiteForgetMemoryResult = typeof SuiteForgetMemoryResult.Type;

export const SuiteUndoMemoryInput = Schema.Struct({
  suiteId: SuiteId,
  key: MaestroMemoryKey,
});
export type SuiteUndoMemoryInput = typeof SuiteUndoMemoryInput.Type;

export const SuiteUndoMemoryResult = Schema.Struct({
  entry: Schema.NullOr(SuiteMemoryEntry),
});
export type SuiteUndoMemoryResult = typeof SuiteUndoMemoryResult.Type;

/** The user's own correction of a memory entry; it becomes an owner entry. */
export const SuiteWriteMemoryInput = Schema.Struct({
  suiteId: SuiteId,
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: Schema.optionalKey(MaestroMemoryKind),
});
export type SuiteWriteMemoryInput = typeof SuiteWriteMemoryInput.Type;

export const SuiteWriteMemoryResult = Schema.Struct({
  entry: SuiteMemoryEntry,
  total: Schema.Number,
});
export type SuiteWriteMemoryResult = typeof SuiteWriteMemoryResult.Type;

/** The user's change to a commitment from the UI: close, drop, or reopen it. */
export const SuiteUpdateCommitmentInput = Schema.Struct({
  suiteId: SuiteId,
  commitmentId: TrimmedNonEmptyString,
  state: SuiteCommitmentState,
  resolution: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(SUITE_COMMITMENT_TEXT_MAX_LENGTH)),
  ),
});
export type SuiteUpdateCommitmentInput = typeof SuiteUpdateCommitmentInput.Type;

export class SuiteError extends Schema.TaggedError<SuiteError>()("SuiteError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
