/** Reserved Suites identity, its RPC schemas, and the coordinator role it shares with Maestro. */
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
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
import { SuiteKanbanSummary } from "./suiteKanban.ts";
import { SuiteWikiSummary } from "./suiteWiki.ts";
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
export const SUITE_SLUG_MAX_LENGTH = 48;

export const SuiteTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(SUITE_TITLE_MAX_LENGTH));
export type SuiteTitle = typeof SuiteTitle.Type;

export const SuiteSlug = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SUITE_SLUG_MAX_LENGTH),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
).annotate({
  description: "Lowercase words joined by single hyphens, such as project-kcode.",
});
export type SuiteSlug = typeof SuiteSlug.Type;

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

/** Lucide icon names a Suite may show; the web maps them straight to a component. */
export const SuiteIcon = Schema.Literals([
  "folder",
  "folder-code",
  "code",
  "terminal",
  "rocket",
  "bot",
  "brain",
  "gem",
  "zap",
  "flame",
  "star",
  "heart",
  "target",
  "flag",
  "trophy",
  "crown",
  "lightbulb",
  "puzzle",
  "wrench",
  "hammer",
  "cog",
  "shield",
  "lock",
  "bug",
  "flask-conical",
  "database",
  "server",
  "cloud",
  "globe",
  "layers",
  "box",
  "package",
  "git-branch",
  "book-open",
  "pen-tool",
  "palette",
  "music",
  "camera",
  "gamepad-2",
  "briefcase",
  "compass",
  "map",
  "leaf",
  "coffee",
  "message-circle",
  "users",
  "house",
  "smartphone",
  "monitor",
  "chart-line",
  "calendar",
  "graduation-cap",
]);
export type SuiteIcon = typeof SuiteIcon.Type;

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

const SUITE_BACKGROUND_DAILY_LIMIT_DEFAULT = 12;
export const SUITE_BACKGROUND_DAILY_LIMIT_MAX = 48;

/** "HH:MM" 24-hour wall time. */
export const SuiteClockTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
export type SuiteClockTime = typeof SuiteClockTime.Type;

/** Background turns do not start inside quiet hours; only approvals notify inside them. */
export const SuiteQuietHours = Schema.Struct({
  start: SuiteClockTime,
  end: SuiteClockTime,
  timeZone: TrimmedNonEmptyString,
});
export type SuiteQuietHours = typeof SuiteQuietHours.Type;

/** What the Suite does on its own between user messages. */
export const SuiteAutonomy = Schema.Struct({
  enabled: Schema.Boolean,
  paused: Schema.Boolean,
  dailyLimit: Schema.Number,
  quietHours: Schema.NullOr(SuiteQuietHours),
  // Absent: the Suite's own chat model runs the background turn.
  backgroundModelSelection: Schema.NullOr(ModelSelection),
  // Background turns started in the last 24 hours, computed by the server.
  turnsToday: Schema.Number,
});
export type SuiteAutonomy = typeof SuiteAutonomy.Type;
export const DEFAULT_SUITE_AUTONOMY: SuiteAutonomy = {
  enabled: true,
  paused: false,
  dailyLimit: SUITE_BACKGROUND_DAILY_LIMIT_DEFAULT,
  quietHours: null,
  backgroundModelSelection: null,
  turnsToday: 0,
};

/** What a Suite may do with no question. One preset today. */
export const SuiteAuthorityPreset = Schema.Literals(["conservative"]);
export type SuiteAuthorityPreset = typeof SuiteAuthorityPreset.Type;

/** What a Suite notifies about at once. Everything else waits in "Needs you". */
export const SuiteAttention = Schema.Struct({
  notifyApprovals: Schema.Boolean,
  notifyFailures: Schema.Boolean,
});
export type SuiteAttention = typeof SuiteAttention.Type;
export const DEFAULT_SUITE_ATTENTION: SuiteAttention = {
  notifyApprovals: true,
  notifyFailures: true,
};

export const SuiteBackgroundOutcome = Schema.Literals(["nothing", "acted", "needs_user"]);
export type SuiteBackgroundOutcome = typeof SuiteBackgroundOutcome.Type;

/** One background turn the server started, and what it found. */
export const SuiteActivity = Schema.Struct({
  id: TrimmedNonEmptyString,
  messageId: Schema.String,
  reasons: Schema.Array(Schema.String),
  catchUp: Schema.Boolean,
  dispatchedAt: Schema.String,
  outcome: Schema.NullOr(SuiteBackgroundOutcome),
  summary: Schema.NullOr(Schema.String),
  checked: Schema.Array(Schema.String),
  recordedAt: Schema.NullOr(Schema.String),
});
export type SuiteActivity = typeof SuiteActivity.Type;

export const SuiteNeedsYouKind = Schema.Literals([
  "approval",
  "question",
  "waiting_user",
  "failed",
  "needs_user",
]);
export type SuiteNeedsYouKind = typeof SuiteNeedsYouKind.Type;

/** One unresolved decision. `id` is the decision's own id, so it is never listed or notified twice. */
export const SuiteNeedsYouItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: SuiteNeedsYouKind,
  title: Schema.String,
  detail: Schema.NullOr(Schema.String),
  threadEnvironmentId: Schema.NullOr(EnvironmentId),
  threadId: Schema.NullOr(ThreadId),
  commitmentId: Schema.NullOr(Schema.String),
  activityId: Schema.NullOr(Schema.String),
  /** The consolidation run a memory-cleanup item links to; older servers send none. */
  proposalRunId: Schema.optionalKey(Schema.String),
  since: Schema.String,
  // Set once, when the server decided to notify.
  notifiedAt: Schema.NullOr(Schema.String),
});
export type SuiteNeedsYouItem = typeof SuiteNeedsYouItem.Type;

export const Suite = Schema.Struct({
  id: SuiteId,
  title: SuiteTitle,
  // Older servers on linked machines do not send a slug yet; those read as empty.
  slug: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  goal: SuiteGoal,
  // Older servers on linked machines do not send instructions yet.
  instructions: SuiteInstructions.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Older servers on linked machines do not send a color yet.
  color: SuiteColor.pipe(Schema.withDecodingDefault(Effect.succeed("blue" as const))),
  // Older servers on linked machines do not send an icon, and newer names must not break a read.
  icon: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  coordinatorThreadId: ThreadId,
  createdAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  members: Schema.Array(SuiteThread),
  artifacts: Schema.Array(SuiteArtifactSummary),
  memoryCount: Schema.Number,
  /** Changes whenever this Suite's memories change; older servers do not send it. */
  memoryStamp: Schema.optionalKey(Schema.String),
  /** Wiki counts and a change stamp; older servers do not send it. */
  wiki: Schema.optionalKey(SuiteWikiSummary),
  /** Kanban prefix, lane counts and a change stamp; older servers do not send it. */
  kanban: Schema.optionalKey(SuiteKanbanSummary),
  /** Every unclosed commitment and the newest closed ones; older servers send none. */
  commitments: Schema.Array(SuiteCommitment).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  autonomy: SuiteAutonomy.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_SUITE_AUTONOMY))),
  authority: SuiteAuthorityPreset.pipe(
    Schema.withDecodingDefault(Effect.succeed("conservative" as const)),
  ),
  attention: SuiteAttention.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SUITE_ATTENTION)),
  ),
  /** The newest background turns the server started; older servers send none. */
  activity: Schema.Array(SuiteActivity).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  needsYou: Schema.Array(SuiteNeedsYouItem).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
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
  icon: Schema.optionalKey(Schema.NullOr(SuiteIcon)),
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type SuiteCreateInput = typeof SuiteCreateInput.Type;

export const SuiteAutonomyPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  paused: Schema.optionalKey(Schema.Boolean),
  dailyLimit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SUITE_BACKGROUND_DAILY_LIMIT_MAX })),
  ),
  quietHours: Schema.optionalKey(Schema.NullOr(SuiteQuietHours)),
  backgroundModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
});
export type SuiteAutonomyPatch = typeof SuiteAutonomyPatch.Type;

export const SuiteAttentionPatch = Schema.Struct({
  notifyApprovals: Schema.optionalKey(Schema.Boolean),
  notifyFailures: Schema.optionalKey(Schema.Boolean),
});
export type SuiteAttentionPatch = typeof SuiteAttentionPatch.Type;

export const SuiteUpdateInput = Schema.Struct({
  suiteId: SuiteId,
  title: Schema.optionalKey(SuiteTitle),
  /** An explicit rename; a title change never moves the slug. */
  slug: Schema.optionalKey(SuiteSlug),
  goal: Schema.optionalKey(SuiteGoal),
  instructions: Schema.optionalKey(SuiteInstructions),
  color: Schema.optionalKey(SuiteColor),
  /** Omitted leaves it unchanged; null clears it back to the dot. */
  icon: Schema.optionalKey(Schema.NullOr(SuiteIcon)),
  archived: Schema.optionalKey(Schema.Boolean),
  autonomy: Schema.optionalKey(SuiteAutonomyPatch),
  attention: Schema.optionalKey(SuiteAttentionPatch),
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

const SUITE_MEMORY_FILTER_MAX_LENGTH = 200;
const SUITE_MEMORY_PAGE_MAX = 200;

export const SuiteListMemoriesInput = Schema.Struct({
  suiteId: SuiteId,
  /** Page size; omitted lists every matching entry, as older clients expect. */
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(SUITE_MEMORY_PAGE_MAX))),
  offset: Schema.optionalKey(NonNegativeInt),
  /** Case-insensitive match against an entry's key or text. */
  query: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(SUITE_MEMORY_FILTER_MAX_LENGTH)),
  ),
});
export type SuiteListMemoriesInput = typeof SuiteListMemoriesInput.Type;

export const SuiteListMemoriesResult = Schema.Struct({
  entries: Schema.Array(SuiteMemoryEntry),
  /** How many entries match the query; absent from servers older than this field. */
  total: Schema.optionalKey(Schema.Number),
  /** True when entries after this page match too; absent from servers older than this field. */
  hasMore: Schema.optionalKey(Schema.Boolean),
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

export const SuiteDismissNeedsYouInput = Schema.Struct({
  suiteId: SuiteId,
  itemId: TrimmedNonEmptyString,
});
export type SuiteDismissNeedsYouInput = typeof SuiteDismissNeedsYouInput.Type;

export const SuiteDismissNeedsYouResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type SuiteDismissNeedsYouResult = typeof SuiteDismissNeedsYouResult.Type;

export class SuiteError extends Schema.TaggedError<SuiteError>()("SuiteError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
