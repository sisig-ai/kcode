/**
 * Storage and coordination for Suites: the Suite rows, their member threads, per-Suite memory and
 * artifacts, all in server-owned side tables with one change stream for clients.
 */
import {
  CommandId,
  type ConsolidationOp,
  ConsolidationOp as ConsolidationOpSchema,
  type ControlPlaneScopeId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  MAESTRO_RUNTIME_MODE,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
  MemoryConsolidationSource,
  type MemoryProposal,
  MemoryProposalState,
  ModelSelection,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_BACKGROUND_DAILY_LIMIT_MAX,
  SUITE_MEMORY_MAX_ENTRIES,
  SUITES_PROJECT_ID,
  SUITES_PROJECT_TITLE,
  SUITES_WORKSPACE_DIRNAME,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SuiteArtifactContent,
  SuiteArtifactName,
  type SuiteActivity,
  type SuiteAutonomy,
  SuiteAuthorityPreset,
  SuiteBackgroundOutcome,
  SuiteColor,
  SuiteCreateInput,
  type SuiteDismissNeedsYouInput,
  type SuiteDismissNeedsYouResult,
  SuiteId,
  SuiteMemoryEntry as SuiteMemoryEntrySchema,
  type SuiteNeedsYouItem,
  SuiteNeedsYouKind,
  SuiteQuietHours,
  type Suite,
  type SuiteArtifact,
  type SuiteArtifactSummary,
  type SuiteAttention,
  type SuiteCommitment,
  type SuiteCommitmentOwner,
  type SuiteCommitmentSource,
  type SuiteCommitmentState,
  SUITE_COMMITMENT_MAX_OPEN,
  SUITE_COMMITMENT_OUTCOME_MAX_LENGTH,
  SUITE_COMMITMENT_TEXT_MAX_LENGTH,
  type SuiteMemoryEntry,
  type SuiteMemoryOrigin,
  type SuiteThread,
  type SuiteThreadSource,
  SuiteUpdateInput,
  type SuitesSnapshot,
  suiteScopeId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import { deriveKanbanPrefix, uniqueKanbanPrefix } from "@kcode/shared/suiteKanban";
import {
  isValidSuiteSlug,
  looksLikeSuiteId,
  slugifySuiteTitle,
  uniqueSuiteSlug,
} from "@kcode/shared/suiteSlug";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest of text already in hand.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { deleteArtifactLinks, readKanbanSummary } from "../kanban/KanbanStore.ts";
import { memoryFullReason } from "../maestro/memoryLimit.ts";
import { memoryStamp, type ConsolidationEntry, type VerifiedOp } from "../consolidation/plan.ts";
import { readWikiSummary } from "../wiki/SuiteWikiSources.ts";
import {
  COMMITMENT_COLUMNS,
  type CommitmentRow,
  DEFAULT_THREAD_DONE_WHEN,
  encodeReliesOn,
  evidenceGap,
  outcomeOf,
  toCommitment,
} from "./commitments.ts";
import { MEMORY_PROPOSAL_ITEM_PREFIX } from "./sweep.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeResolveModelSelection } from "../maestro/MaestroService.ts";

export class SuiteNotFoundError extends Schema.TaggedError<SuiteNotFoundError>()(
  "SuiteNotFoundError",
  {
    suiteId: SuiteId,
  },
) {}

/** A plain sentence, safe to hand back to an agent or a person. */
export class SuiteInputError extends Schema.TaggedError<SuiteInputError>()("SuiteInputError", {
  reason: TrimmedNonEmptyString,
}) {}

export class SuiteArtifactConflictError extends Schema.TaggedError<SuiteArtifactConflictError>()(
  "SuiteArtifactConflictError",
  {
    artifactName: SuiteArtifactName,
    currentRevision: Schema.Number,
  },
) {}

export class SuiteStoreError extends Schema.TaggedError<SuiteStoreError>()("SuiteStoreError", {
  operation: Schema.Literals([
    "list",
    "read",
    "create",
    "update",
    "add-thread",
    "remove-thread",
    "read-memory",
    "write-memory",
    "forget-memory",
    "commitment",
    "read-artifact",
    "write-artifact",
    "delete-artifact",
    "needs-you",
    "consolidation",
  ]),
  cause: Schema.Defect(),
}) {}

/**
 * A standby copy is read-only, so a write here would be overwritten by the machine that owns the
 * Suite: the refusal names that machine.
 */
export class SuiteReadOnlyError extends Schema.TaggedError<SuiteReadOnlyError>()(
  "SuiteReadOnlyError",
  {
    suiteId: SuiteId,
    ownerEnvironmentId: Schema.NullOr(EnvironmentId),
    message: Schema.String,
  },
) {}

/** A consolidation run or proposal that cannot be applied as stored: stale lease, wrong state. */
export class SuiteConsolidationError extends Schema.TaggedError<SuiteConsolidationError>()(
  "SuiteConsolidationError",
  {
    suiteId: SuiteId,
    reason: TrimmedNonEmptyString,
  },
) {}

export interface SuiteServiceShape {
  /** Every Suite, archived ones included, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<Suite>, SuiteStoreError>;
  /** The current snapshot first, then a full snapshot after every mutation. */
  readonly changes: Stream.Stream<SuitesSnapshot, SuiteStoreError>;
  readonly get: (suiteId: SuiteId) => Effect.Effect<Suite, SuiteNotFoundError | SuiteStoreError>;
  /** A Suite by slug, by an old slug it left behind, or by id. */
  readonly resolveSuite: (
    ref: string,
  ) => Effect.Effect<Suite, SuiteNotFoundError | SuiteStoreError>;
  readonly create: (
    input: SuiteCreateInput,
  ) => Effect.Effect<Suite, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly update: (
    input: SuiteUpdateInput,
  ) => Effect.Effect<
    Suite,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly suiteOfCoordinator: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<Suite>, SuiteStoreError>;
  readonly suiteOfThread: (input: {
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<
    Option.Option<{ readonly suite: Suite; readonly agent: boolean }>,
    SuiteStoreError
  >;
  readonly addThread: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly source: SuiteThreadSource;
  }) => Effect.Effect<
    Suite,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly removeThread: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<
    { readonly removed: boolean; readonly suite: Suite },
    SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly readMemories: (input: {
    readonly suiteId: SuiteId;
    readonly query?: string;
  }) => Effect.Effect<ReadonlyArray<SuiteMemoryEntry>, SuiteNotFoundError | SuiteStoreError>;
  readonly writeMemory: (input: {
    readonly suiteId: SuiteId;
    readonly key: string;
    readonly text: string;
    readonly kind?: MaestroMemoryKind;
    readonly threadId?: ThreadId;
    /** When the write was made, for one that arrives from a linked machine; now when omitted. */
    readonly updatedAt?: string;
    /** Who stands behind it, when the caller knows better than the thread id (a linked machine). */
    readonly origin?: SuiteMemoryOrigin;
  }) => Effect.Effect<
    {
      readonly entry: SuiteMemoryEntry;
      readonly total: number;
      /** Set when a member's change to an owner entry was kept as a proposal instead. */
      readonly proposalFor?: string;
    },
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly forgetMemory: (input: {
    readonly suiteId: SuiteId;
    readonly key: string;
    /** The thread that asked; absent when the user forgets from the UI. */
    readonly threadId?: ThreadId;
    readonly origin?: SuiteMemoryOrigin;
  }) => Effect.Effect<
    { readonly removed: boolean; readonly total: number },
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** A page of memories with how many older versions each keeps, for the Memories tab. */
  readonly listMemories: (input: {
    readonly suiteId: SuiteId;
    readonly limit?: number;
    readonly offset?: number;
    readonly query?: string;
  }) => Effect.Effect<
    {
      readonly entries: ReadonlyArray<SuiteMemoryEntry>;
      readonly total: number;
      readonly hasMore: boolean;
    },
    SuiteNotFoundError | SuiteStoreError
  >;
  /** Puts back the newest older version of an entry; the user's action from the Memories tab. */
  readonly undoMemory: (input: {
    readonly suiteId: SuiteId;
    readonly key: string;
  }) => Effect.Effect<
    { readonly entry: SuiteMemoryEntry | null },
    SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly listCommitments: (input: {
    readonly suiteId: SuiteId;
    readonly includeClosed?: boolean;
  }) => Effect.Effect<ReadonlyArray<SuiteCommitment>, SuiteNotFoundError | SuiteStoreError>;
  readonly openCommitment: (input: {
    readonly suiteId: SuiteId;
    readonly outcome: string;
    readonly doneWhen: string;
    readonly owner: SuiteCommitmentOwner;
    readonly source: SuiteCommitmentSource;
    readonly thread?: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    readonly dueAt?: string;
    readonly retryAt?: string;
    readonly reliesOn?: ReadonlyArray<string>;
    /** What started it, so the same message never opens it twice. */
    readonly sourceRef?: string;
  }) => Effect.Effect<
    SuiteCommitment,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  readonly updateCommitment: (input: {
    readonly suiteId: SuiteId;
    readonly commitmentId: string;
    readonly outcome?: string;
    readonly doneWhen?: string;
    readonly owner?: SuiteCommitmentOwner;
    readonly state?: "open" | "ready_for_review" | "waiting_user";
    readonly dueAt?: string | null;
    readonly retryAt?: string | null;
    readonly evidence?: string;
  }) => Effect.Effect<
    SuiteCommitment,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /**
   * Done needs evidence that answers the done rule, unless the user closes it. Dropped needs a
   * reason. Reopening is an update to `open` by the user.
   */
  readonly closeCommitment: (input: {
    readonly suiteId: SuiteId;
    readonly commitmentId: string;
    readonly state: "done" | "dropped";
    readonly resolution: string;
    readonly evidence?: string;
    readonly byUser?: boolean;
  }) => Effect.Effect<
    SuiteCommitment,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** The user's change from the Commitments tab: done or dropped without the guard, or reopen. */
  readonly setCommitmentStateByUser: (input: {
    readonly suiteId: SuiteId;
    readonly commitmentId: string;
    readonly state: SuiteCommitmentState;
    readonly resolution?: string;
  }) => Effect.Effect<
    SuiteCommitment,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** The user closes one item a background turn left in "Needs you"; only those can be closed. */
  readonly dismissNeedsYou: (
    input: SuiteDismissNeedsYouInput,
  ) => Effect.Effect<
    SuiteDismissNeedsYouResult,
    SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** Publishes the current snapshot, after the sweep changed rows behind the service's back. */
  readonly refresh: Effect.Effect<void, SuiteStoreError>;
  /**
   * Which of a Suite's members on a linked environment are settled there, as that machine last
   * reported; held in memory and reported again by the next sync after a restart.
   */
  readonly setRemoteSettledMembers: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId: EnvironmentId;
    readonly threadIds: ReadonlyArray<ThreadId>;
  }) => Effect.Effect<void>;
  /**
   * Creates the Suites project when this machine never made a Suite: a Suite that arrived from a
   * linked machine names it, so its chat needs the project row before it can take a turn here.
   */
  readonly ensureSuitesProject: Effect.Effect<void, SuiteInputError | SuiteStoreError>;
  /**
   * The Suite agent launched or messaged a member thread: open its commitment, or move the open
   * one back to work. Returns the commitment the thread now works on.
   */
  readonly noteThreadDispatch: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly message: string;
    readonly kind: "launch" | "steer";
    readonly reliesOn: ReadonlyArray<string>;
  }) => Effect.Effect<
    SuiteCommitment,
    SuiteInputError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** A member thread's report arrived: its open commitments wait for review or for the user. */
  readonly noteThreadReport: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: string;
    readonly blocked: boolean;
    readonly summary: string;
  }) => Effect.Effect<ReadonlyArray<SuiteCommitment>, SuiteReadOnlyError | SuiteStoreError>;
  readonly listArtifacts: (
    suiteId: SuiteId,
  ) => Effect.Effect<ReadonlyArray<SuiteArtifactSummary>, SuiteNotFoundError | SuiteStoreError>;
  readonly readArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
  }) => Effect.Effect<SuiteArtifact, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly writeArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
    readonly content: string;
    readonly expectedRevision?: number;
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    SuiteArtifact,
    | SuiteInputError
    | SuiteArtifactConflictError
    | SuiteNotFoundError
    | SuiteReadOnlyError
    | SuiteStoreError
  >;
  readonly deleteArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
  }) => Effect.Effect<
    { readonly removed: boolean },
    SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /**
   * Archives and removes the lossless operations of one run in a single transaction, with the
   * version check against the snapshot the plan was made from.
   */
  readonly applyConsolidation: (input: {
    readonly suiteId: SuiteId;
    readonly runId: string;
    readonly epoch: number;
    readonly ops: ReadonlyArray<VerifiedOp>;
    readonly appliedAt: string;
  }) => Effect.Effect<
    { readonly applied: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
    SuiteConsolidationError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** Puts back what a run removed or rewrote, where the current value is still the run's. */
  readonly undoConsolidation: (input: {
    readonly suiteId: SuiteId;
    readonly runId: string;
  }) => Effect.Effect<
    { readonly restored: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
    SuiteConsolidationError | SuiteNotFoundError | SuiteReadOnlyError | SuiteStoreError
  >;
  /** Applies a proposed operation as the user's decision, after the same version check. */
  readonly approveMemoryProposal: (input: {
    readonly suiteId: SuiteId;
    readonly proposalId: string;
  }) => Effect.Effect<
    MemoryProposal,
    | SuiteConsolidationError
    | SuiteInputError
    | SuiteNotFoundError
    | SuiteReadOnlyError
    | SuiteStoreError
  >;
  readonly dismissMemoryProposal: (input: {
    readonly suiteId: SuiteId;
    readonly proposalId: string;
  }) => Effect.Effect<
    MemoryProposal,
    | SuiteConsolidationError
    | SuiteInputError
    | SuiteNotFoundError
    | SuiteReadOnlyError
    | SuiteStoreError
  >;
  /** Fingerprints dismissed in the last 30 days, so the planner does not raise them again. */
  readonly dismissedFingerprints: (
    scopeId: ControlPlaneScopeId,
    at: string,
  ) => Effect.Effect<ReadonlySet<string>, SuiteStoreError>;
}

export class SuiteService extends Context.Service<SuiteService, SuiteServiceShape>()(
  "kcode/suite/SuiteService",
) {}

const SUITE_INPUT_REASON =
  "A Suite needs a title of 1-80 characters, a goal of at most 2000, and instructions of at most 3000.";
const SUITE_SLUG_REASON =
  "A Suite slug needs lowercase letters and numbers joined by single hyphens, 1-48 characters, and cannot be maestro, suites, new, or all.";
export const SUITE_MEMORY_INPUT_REASON =
  "A Suite memory needs a key of 1-64 characters and text of 1-600 characters.";
const SUITE_ARTIFACT_NAME_REASON = `An artifact needs a name of 1-${SUITE_ARTIFACT_NAME_MAX_LENGTH} characters.`;
const SUITE_ARTIFACT_CONTENT_REASON = `An artifact can hold at most ${SUITE_ARTIFACT_CONTENT_MAX_LENGTH} characters.`;
const SUITE_AUTONOMY_REASON = `A Suite's autonomy needs a whole daily limit from 1 to ${SUITE_BACKGROUND_DAILY_LIMIT_MAX}, a model selection or none, and quiet hours in 24-hour time.`;
/** Background turns the snapshot carries; older ones stay in the table. */
const SNAPSHOT_ACTIVITY = 20;

const decodeSuiteCreate = Schema.decodeUnknownEffect(SuiteCreateInput);
const decodeSuiteUpdate = Schema.decodeUnknownEffect(SuiteUpdateInput);
const decodeArtifactName = Schema.decodeUnknownEffect(SuiteArtifactName);
const decodeArtifactContent = Schema.decodeUnknownEffect(SuiteArtifactContent);
export const decodeMemoryWrite = Schema.decodeUnknownEffect(
  Schema.Struct({
    key: MaestroMemoryKey,
    text: MaestroMemoryText,
    kind: MaestroMemoryKind,
  }),
);

const decodeConsolidationOp = Schema.decodeUnknownOption(
  Schema.fromJsonString(ConsolidationOpSchema),
);
const decodeConsolidationOps = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ConsolidationOpSchema)),
);
const decodeConsolidationSources = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(MemoryConsolidationSource)),
);
const decodeConsolidationSnapshot = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(SuiteMemoryEntrySchema)),
);
/** Encodes a value this build already holds as the JSON text a run row records. */
const encodeJsonValue = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface SuiteRow {
  readonly suiteId: string;
  readonly title: string;
  readonly slug: string;
  readonly goal: string;
  readonly instructions: string;
  readonly color: string;
  readonly icon: string | null;
  readonly coordinatorThreadId: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly autonomyEnabled: number;
  readonly autonomyPaused: number;
  readonly autonomyDailyLimit: number;
  readonly quietHoursJson: string | null;
  readonly backgroundModelSelectionJson: string | null;
  readonly authorityPreset: string;
  readonly notifyApprovals: number;
  readonly notifyFailures: number;
}

interface ActivityRow {
  readonly turnId: string;
  readonly messageId: string;
  readonly reasonsJson: string;
  readonly catchUp: number;
  readonly dispatchedAt: string;
  readonly outcome: string | null;
  readonly summary: string | null;
  readonly checkedJson: string;
  readonly recordedAt: string | null;
}

interface NeedsYouRow {
  readonly itemId: string;
  readonly kind: string;
  readonly title: string;
  readonly detail: string | null;
  readonly threadEnvironmentId: string | null;
  readonly threadId: string | null;
  readonly commitmentId: string | null;
  readonly activityId: string | null;
  readonly since: string;
  readonly notifiedAt: string | null;
}

interface MemberRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly source: string;
  readonly addedAt: string;
  readonly settled: number | null;
}

interface ArtifactSummaryRow {
  readonly name: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
  readonly size: number;
}

interface ArtifactRow extends ArtifactSummaryRow {
  readonly content: string;
}

interface MemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
}

interface CountRow {
  readonly count: number;
}

interface MemoryFactsRow extends CountRow {
  readonly updatedSum: number;
  readonly historySum: number;
}

interface IdRow {
  readonly id: string;
}

interface ConsolidationRunRow {
  readonly runId: string;
  readonly scopeId: string;
  readonly state: string;
  readonly snapshotJson: string;
  readonly appliedJson: string | null;
}

interface ProposalRow {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly runId: string;
  readonly opJson: string;
  readonly sourcesJson: string;
  readonly state: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

interface ArchiveEntry {
  readonly key: string;
  readonly text: string;
  readonly kind: MaestroMemoryKind;
  readonly origin: SuiteMemoryOrigin;
  readonly updatedAt: string;
  readonly updatedByThreadId: ThreadId | null;
  readonly reason: string;
  readonly replacedBy: string | null;
}

const toSuiteThread = (row: MemberRow): SuiteThread => ({
  environmentId: EnvironmentId.make(row.environmentId),
  threadId: ThreadId.make(row.threadId),
  title: row.title,
  source: row.source === "adopted" ? "adopted" : "launched",
  addedAt: row.addedAt,
  ...(row.settled === 1 ? { settled: true } : {}),
});

const toArtifactSummary = (row: ArtifactSummaryRow): SuiteArtifactSummary => ({
  name: row.name,
  revision: row.revision,
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  size: row.size,
});

const toArtifact = (row: ArtifactRow): SuiteArtifact => ({
  ...toArtifactSummary(row),
  content: row.content,
});

export const toMemoryKind = (value: string): MaestroMemoryKind =>
  value === "preference" || value === "project" || value === "thread" ? value : "fact";

const isSuiteColor = Schema.is(SuiteColor);
const isSuiteReadOnlyError = Schema.is(SuiteReadOnlyError);
const isSuiteConsolidationError = Schema.is(SuiteConsolidationError);
const isMemoryProposalState = Schema.is(MemoryProposalState);

const toSuiteColor = (value: string): SuiteColor => (isSuiteColor(value) ? value : "blue");

export const toMemoryOrigin = (value: string): SuiteMemoryOrigin =>
  value === "owner" || value === "member" ? value : "coordinator";

const isSuiteAuthorityPreset = Schema.is(SuiteAuthorityPreset);
const isBackgroundOutcome = Schema.is(SuiteBackgroundOutcome);
const isNeedsYouKind = Schema.is(SuiteNeedsYouKind);
const decodeQuietHoursJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(SuiteQuietHours)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);
const decodeStringArrayJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const encodeJsonColumn = (value: object | null): string | null =>
  value === null ? null : JSON.stringify(value);

/** A stored JSON column: a bad value reads as absent rather than failing the whole snapshot. */
const jsonColumn = <A>(value: string | null, decode: (value: string | null) => Option.Option<A>) =>
  Option.getOrNull(decode(value));

const toAutonomy = (row: SuiteRow, turnsToday: number): SuiteAutonomy => ({
  enabled: row.autonomyEnabled === 1,
  paused: row.autonomyPaused === 1,
  dailyLimit: row.autonomyDailyLimit,
  quietHours: jsonColumn(row.quietHoursJson, decodeQuietHoursJson),
  backgroundModelSelection: jsonColumn(row.backgroundModelSelectionJson, decodeModelSelectionJson),
  turnsToday,
});

const toAttention = (row: SuiteRow): SuiteAttention => ({
  notifyApprovals: row.notifyApprovals === 1,
  notifyFailures: row.notifyFailures === 1,
});

const toActivity = (row: ActivityRow): SuiteActivity => ({
  id: row.turnId,
  messageId: row.messageId,
  reasons: Option.getOrElse(decodeStringArrayJson(row.reasonsJson), () => []),
  catchUp: row.catchUp === 1,
  dispatchedAt: row.dispatchedAt,
  outcome: row.outcome !== null && isBackgroundOutcome(row.outcome) ? row.outcome : null,
  summary: row.summary,
  checked: Option.getOrElse(decodeStringArrayJson(row.checkedJson), () => []),
  recordedAt: row.recordedAt,
});

const toNeedsYouItem = (row: NeedsYouRow): SuiteNeedsYouItem => ({
  id: row.itemId,
  kind: isNeedsYouKind(row.kind) ? row.kind : "needs_user",
  title: row.title,
  detail: row.detail,
  threadEnvironmentId:
    row.threadEnvironmentId === null ? null : EnvironmentId.make(row.threadEnvironmentId),
  threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
  commitmentId: row.commitmentId,
  activityId: row.activityId,
  ...(row.itemId.startsWith(MEMORY_PROPOSAL_ITEM_PREFIX) && row.activityId !== null
    ? { proposalRunId: row.activityId }
    : {}),
  since: row.since,
  notifiedAt: row.notifiedAt,
});

const toMemoryEntry = (row: MemoryRow): SuiteMemoryEntry => ({
  key: row.key,
  text: row.text,
  kind: toMemoryKind(row.kind),
  origin: toMemoryOrigin(row.origin),
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
});

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** Older versions of a memory entry kept for undo, on the Suite's own machine only. */
export const SUITE_MEMORY_HISTORY_VERSIONS = 5;
const PROPOSAL_SUFFIX = "-proposal";

/** Where a member's change to an owner entry waits for the user or the Suite agent. */
export const proposalKeyOf = (key: string) =>
  key.endsWith(PROPOSAL_SUFFIX)
    ? `${key.slice(0, 62)}-2`
    : `${key.slice(0, 64 - PROPOSAL_SUFFIX.length)}${PROPOSAL_SUFFIX}`;

/** Why a member's forget of an owner entry was refused, on either machine. */
export const ownerForgetRefusal = (key: string) =>
  `"${key}" is the user's decision, so a thread cannot forget it. Propose the change instead: write the reason under the key ${proposalKeyOf(key)}.`;

/** Closed commitments that still ride in the snapshot, newest first. */
const SNAPSHOT_CLOSED_COMMITMENTS = 20;
/** Closed commitments kept per Suite; older ones are removed when another closes. */
const KEPT_CLOSED_COMMITMENTS = 200;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const controlPlane = yield* ControlPlane.ControlPlane;

  const workspaceRoot = path.join(serverConfig.baseDir, SUITES_WORKSPACE_DIRNAME);
  const createPermit = yield* Semaphore.make(1);
  const memoryPermit = yield* Semaphore.make(1);
  const artifactPermit = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.unbounded<SuitesSnapshot>();
  const remoteSettledMembers = yield* Ref.make(new Map<string, ReadonlySet<string>>());
  const resolveModelSelection = makeResolveModelSelection({ serverSettings, providerRegistry });

  const storeError = (operation: SuiteStoreError["operation"]) => (cause: unknown) =>
    new SuiteStoreError({ operation, cause });

  /** The read-only refusal a transaction raises passes through the store mapper unchanged. */
  const storeErrorUnlessReadOnly =
    (operation: SuiteStoreError["operation"]) =>
    (cause: unknown): SuiteStoreError | SuiteReadOnlyError =>
      isSuiteReadOnlyError(cause) ? cause : new SuiteStoreError({ operation, cause });

  /** The same for a consolidation write, whose stale-run refusal is also a plain answer. */
  const storeErrorUnlessConsolidation =
    (operation: SuiteStoreError["operation"]) =>
    (cause: unknown): SuiteStoreError | SuiteReadOnlyError | SuiteConsolidationError =>
      isSuiteReadOnlyError(cause) || isSuiteConsolidationError(cause)
        ? cause
        : new SuiteStoreError({ operation, cause });

  /**
   * A machine that does not own the Suite holds a read-only standby copy, so a write here would be
   * overwritten by the owner.
   */
  const assertWritable = (suiteId: SuiteId): Effect.Effect<void, SuiteReadOnlyError> =>
    controlPlane.assertWritable(suiteScopeId(suiteId)).pipe(
      Effect.catchTags({
        ControlPlaneError: (error) =>
          Effect.fail(
            new SuiteReadOnlyError({
              suiteId,
              ownerEnvironmentId: error.ownerEnvironmentId ?? null,
              message: `This Suite is active on ${error.ownerEnvironmentId ?? "another machine"}. It is read-only here.`,
            }),
          ),
      }),
    );

  /** One shared gate holder per mutation, so a move's seal cannot land in the middle of one. */
  const withSuiteGate = <A, E, R>(suiteId: SuiteId, effect: Effect.Effect<A, E, R>) =>
    controlPlane.withGate(suiteScopeId(suiteId), "shared")(effect);

  const loadMembers = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const localEnvironmentId = yield* environment.getEnvironmentId;
    const rows = yield* sql<MemberRow>`
      SELECT st.environment_id AS "environmentId", st.thread_id AS "threadId", st.title,
             st.source, st.added_at AS "addedAt",
             json_extract(t.payload_json, '$.settledOverride') = 'settled' AS "settled"
      FROM suite_threads AS st
      LEFT JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = st.thread_id AND st.environment_id = ${localEnvironmentId}
      WHERE st.suite_id = ${suiteId}
      ORDER BY st.added_at, st.rowid
    `;
    const remoteSettled = Ref.getUnsafe(remoteSettledMembers);
    return rows.map(toSuiteThread).map((member) => {
      if (member.environmentId === localEnvironmentId) return member;
      const settled = remoteSettled
        .get(`${suiteId}:${member.environmentId}`)
        ?.has(String(member.threadId));
      return settled === true ? { ...member, settled: true } : member;
    });
  });

  const loadArtifactSummaries = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<ArtifactSummaryRow>`
      SELECT name, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", length(content) AS size
      FROM suite_artifacts
      WHERE suite_id = ${suiteId}
      ORDER BY name
    `;
    return rows.map(toArtifactSummary);
  });

  /**
   * The Suite's memory count and a stamp that moves on every write, undo and forget. Undo puts an
   * older version back with its older date, and its replaced version at an id below the oldest, so
   * neither a newest date nor a history sum alone always moves; summed dates and ids together do.
   */
  const readMemoryFacts = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<MemoryFactsRow>`
      SELECT
        (SELECT COUNT(*) FROM suite_memories WHERE suite_id = ${suiteId}) AS "count",
        COALESCE(
          (SELECT SUM(julianday(updated_at)) FROM suite_memories WHERE suite_id = ${suiteId}), 0
        ) AS "updatedSum",
        COALESCE(
          (SELECT SUM(history_id) FROM suite_memory_history WHERE suite_id = ${suiteId}), 0
        ) AS "historySum"
    `;
    const row = rows[0];
    const count = row?.count ?? 0;
    return {
      count,
      stamp: `${count}:${row?.updatedSum ?? 0}:${row?.historySum ?? 0}`,
    };
  });

  const countMemories = (suiteId: SuiteId) =>
    readMemoryFacts(suiteId).pipe(Effect.map((facts) => facts.count));

  const loadSnapshotCommitments = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<CommitmentRow>`
      SELECT * FROM (
        SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
        WHERE suite_id = ${suiteId} AND state NOT IN ('done', 'dropped')
      )
      UNION ALL
      SELECT * FROM (
        SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
        WHERE suite_id = ${suiteId} AND state IN ('done', 'dropped')
        ORDER BY closed_at DESC
        LIMIT ${SNAPSHOT_CLOSED_COMMITMENTS}
      )
    `;
    return rows.map(toCommitment);
  });

  const countTurnsToday = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<CountRow>`
      SELECT COUNT(*) AS "count" FROM suite_background_turns
      WHERE suite_id = ${suiteId}
        AND dispatched_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')
    `;
    return rows[0]?.count ?? 0;
  });

  const loadSnapshotActivity = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<ActivityRow>`
      SELECT turn_id AS "turnId", message_id AS "messageId", reasons_json AS "reasonsJson",
             catch_up AS "catchUp", dispatched_at AS "dispatchedAt", outcome, summary,
             checked_json AS "checkedJson", recorded_at AS "recordedAt"
      FROM suite_background_turns
      WHERE suite_id = ${suiteId}
      ORDER BY dispatched_at DESC, rowid DESC
      LIMIT ${SNAPSHOT_ACTIVITY}
    `;
    return rows.map(toActivity);
  });

  const loadNeedsYou = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<NeedsYouRow>`
      SELECT item_id AS "itemId", kind, title, detail,
             thread_environment_id AS "threadEnvironmentId", thread_id AS "threadId",
             commitment_id AS "commitmentId", activity_id AS "activityId", since,
             notified_at AS "notifiedAt"
      FROM suite_needs_you
      WHERE suite_id = ${suiteId}
      ORDER BY since, rowid
    `;
    return rows.map(toNeedsYouItem);
  });

  const toSuite = Effect.fnUntraced(function* (row: SuiteRow) {
    const suiteId = SuiteId.make(row.suiteId);
    const memory = yield* readMemoryFacts(suiteId);
    return {
      id: suiteId,
      title: row.title,
      slug: row.slug,
      goal: row.goal,
      instructions: row.instructions,
      color: toSuiteColor(row.color),
      icon: row.icon,
      coordinatorThreadId: ThreadId.make(row.coordinatorThreadId),
      createdAt: row.createdAt,
      archivedAt: row.archivedAt,
      members: yield* loadMembers(suiteId),
      artifacts: yield* loadArtifactSummaries(suiteId),
      memoryCount: memory.count,
      memoryStamp: memory.stamp,
      commitments: yield* loadSnapshotCommitments(suiteId),
      autonomy: toAutonomy(row, yield* countTurnsToday(suiteId)),
      authority: isSuiteAuthorityPreset(row.authorityPreset) ? row.authorityPreset : "conservative",
      attention: toAttention(row),
      activity: yield* loadSnapshotActivity(suiteId),
      needsYou: yield* loadNeedsYou(suiteId),
      wiki: yield* readWikiSummary(suiteId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      kanban: yield* readKanbanSummary(suiteId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    } satisfies Suite;
  });

  const loadAllSuites = Effect.gen(function* () {
    const rows = yield* sql<SuiteRow>`
      SELECT suite_id AS "suiteId", title, slug, goal, instructions, color, icon,
             coordinator_thread_id AS "coordinatorThreadId",
             created_at AS "createdAt", archived_at AS "archivedAt",
             autonomy_enabled AS "autonomyEnabled", autonomy_paused AS "autonomyPaused",
             autonomy_daily_limit AS "autonomyDailyLimit",
             quiet_hours_json AS "quietHoursJson",
             background_model_selection_json AS "backgroundModelSelectionJson",
             authority_preset AS "authorityPreset", notify_approvals AS "notifyApprovals",
             notify_failures AS "notifyFailures"
      FROM suites
      ORDER BY created_at DESC, rowid DESC
    `;
    return yield* Effect.forEach(rows, toSuite);
  });

  const readSuite = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<SuiteRow>`
      SELECT suite_id AS "suiteId", title, slug, goal, instructions, color, icon,
             coordinator_thread_id AS "coordinatorThreadId",
             created_at AS "createdAt", archived_at AS "archivedAt",
             autonomy_enabled AS "autonomyEnabled", autonomy_paused AS "autonomyPaused",
             autonomy_daily_limit AS "autonomyDailyLimit",
             quiet_hours_json AS "quietHoursJson",
             background_model_selection_json AS "backgroundModelSelectionJson",
             authority_preset AS "authorityPreset", notify_approvals AS "notifyApprovals",
             notify_failures AS "notifyFailures"
      FROM suites
      WHERE suite_id = ${suiteId}
    `;
    const row = rows[0];
    return row === undefined ? Option.none<Suite>() : Option.some<Suite>(yield* toSuite(row));
  });

  const publish = Effect.gen(function* () {
    const suites = yield* loadAllSuites;
    yield* PubSub.publish(changesPubSub, { suites } satisfies SuitesSnapshot);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Publishing the Suites snapshot failed", { cause }),
    ),
    Effect.withSpan("SuiteService.publish"),
  );

  const list: SuiteServiceShape["list"] = loadAllSuites.pipe(
    Effect.mapError(storeError("list")),
    Effect.withSpan("SuiteService.list"),
  );

  const changes: SuiteServiceShape["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the snapshot is read, so no change can fall between the two.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      const suites = yield* loadAllSuites;
      return Stream.concat(Stream.succeed({ suites }), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.mapError(storeError("list")));

  const get: SuiteServiceShape["get"] = Effect.fn("SuiteService.get")(function* (suiteId) {
    const suite = yield* readSuite(suiteId).pipe(Effect.mapError(storeError("read")));
    if (Option.isNone(suite)) {
      return yield* new SuiteNotFoundError({ suiteId });
    }
    return suite.value;
  });

  const resolveSuite: SuiteServiceShape["resolveSuite"] = Effect.fn("SuiteService.resolveSuite")(
    function* (ref) {
      const needle = ref.trim().toLowerCase();
      const bySlug = yield* sql<IdRow>`
        SELECT suite_id AS "id" FROM suites WHERE slug = ${needle} LIMIT 1
      `.pipe(Effect.mapError(storeError("read")));
      const slugRow = bySlug[0];
      if (slugRow !== undefined) return yield* get(SuiteId.make(slugRow.id));

      const byAlias = yield* sql<IdRow>`
        SELECT suite_id AS "id" FROM suite_slug_aliases WHERE alias = ${needle} LIMIT 1
      `.pipe(Effect.mapError(storeError("read")));
      const aliasRow = byAlias[0];
      if (aliasRow !== undefined) return yield* get(SuiteId.make(aliasRow.id));

      // An id is the last thing tried, so a slug that looks like one still wins above.
      if (looksLikeSuiteId(needle)) return yield* get(SuiteId.make(needle));
      return yield* new SuiteNotFoundError({
        suiteId: SuiteId.make(needle === "" ? "empty" : needle),
      });
    },
  );

  const readProject = projects
    .getById(SUITES_PROJECT_ID, { includeDeleted: true })
    .pipe(Effect.mapError(storeError("create")));

  const ensureProject = Effect.fn("SuiteService.ensureProject")(function* (
    defaultModelSelection: ModelSelection | null,
  ) {
    const existing = yield* readProject;
    if (Option.isSome(existing)) {
      if (existing.value.deletedAt !== null) {
        return yield* new SuiteInputError({
          reason: "The Suites project was deleted. Recreate it to use Suites again.",
        });
      }
      return;
    }

    yield* workspacePaths
      .normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true })
      .pipe(Effect.mapError(storeError("create")));

    yield* projects
      .create({
        commandId: CommandId.make(yield* randomUuidV4),
        projectId: SUITES_PROJECT_ID,
        title: SUITES_PROJECT_TITLE,
        workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection,
      })
      .pipe(
        // A concurrent create may have committed the project between the read above and this call.
        Effect.catchTags({ ProjectInvalidError: () => Effect.void }),
        Effect.mapError(storeError("create")),
      );

    const created = yield* readProject;
    if (Option.isNone(created) || created.value.deletedAt !== null) {
      return yield* new SuiteStoreError({
        operation: "create",
        cause: new Error("The Suites project could not be created."),
      });
    }
  });

  const create: SuiteServiceShape["create"] = Effect.fn("SuiteService.create")(function* (input) {
    const decoded = yield* decodeSuiteCreate(input).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: SUITE_INPUT_REASON })),
    );
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(storeError("read")));
    const modelSelection = yield* resolveModelSelection(
      decoded.modelSelection ?? settings.suiteModelSelection,
      "No provider is ready to run a Suite.",
    ).pipe(Effect.mapError((cause) => new SuiteInputError({ reason: cause.message })));

    return yield* createPermit.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureProject(modelSelection);
        const suiteId = SuiteId.make(yield* randomUuidV4);
        const threadId = ThreadId.make(yield* randomUuidV4);
        yield* threads
          .dispatch({
            type: "thread.create",
            createdBy: "system",
            creationSource: "server",
            commandId: CommandId.make(yield* randomUuidV4),
            threadId,
            projectId: SUITES_PROJECT_ID,
            title: decoded.title,
            titleRenamed: true,
            modelSelection,
            runtimeMode: MAESTRO_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          })
          .pipe(Effect.mapError(storeError("create")));

        const createdAt = yield* nowIso;
        const existingSlugs = yield* sql<IdRow>`
          SELECT slug AS "id" FROM suites
          UNION
          SELECT alias AS "id" FROM suite_slug_aliases
        `.pipe(Effect.mapError(storeError("create")));
        const takenSlugs = new Set(existingSlugs.map((row) => row.id));
        const slug = uniqueSuiteSlug(slugifySuiteTitle(decoded.title), (candidate) =>
          takenSlugs.has(candidate),
        );
        const existingPrefixes = yield* sql<IdRow>`
          SELECT kanban_prefix AS "id" FROM suites
        `.pipe(Effect.mapError(storeError("create")));
        const takenPrefixes = new Set(existingPrefixes.map((row) => row.id));
        const kanbanPrefix = uniqueKanbanPrefix(deriveKanbanPrefix(decoded.title), (candidate) =>
          takenPrefixes.has(candidate),
        );
        yield* sql`
          INSERT INTO suites
            (suite_id, title, slug, kanban_prefix, goal, color, icon, coordinator_thread_id, created_at,
             archived_at, wiki_enabled)
          VALUES
            (${suiteId}, ${decoded.title}, ${slug}, ${kanbanPrefix}, ${decoded.goal ?? ""},
             ${decoded.color ?? "blue"}, ${decoded.icon ?? null}, ${threadId}, ${createdAt}, NULL,
             ${settings.wiki.enableForNewSuites ? 1 : 0})
        `.pipe(Effect.mapError(storeError("create")));
        yield* controlPlane.ensureLease(suiteScopeId(suiteId));

        yield* publish;
        yield* Effect.logInfo("Suite created", { suiteId, threadId });
        return yield* get(suiteId);
      }),
    );
  });

  /** A whole number of background turns a day, or the reason the patch is refused. */
  const isDailyLimit = (value: number) =>
    Number.isInteger(value) && value >= 1 && value <= SUITE_BACKGROUND_DAILY_LIMIT_MAX;

  const updateBody = Effect.fn("SuiteService.update")(function* (input: SuiteUpdateInput) {
    const requestedLimit = input.autonomy?.dailyLimit;
    if (requestedLimit !== undefined && !isDailyLimit(requestedLimit)) {
      return yield* new SuiteInputError({ reason: SUITE_AUTONOMY_REASON });
    }
    const invalidReason =
      input.autonomy !== undefined || input.attention !== undefined
        ? SUITE_AUTONOMY_REASON
        : SUITE_INPUT_REASON;
    const decoded = yield* decodeSuiteUpdate(input).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: invalidReason })),
    );
    yield* assertWritable(decoded.suiteId);
    const current = yield* get(decoded.suiteId);
    const requestedSlug = decoded.slug;
    const slugChanged = requestedSlug !== undefined && requestedSlug !== current.slug;
    if (requestedSlug !== undefined && requestedSlug !== current.slug) {
      if (!isValidSuiteSlug(requestedSlug)) {
        return yield* new SuiteInputError({ reason: SUITE_SLUG_REASON });
      }
      const conflicts = yield* sql<IdRow>`
        SELECT suite_id AS "id" FROM suites
        WHERE slug = ${requestedSlug} AND suite_id != ${current.id}
        UNION ALL
        SELECT suite_id AS "id" FROM suite_slug_aliases
        WHERE alias = ${requestedSlug} AND suite_id != ${current.id}
        LIMIT 1
      `.pipe(Effect.mapError(storeError("update")));
      if (conflicts.length > 0) {
        return yield* new SuiteInputError({
          reason: `The slug '${requestedSlug}' is already used by another Suite.`,
        });
      }
    }
    const title = decoded.title ?? current.title;
    const goal = decoded.goal ?? current.goal;
    const instructions = decoded.instructions ?? current.instructions;
    const color = decoded.color ?? current.color;
    const icon = decoded.icon === undefined ? current.icon : decoded.icon;
    const archivedAt =
      decoded.archived === undefined
        ? current.archivedAt
        : decoded.archived
          ? (current.archivedAt ?? (yield* nowIso))
          : null;
    const autonomy = {
      enabled: decoded.autonomy?.enabled ?? current.autonomy.enabled,
      paused: decoded.autonomy?.paused ?? current.autonomy.paused,
      dailyLimit: decoded.autonomy?.dailyLimit ?? current.autonomy.dailyLimit,
      quietHours:
        decoded.autonomy?.quietHours === undefined
          ? current.autonomy.quietHours
          : decoded.autonomy.quietHours,
      backgroundModelSelection:
        decoded.autonomy?.backgroundModelSelection === undefined
          ? current.autonomy.backgroundModelSelection
          : decoded.autonomy.backgroundModelSelection,
    };
    const attention = {
      notifyApprovals: decoded.attention?.notifyApprovals ?? current.attention.notifyApprovals,
      notifyFailures: decoded.attention?.notifyFailures ?? current.attention.notifyFailures,
    };
    const changes: Array<Effect.Effect<void, SuiteStoreError>> = [];
    if (
      title !== current.title ||
      goal !== current.goal ||
      instructions !== current.instructions ||
      color !== current.color ||
      icon !== current.icon ||
      archivedAt !== current.archivedAt
    ) {
      changes.push(
        sql`
          UPDATE suites
          SET title = ${title}, goal = ${goal}, instructions = ${instructions}, color = ${color},
              icon = ${icon}, archived_at = ${archivedAt}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    // Each column is written only when it changed, so a concurrent change to another one stays.
    if (autonomy.enabled !== current.autonomy.enabled) {
      changes.push(
        sql`
          UPDATE suites SET autonomy_enabled = ${autonomy.enabled ? 1 : 0}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (autonomy.paused !== current.autonomy.paused) {
      changes.push(
        sql`
          UPDATE suites SET autonomy_paused = ${autonomy.paused ? 1 : 0}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (autonomy.dailyLimit !== current.autonomy.dailyLimit) {
      changes.push(
        sql`
          UPDATE suites SET autonomy_daily_limit = ${autonomy.dailyLimit}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (encodeJsonColumn(autonomy.quietHours) !== encodeJsonColumn(current.autonomy.quietHours)) {
      changes.push(
        sql`
          UPDATE suites SET quiet_hours_json = ${encodeJsonColumn(autonomy.quietHours)}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (
      encodeJsonColumn(autonomy.backgroundModelSelection) !==
      encodeJsonColumn(current.autonomy.backgroundModelSelection)
    ) {
      changes.push(
        sql`
          UPDATE suites SET background_model_selection_json = ${encodeJsonColumn(autonomy.backgroundModelSelection)}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (attention.notifyApprovals !== current.attention.notifyApprovals) {
      changes.push(
        sql`
          UPDATE suites SET notify_approvals = ${attention.notifyApprovals ? 1 : 0}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (attention.notifyFailures !== current.attention.notifyFailures) {
      changes.push(
        sql`
          UPDATE suites SET notify_failures = ${attention.notifyFailures ? 1 : 0}
          WHERE suite_id = ${current.id}
        `.pipe(Effect.asVoid, Effect.mapError(storeError("update"))),
      );
    }
    if (changes.length === 0 && !slugChanged) return current;

    yield* Effect.forEach(changes, (change) => change, { discard: true });

    if (slugChanged && requestedSlug !== undefined) {
      // One transaction: an alias that lands without the new slug would point at nothing.
      yield* Effect.gen(function* () {
        yield* sql`
          DELETE FROM suite_slug_aliases
          WHERE alias = ${requestedSlug} AND suite_id = ${current.id}
        `;
        if (current.slug !== "") {
          yield* sql`
            INSERT OR REPLACE INTO suite_slug_aliases (alias, suite_id, created_at)
            VALUES (${current.slug}, ${current.id}, ${yield* nowIso})
          `;
        }
        yield* sql`
          UPDATE suites SET slug = ${requestedSlug} WHERE suite_id = ${current.id}
        `;
      }).pipe(sql.withTransaction, Effect.mapError(storeError("update")));
    }

    if (title !== current.title) {
      // A Suite whose agent chat was deleted still renames: the row is what a client reads.
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: current.coordinatorThreadId,
          title,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("renaming a Suite's agent chat failed", {
              suiteId: current.id,
              threadId: current.coordinatorThreadId,
              cause,
            }),
          ),
        );
    }

    yield* publish;
    return yield* get(decoded.suiteId);
  });

  const update: SuiteServiceShape["update"] = (input) =>
    withSuiteGate(input.suiteId, updateBody(input));

  const suiteIdOfCoordinator = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<IdRow>`
      SELECT suite_id AS "id" FROM suites WHERE coordinator_thread_id = ${threadId}
    `;
    return Option.map(Option.fromUndefinedOr(rows[0]), (row) => SuiteId.make(row.id));
  });

  const suiteOfCoordinator: SuiteServiceShape["suiteOfCoordinator"] = Effect.fn(
    "SuiteService.suiteOfCoordinator",
  )(
    function* (threadId) {
      const suiteId = yield* suiteIdOfCoordinator(threadId);
      if (Option.isNone(suiteId)) return Option.none<Suite>();
      return yield* readSuite(suiteId.value);
    },
    Effect.mapError(storeError("read")),
  );

  const suiteIdOfMember = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const rows = yield* sql<IdRow>`
      SELECT suite_id AS "id"
      FROM suite_threads
      WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
    `;
    return Option.map(Option.fromUndefinedOr(rows[0]), (row) => SuiteId.make(row.id));
  });

  const suiteOfThread: SuiteServiceShape["suiteOfThread"] = Effect.fn("SuiteService.suiteOfThread")(
    function* (input) {
      const coordinator = yield* suiteOfCoordinator(input.threadId);
      if (Option.isSome(coordinator)) {
        return Option.some({ suite: coordinator.value, agent: true });
      }
      const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
      const suiteId = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
        Effect.mapError(storeError("read")),
      );
      if (Option.isNone(suiteId)) return Option.none<{ suite: Suite; agent: boolean }>();
      const suite = yield* readSuite(suiteId.value).pipe(Effect.mapError(storeError("read")));
      return Option.map(suite, (value) => ({ suite: value, agent: false }));
    },
  );

  /** The refusal a thread already in another Suite gets, from the check or from a lost race. */
  const alreadyInSuite = Effect.fnUntraced(function* (memberSuiteId: SuiteId) {
    const other = yield* readSuite(memberSuiteId).pipe(Effect.mapError(storeError("read")));
    const otherTitle = Option.match(other, {
      onNone: () => memberSuiteId,
      onSome: (value) => value.title,
    });
    return yield* new SuiteInputError({
      reason: `That thread is already in the Suite '${otherTitle}'.`,
    });
  });

  const addThreadBody = Effect.fn("SuiteService.addThread")(function* (
    input: Parameters<SuiteServiceShape["addThread"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    const suite = yield* get(input.suiteId);
    const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
    const coordinatorSuiteId = yield* suiteIdOfCoordinator(input.threadId).pipe(
      Effect.mapError(storeError("read")),
    );
    if (Option.isSome(coordinatorSuiteId)) {
      return yield* new SuiteInputError({
        reason: "That thread is a Suite agent, so it cannot join a Suite.",
      });
    }
    const memberSuiteId = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
      Effect.mapError(storeError("read")),
    );
    if (Option.isSome(memberSuiteId)) {
      if (memberSuiteId.value === input.suiteId) {
        return suite;
      }
      return yield* alreadyInSuite(memberSuiteId.value);
    }

    // Two adds of one thread race here, and the primary key decides: the loser reads where the
    // thread went and says the same sentence as the check above.
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (
        ${input.suiteId}, ${environmentId}, ${input.threadId}, ${input.title.trim()},
        ${input.source}, ${yield* nowIso}
      )
      ON CONFLICT (environment_id, thread_id) DO NOTHING
    `.pipe(Effect.mapError(storeError("add-thread")));

    const stored = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
      Effect.mapError(storeError("read")),
    );
    if (Option.isSome(stored) && stored.value !== input.suiteId) {
      return yield* alreadyInSuite(stored.value);
    }

    yield* publish;
    return yield* get(input.suiteId);
  });

  const addThread: SuiteServiceShape["addThread"] = (input) =>
    withSuiteGate(input.suiteId, addThreadBody(input));

  const removeThreadBody = Effect.fn("SuiteService.removeThread")(function* (
    input: Parameters<SuiteServiceShape["removeThread"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    const suite = yield* get(input.suiteId);
    const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
    const removed = yield* sql<{ readonly threadId: string }>`
      DELETE FROM suite_threads
      WHERE suite_id = ${input.suiteId}
        AND environment_id = ${environmentId}
        AND thread_id = ${input.threadId}
      RETURNING thread_id AS "threadId"
    `.pipe(Effect.mapError(storeError("remove-thread")));
    if (removed.length > 0) {
      yield* publish;
      return { removed: true, suite: yield* get(input.suiteId) };
    }
    return { removed: false, suite };
  });

  const removeThread: SuiteServiceShape["removeThread"] = (input) =>
    withSuiteGate(input.suiteId, removeThreadBody(input));

  const readAllMemories = (suiteId: SuiteId) =>
    sql<MemoryRow>`
      SELECT key, text, kind, origin, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM suite_memories
      WHERE suite_id = ${suiteId}
      ORDER BY updated_at DESC, rowid DESC
    `.pipe(Effect.map((rows) => rows.map(toMemoryEntry)));

  /** Who stands behind a write: the user from the UI, the Suite agent, or any other thread. */
  const originOfWrite = (
    suite: Suite,
    input: { readonly threadId?: ThreadId; readonly origin?: SuiteMemoryOrigin },
    kind: MaestroMemoryKind,
  ): SuiteMemoryOrigin => {
    if (input.origin !== undefined) return input.origin;
    if (input.threadId === undefined) return "owner";
    if (input.threadId === suite.coordinatorThreadId)
      return kind === "preference" ? "owner" : "coordinator";
    return "member";
  };

  const keepHistory = Effect.fnUntraced(function* (suiteId: SuiteId, entry: SuiteMemoryEntry) {
    yield* sql`
      INSERT INTO suite_memory_history
        (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at)
      VALUES (
        ${suiteId}, ${entry.key}, ${entry.text}, ${entry.kind}, ${entry.origin ?? "coordinator"},
        ${entry.updatedAt}, ${entry.updatedByThreadId ?? null}, ${yield* nowIso}
      )
    `;
    yield* sql`
      DELETE FROM suite_memory_history
      WHERE suite_id = ${suiteId} AND key = ${entry.key} AND history_id NOT IN (
        SELECT history_id FROM suite_memory_history
        WHERE suite_id = ${suiteId} AND key = ${entry.key}
        ORDER BY history_id DESC
        LIMIT ${SUITE_MEMORY_HISTORY_VERSIONS}
      )
    `;
  });

  const forgottenAt = Effect.fnUntraced(function* (suiteId: SuiteId, key: string) {
    const rows = yield* sql<{ readonly forgottenAt: string }>`
      SELECT forgotten_at AS "forgottenAt" FROM suite_memory_tombstones
      WHERE suite_id = ${suiteId} AND key = ${key}
    `;
    return rows[0]?.forgottenAt;
  });

  /** Open commitments briefed with a decision that just changed say so, until they are updated. */
  const flagCommitmentsRelyingOn = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    key: string,
    change: "corrected" | "forgotten",
  ) {
    const at = yield* nowIso;
    const flagged = yield* sql<IdRow>`
      UPDATE suite_commitments
      SET flag = ${`The decision "${key}" was ${change} on ${at.slice(0, 10)} after this was briefed. Check the work still matches it.`},
          updated_at = ${at}
      WHERE suite_id = ${suiteId}
        AND state NOT IN ('done', 'dropped')
        AND EXISTS (SELECT 1 FROM json_each(relies_on) WHERE json_each.value = ${key})
      RETURNING commitment_id AS "id"
    `;
    return flagged.length;
  });

  const upsertMemory = Effect.fnUntraced(function* (suiteId: SuiteId, entry: SuiteMemoryEntry) {
    yield* sql`
      INSERT INTO suite_memories
        (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id)
      VALUES (
        ${suiteId}, ${entry.key}, ${entry.text}, ${entry.kind}, ${entry.origin ?? "coordinator"},
        ${entry.updatedAt}, ${entry.updatedByThreadId ?? null}
      )
      ON CONFLICT (suite_id, key) DO UPDATE
        SET text = excluded.text, kind = excluded.kind, origin = excluded.origin,
            updated_at = excluded.updated_at, updated_by_thread_id = excluded.updated_by_thread_id
    `;
  });

  const readMemories: SuiteServiceShape["readMemories"] = Effect.fn("SuiteService.readMemories")(
    function* (input) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const entries = yield* readAllMemories(input.suiteId).pipe(
        Effect.mapError(storeError("read-memory")),
      );
      const query = input.query?.trim().toLowerCase();
      if (query === undefined || query.length === 0) return entries;
      return entries.filter(
        (entry) =>
          entry.key.toLowerCase().includes(query) || entry.text.toLowerCase().includes(query),
      );
    },
  );

  const listMemories: SuiteServiceShape["listMemories"] = Effect.fn("SuiteService.listMemories")(
    function* (input) {
      const matching = yield* readMemories({
        suiteId: input.suiteId,
        ...(input.query === undefined ? {} : { query: input.query }),
      });
      const offset = Math.max(0, input.offset ?? 0);
      const page =
        input.limit === undefined
          ? matching.slice(offset)
          : matching.slice(offset, offset + input.limit);
      const keys = page.map((entry) => entry.key);
      const counts =
        keys.length === 0
          ? []
          : yield* sql<{ readonly key: string; readonly count: number }>`
              SELECT key, COUNT(*) AS "count" FROM suite_memory_history
              WHERE suite_id = ${input.suiteId} AND key IN ${sql.in(keys)}
              GROUP BY key
            `.pipe(Effect.mapError(storeError("read-memory")));
      const versions = new Map(counts.map((row) => [row.key, row.count]));
      return {
        entries: page.map((entry) => ({ ...entry, versions: versions.get(entry.key) ?? 0 })),
        total: matching.length,
        hasMore: offset + page.length < matching.length,
      };
    },
  );

  const writeMemoryBody = Effect.fn("SuiteService.writeMemory")(function* (
    input: Parameters<SuiteServiceShape["writeMemory"]>[0],
  ) {
    const suite = yield* get(input.suiteId);
    const decoded = yield* decodeMemoryWrite({
      key: input.key.trim().toLowerCase(),
      text: input.text.trim(),
      kind: input.kind ?? "fact",
    }).pipe(Effect.mapError(() => new SuiteInputError({ reason: SUITE_MEMORY_INPUT_REASON })));
    const origin = originOfWrite(suite, input, decoded.kind);

    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readAllMemories(input.suiteId).pipe(
          Effect.mapError(storeError("write-memory")),
        );
        // A write from a linked machine made before a forget must not bring the fact back.
        if (input.updatedAt !== undefined) {
          const forgotten = yield* forgottenAt(input.suiteId, decoded.key).pipe(
            Effect.mapError(storeError("write-memory")),
          );
          if (forgotten !== undefined && input.updatedAt <= forgotten) {
            return yield* new SuiteInputError({
              reason: `"${decoded.key}" was forgotten after this change was made.`,
            });
          }
        }
        const existing = current.find((entry) => entry.key === decoded.key);
        // A member's change to the user's decision waits as a proposal for the agent or the user.
        const proposal = existing?.origin === "owner" && origin === "member";
        const key = proposal ? proposalKeyOf(decoded.key) : decoded.key;
        const replaced = proposal ? current.find((entry) => entry.key === key) : existing;
        // Nothing is evicted: a new key waits until someone forgets one.
        if (replaced === undefined && current.length >= SUITE_MEMORY_MAX_ENTRIES) {
          return yield* new SuiteInputError({
            reason: memoryFullReason("Suite", SUITE_MEMORY_MAX_ENTRIES, current),
          });
        }
        const entry = {
          key,
          text: decoded.text,
          kind: proposal ? "fact" : decoded.kind,
          origin,
          updatedAt: input.updatedAt ?? (yield* nowIso),
          updatedByThreadId: input.threadId ?? null,
        } satisfies SuiteMemoryEntry;
        yield* Effect.gen(function* () {
          yield* assertWritable(input.suiteId);
          if (replaced !== undefined) yield* keepHistory(input.suiteId, replaced);
          yield* upsertMemory(input.suiteId, entry);
          yield* sql`
            DELETE FROM suite_memory_tombstones
            WHERE suite_id = ${input.suiteId} AND key = ${key}
          `;
          if (!proposal && existing !== undefined && existing.text !== entry.text) {
            yield* flagCommitmentsRelyingOn(input.suiteId, key, "corrected");
          }
        }).pipe(sql.withTransaction, Effect.mapError(storeErrorUnlessReadOnly("write-memory")));
        const total = yield* countMemories(input.suiteId).pipe(
          Effect.mapError(storeError("write-memory")),
        );
        yield* publish;
        return proposal ? { entry, total, proposalFor: decoded.key } : { entry, total };
      }),
    );
  });

  const writeMemory: SuiteServiceShape["writeMemory"] = (input) =>
    withSuiteGate(input.suiteId, writeMemoryBody(input));

  const forgetMemoryBody = Effect.fn("SuiteService.forgetMemory")(function* (
    input: Parameters<SuiteServiceShape["forgetMemory"]>[0],
  ) {
    const suite = yield* get(input.suiteId);
    const key = input.key.trim().toLowerCase();
    const origin = originOfWrite(suite, input, "fact");
    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readAllMemories(input.suiteId).pipe(
          Effect.mapError(storeError("forget-memory")),
        );
        const existing = current.find((entry) => entry.key === key);
        if (existing?.origin === "owner" && origin === "member") {
          return yield* new SuiteInputError({
            reason: ownerForgetRefusal(key),
          });
        }
        const at = yield* nowIso;
        const removed = yield* Effect.gen(function* () {
          yield* assertWritable(input.suiteId);
          const rows = yield* sql<{ readonly key: string }>`
            DELETE FROM suite_memories
            WHERE suite_id = ${input.suiteId} AND key = ${key}
            RETURNING key
          `;
          yield* sql`
            DELETE FROM suite_memory_history WHERE suite_id = ${input.suiteId} AND key = ${key}
          `;
          // A hand forget is an erase, so the archive the user can read goes with it.
          if (origin === "owner") {
            yield* sql`
              DELETE FROM memory_archive WHERE suite_id = ${input.suiteId} AND key = ${key}
            `;
          }
          yield* sql`
            INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
            VALUES (${input.suiteId}, ${key}, ${at})
            ON CONFLICT (suite_id, key) DO UPDATE SET forgotten_at = excluded.forgotten_at
          `;
          if (rows.length > 0) yield* flagCommitmentsRelyingOn(input.suiteId, key, "forgotten");
          return rows.length > 0;
        }).pipe(sql.withTransaction, Effect.mapError(storeErrorUnlessReadOnly("forget-memory")));
        const total = yield* countMemories(input.suiteId).pipe(
          Effect.mapError(storeError("forget-memory")),
        );
        if (removed) yield* publish;
        return { removed, total };
      }),
    );
  });

  const forgetMemory: SuiteServiceShape["forgetMemory"] = (input) =>
    withSuiteGate(input.suiteId, forgetMemoryBody(input));

  const undoMemoryBody = Effect.fn("SuiteService.undoMemory")(function* (
    input: Parameters<SuiteServiceShape["undoMemory"]>[0],
  ) {
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const key = input.key.trim().toLowerCase();
    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const restored = yield* Effect.gen(function* () {
          yield* assertWritable(input.suiteId);
          const rows = yield* sql<MemoryRow & { readonly historyId: number }>`
            SELECT history_id AS "historyId", key, text, kind, origin, updated_at AS "updatedAt",
                   updated_by_thread_id AS "updatedByThreadId"
            FROM suite_memory_history
            WHERE suite_id = ${input.suiteId} AND key = ${key}
            ORDER BY history_id DESC
            LIMIT 1
          `;
          const previous = rows[0];
          if (previous === undefined) return null;
          const entry = toMemoryEntry(previous);
          const current = (yield* readAllMemories(input.suiteId)).find(
            (candidate) => candidate.key === key,
          );
          yield* sql`DELETE FROM suite_memory_history WHERE history_id = ${previous.historyId}`;
          // The replaced text goes to the oldest end, so undo walks back and nothing is lost.
          if (current !== undefined) {
            yield* sql`
              INSERT INTO suite_memory_history
                (history_id, suite_id, key, text, kind, origin, updated_at, updated_by_thread_id,
                 replaced_at)
              SELECT COALESCE(MIN(history_id), 1) - 1, ${input.suiteId}, ${key}, ${current.text},
                     ${current.kind}, ${current.origin ?? "coordinator"}, ${current.updatedAt},
                     ${current.updatedByThreadId ?? null}, ${yield* nowIso}
              FROM suite_memory_history
            `;
          }
          yield* upsertMemory(input.suiteId, entry);
          yield* flagCommitmentsRelyingOn(input.suiteId, key, "corrected");
          return entry;
        }).pipe(sql.withTransaction, Effect.mapError(storeErrorUnlessReadOnly("write-memory")));
        if (restored !== null) yield* publish;
        return { entry: restored };
      }),
    );
  });

  const undoMemory: SuiteServiceShape["undoMemory"] = (input) =>
    withSuiteGate(input.suiteId, undoMemoryBody(input));

  const commitmentPermit = yield* Semaphore.make(1);

  const readCommitment = Effect.fnUntraced(function* (suiteId: SuiteId, commitmentId: string) {
    const rows = yield* sql<CommitmentRow>`
      SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
      WHERE suite_id = ${suiteId} AND commitment_id = ${commitmentId}
    `.pipe(Effect.mapError(storeError("commitment")));
    const row = rows[0];
    if (row === undefined) {
      return yield* new SuiteInputError({
        reason: `No commitment "${commitmentId}" in this Suite. Call suite_commitment_list for the ids.`,
      });
    }
    return toCommitment(row);
  });

  const commitmentText = (value: string, label: string, maxLength: number) => {
    const trimmed = value.trim();
    return trimmed.length === 0 || trimmed.length > maxLength
      ? Effect.fail(
          new SuiteInputError({
            reason: `A commitment needs ${label} of 1-${maxLength} characters.`,
          }),
        )
      : Effect.succeed(trimmed);
  };

  const listCommitments: SuiteServiceShape["listCommitments"] = Effect.fn(
    "SuiteService.listCommitments",
  )(function* (input) {
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const rows = yield* (
      input.includeClosed === true
        ? sql<CommitmentRow>`
            SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
            WHERE suite_id = ${input.suiteId}
            ORDER BY (state IN ('done', 'dropped')), COALESCE(due_at, '9999'), created_at
          `
        : sql<CommitmentRow>`
            SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
            WHERE suite_id = ${input.suiteId} AND state NOT IN ('done', 'dropped')
            ORDER BY COALESCE(due_at, '9999'), created_at
          `
    ).pipe(Effect.mapError(storeError("commitment")));
    return rows.map(toCommitment);
  });

  const insertCommitment = Effect.fnUntraced(function* (
    input: Parameters<SuiteServiceShape["openCommitment"]>[0],
  ) {
    const outcome = yield* commitmentText(
      input.outcome,
      "an outcome",
      SUITE_COMMITMENT_OUTCOME_MAX_LENGTH,
    );
    const doneWhen = yield* commitmentText(
      input.doneWhen,
      "a done rule",
      SUITE_COMMITMENT_TEXT_MAX_LENGTH,
    );
    if (input.sourceRef !== undefined) {
      const existing = yield* sql<CommitmentRow>`
        SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
        WHERE suite_id = ${input.suiteId} AND source_ref = ${input.sourceRef}
      `.pipe(Effect.mapError(storeError("commitment")));
      if (existing[0] !== undefined) return toCommitment(existing[0]);
    }
    const open = yield* sql<CountRow>`
      SELECT COUNT(*) AS "count" FROM suite_commitments
      WHERE suite_id = ${input.suiteId} AND state NOT IN ('done', 'dropped')
    `.pipe(Effect.mapError(storeError("commitment")));
    if ((open[0]?.count ?? 0) >= SUITE_COMMITMENT_MAX_OPEN) {
      return yield* new SuiteInputError({
        reason: `This Suite has ${SUITE_COMMITMENT_MAX_OPEN} open commitments. Close or drop one first.`,
      });
    }
    const at = yield* nowIso;
    const commitment = {
      id: yield* randomUuidV4,
      outcome,
      doneWhen,
      owner: input.owner,
      threadEnvironmentId: input.thread?.environmentId ?? null,
      threadId: input.thread?.threadId ?? null,
      runId: null,
      state: "open",
      dueAt: input.dueAt ?? null,
      retryAt: input.retryAt ?? null,
      resolution: null,
      evidence: null,
      reliesOn: [...new Set(input.reliesOn ?? [])],
      flag: null,
      source: input.source,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
    } satisfies SuiteCommitment;
    yield* sql`
      INSERT INTO suite_commitments (
        commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id,
        state, due_at, retry_at, relies_on, source, source_ref, created_at, updated_at
      ) VALUES (
        ${commitment.id}, ${input.suiteId}, ${outcome}, ${doneWhen}, ${commitment.owner},
        ${commitment.threadEnvironmentId}, ${commitment.threadId}, 'open', ${commitment.dueAt},
        ${commitment.retryAt}, ${encodeReliesOn(commitment.reliesOn)}, ${commitment.source},
        ${input.sourceRef ?? null}, ${at}, ${at}
      )
    `.pipe(Effect.mapError(storeError("commitment")));
    return commitment;
  });

  const openCommitmentBody = Effect.fn("SuiteService.openCommitment")(function* (
    input: Parameters<SuiteServiceShape["openCommitment"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const commitment = yield* commitmentPermit.withPermits(1)(insertCommitment(input));
    yield* publish;
    return commitment;
  });

  const openCommitment: SuiteServiceShape["openCommitment"] = (input) =>
    withSuiteGate(input.suiteId, openCommitmentBody(input));

  const updateCommitmentBody = Effect.fn("SuiteService.updateCommitment")(function* (
    input: Parameters<SuiteServiceShape["updateCommitment"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const updated = yield* commitmentPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readCommitment(input.suiteId, input.commitmentId);
        const outcome =
          input.outcome === undefined
            ? current.outcome
            : yield* commitmentText(
                input.outcome,
                "an outcome",
                SUITE_COMMITMENT_OUTCOME_MAX_LENGTH,
              );
        const doneWhen =
          input.doneWhen === undefined
            ? current.doneWhen
            : yield* commitmentText(
                input.doneWhen,
                "a done rule",
                SUITE_COMMITMENT_TEXT_MAX_LENGTH,
              );
        const evidence =
          input.evidence === undefined
            ? current.evidence
            : yield* commitmentText(input.evidence, "evidence", SUITE_COMMITMENT_TEXT_MAX_LENGTH);
        const next = {
          ...current,
          outcome,
          doneWhen,
          evidence,
          owner: input.owner ?? current.owner,
          state: input.state ?? current.state,
          dueAt: input.dueAt === undefined ? current.dueAt : input.dueAt,
          retryAt: input.retryAt === undefined ? current.retryAt : input.retryAt,
          resolution: input.state === undefined ? current.resolution : null,
          closedAt: input.state === undefined ? current.closedAt : null,
          // Whoever updates it has looked at it again, so the stale-decision flag is answered.
          flag: null,
          updatedAt: yield* nowIso,
        } satisfies SuiteCommitment;
        yield* sql`
          UPDATE suite_commitments
          SET outcome = ${next.outcome}, done_when = ${next.doneWhen}, evidence = ${next.evidence},
              owner = ${next.owner}, state = ${next.state}, due_at = ${next.dueAt},
              retry_at = ${next.retryAt}, resolution = ${next.resolution},
              closed_at = ${next.closedAt}, flag = NULL, updated_at = ${next.updatedAt}
          WHERE suite_id = ${input.suiteId} AND commitment_id = ${current.id}
        `.pipe(Effect.mapError(storeError("commitment")));
        return next;
      }),
    );
    yield* publish;
    return updated;
  });

  const updateCommitment: SuiteServiceShape["updateCommitment"] = (input) =>
    withSuiteGate(input.suiteId, updateCommitmentBody(input));

  const writeClose = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    current: SuiteCommitment,
    state: "done" | "dropped",
    resolution: string,
    evidence: string | null,
  ) {
    const at = yield* nowIso;
    const next = {
      ...current,
      state,
      resolution,
      evidence,
      flag: null,
      updatedAt: at,
      closedAt: at,
    } satisfies SuiteCommitment;
    yield* Effect.gen(function* () {
      yield* sql`
        UPDATE suite_commitments
        SET state = ${state}, resolution = ${resolution}, evidence = ${evidence}, flag = NULL,
            updated_at = ${at}, closed_at = ${at}
        WHERE suite_id = ${suiteId} AND commitment_id = ${current.id}
      `;
      yield* sql`
        DELETE FROM suite_commitments
        WHERE suite_id = ${suiteId} AND state IN ('done', 'dropped') AND commitment_id NOT IN (
          SELECT commitment_id FROM suite_commitments
          WHERE suite_id = ${suiteId} AND state IN ('done', 'dropped')
          ORDER BY closed_at DESC
          LIMIT ${KEPT_CLOSED_COMMITMENTS}
        )
      `;
    }).pipe(sql.withTransaction, Effect.mapError(storeError("commitment")));
    return next;
  });

  const closeCommitmentBody = Effect.fn("SuiteService.closeCommitment")(function* (
    input: Parameters<SuiteServiceShape["closeCommitment"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const closed = yield* commitmentPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readCommitment(input.suiteId, input.commitmentId);
        const resolution = yield* commitmentText(
          input.resolution,
          "a resolution",
          SUITE_COMMITMENT_TEXT_MAX_LENGTH,
        );
        const evidence = input.evidence?.trim() || current.evidence || "";
        if (input.state === "done" && input.byUser !== true) {
          const gap = evidenceGap(current.doneWhen, input.evidence?.trim() ?? "");
          if (gap !== undefined) return yield* new SuiteInputError({ reason: gap });
        }
        return yield* writeClose(
          input.suiteId,
          current,
          input.state,
          resolution,
          evidence === "" ? null : evidence.slice(0, SUITE_COMMITMENT_TEXT_MAX_LENGTH),
        );
      }),
    );
    yield* publish;
    return closed;
  });

  const closeCommitment: SuiteServiceShape["closeCommitment"] = (input) =>
    withSuiteGate(input.suiteId, closeCommitmentBody(input));

  const setCommitmentStateByUserBody = Effect.fn("SuiteService.setCommitmentStateByUser")(
    function* (input: Parameters<SuiteServiceShape["setCommitmentStateByUser"]>[0]) {
      yield* assertWritable(input.suiteId);
      if (input.state === "done" || input.state === "dropped") {
        return yield* closeCommitment({
          suiteId: input.suiteId,
          commitmentId: input.commitmentId,
          state: input.state,
          resolution:
            input.resolution?.trim() ||
            (input.state === "done" ? "Closed by the user." : "Dropped by the user."),
          byUser: true,
        });
      }
      return yield* updateCommitment({
        suiteId: input.suiteId,
        commitmentId: input.commitmentId,
        state: input.state,
      });
    },
  );

  const setCommitmentStateByUser: SuiteServiceShape["setCommitmentStateByUser"] = (input) =>
    withSuiteGate(input.suiteId, setCommitmentStateByUserBody(input));

  const dismissNeedsYouBody = Effect.fn("SuiteService.dismissNeedsYou")(function* (
    input: Parameters<SuiteServiceShape["dismissNeedsYou"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    // Every other kind goes away when its own source resolves, so only a turn's item is deleted.
    const rows = yield* sql<{ readonly activityId: string | null }>`
      DELETE FROM suite_needs_you
      WHERE suite_id = ${input.suiteId} AND item_id = ${input.itemId} AND kind = 'needs_user'
      RETURNING activity_id AS "activityId"
    `.pipe(Effect.mapError(storeError("needs-you")));
    const row = rows[0];
    if (row === undefined) return { removed: false };
    if (row.activityId !== null) {
      if (input.itemId.startsWith(MEMORY_PROPOSAL_ITEM_PREFIX)) {
        const at = yield* nowIso;
        yield* sql`
          UPDATE memory_proposals SET state = 'dismissed', resolved_at = ${at}
          WHERE scope_id = ${suiteScopeId(input.suiteId)}
            AND run_id = ${row.activityId} AND state = 'pending'
        `.pipe(Effect.mapError(storeError("needs-you")));
        yield* sql`
          UPDATE memory_consolidation_runs SET state = 'noop', reason = 'dismissed'
          WHERE run_id = ${row.activityId} AND state = 'planned'
        `.pipe(Effect.mapError(storeError("needs-you")));
      } else {
        // The turn is marked so the sweep does not raise the same item from its outcome again.
        yield* sql`
          UPDATE suite_background_turns SET dismissed_at = ${yield* nowIso}
          WHERE suite_id = ${input.suiteId} AND turn_id = ${row.activityId}
        `.pipe(Effect.mapError(storeError("needs-you")));
      }
    }
    yield* publish;
    return { removed: true };
  });

  const dismissNeedsYou: SuiteServiceShape["dismissNeedsYou"] = (input) =>
    withSuiteGate(input.suiteId, dismissNeedsYouBody(input));

  const refresh: SuiteServiceShape["refresh"] = publish;

  const setRemoteSettledMembers: SuiteServiceShape["setRemoteSettledMembers"] = Effect.fn(
    "SuiteService.setRemoteSettledMembers",
  )(function* (input) {
    const key = `${input.suiteId}:${input.environmentId}`;
    const next = new Set(input.threadIds.map(String));
    const stored = (yield* Ref.get(remoteSettledMembers)).get(key) ?? new Set<string>();
    if (stored.size === next.size && [...next].every((threadId) => stored.has(threadId))) return;
    yield* Ref.update(remoteSettledMembers, (current) => new Map(current).set(key, next));
    yield* publish;
  });

  // No provider is ready on a machine that only received a Suite, so its project keeps no default
  // model: the Suite's own chat names one, and every Suite thread is created with one.
  const ensureSuitesProject: SuiteServiceShape["ensureSuitesProject"] = Effect.gen(function* () {
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(storeError("read")));
    yield* ensureProject(settings.suiteModelSelection ?? settings.defaultModelSelection);
  }).pipe(Effect.withSpan("SuiteService.ensureSuitesProject"));

  const noteThreadDispatchBody = Effect.fn("SuiteService.noteThreadDispatch")(function* (
    input: Parameters<SuiteServiceShape["noteThreadDispatch"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const commitment = yield* commitmentPermit.withPermits(1)(
      Effect.gen(function* () {
        const rows = yield* sql<CommitmentRow>`
          SELECT ${sql.literal(COMMITMENT_COLUMNS)} FROM suite_commitments
          WHERE suite_id = ${input.suiteId} AND thread_id = ${input.threadId}
            AND state NOT IN ('done', 'dropped')
          ORDER BY created_at DESC
          LIMIT 1
        `.pipe(Effect.mapError(storeError("commitment")));
        const current = rows[0] === undefined ? undefined : toCommitment(rows[0]);
        if (current === undefined) {
          return yield* insertCommitment({
            suiteId: input.suiteId,
            outcome: outcomeOf(input.message, SUITE_COMMITMENT_OUTCOME_MAX_LENGTH) || "Thread work",
            doneWhen: DEFAULT_THREAD_DONE_WHEN,
            owner: "thread",
            source: input.kind,
            thread: { environmentId: input.environmentId, threadId: input.threadId },
            reliesOn: input.reliesOn,
          });
        }
        const at = yield* nowIso;
        const reliesOn = [...new Set([...current.reliesOn, ...input.reliesOn])];
        yield* sql`
          UPDATE suite_commitments
          SET state = 'open', run_id = NULL, relies_on = ${encodeReliesOn(reliesOn)},
              updated_at = ${at}
          WHERE commitment_id = ${current.id}
        `.pipe(Effect.mapError(storeError("commitment")));
        return {
          ...current,
          state: "open",
          runId: null,
          reliesOn,
          updatedAt: at,
        } satisfies SuiteCommitment;
      }),
    );
    yield* publish;
    return commitment;
  });

  const noteThreadDispatch: SuiteServiceShape["noteThreadDispatch"] = (input) =>
    withSuiteGate(input.suiteId, noteThreadDispatchBody(input));

  /**
   * A member thread belongs to one Suite, so its report reaches the commitments of the Suites it is
   * in. A Suite this machine only holds a standby copy of stays untouched.
   */
  const noteThreadReport: SuiteServiceShape["noteThreadReport"] = Effect.fn(
    "SuiteService.noteThreadReport",
  )(function* (input) {
    const environmentId = yield* environment.getEnvironmentId;
    const at = yield* nowIso;
    const state = input.blocked ? "waiting_user" : "ready_for_review";
    const evidence = input.summary.slice(0, SUITE_COMMITMENT_TEXT_MAX_LENGTH);
    const rows = yield* commitmentPermit.withPermits(1)(
      Effect.gen(function* () {
        const candidates = yield* sql<IdRow>`
          SELECT DISTINCT suite_id AS "id" FROM suite_commitments
          WHERE thread_id = ${input.threadId}
            AND COALESCE(thread_environment_id, ${environmentId}) = ${input.environmentId}
        `.pipe(Effect.mapError(storeError("commitment")));
        const writable: Array<SuiteId> = [];
        for (const candidate of candidates) {
          const suiteId = SuiteId.make(candidate.id);
          const allowed = yield* assertWritable(suiteId).pipe(
            Effect.as(true),
            Effect.catchTags({ SuiteReadOnlyError: () => Effect.succeed(false) }),
          );
          if (allowed) writable.push(suiteId);
        }
        if (writable.length === 0) return [] as ReadonlyArray<CommitmentRow>;
        return yield* sql<CommitmentRow>`
          UPDATE suite_commitments
          SET state = ${state}, run_id = ${input.runId}, evidence = ${evidence}, updated_at = ${at}
          WHERE thread_id = ${input.threadId}
            AND COALESCE(thread_environment_id, ${environmentId}) = ${input.environmentId}
            AND suite_id IN ${sql.in(writable)}
            AND state IN ('open', 'ready_for_review', 'waiting_user')
            AND COALESCE(run_id, '') != ${input.runId}
          RETURNING ${sql.literal(COMMITMENT_COLUMNS)}
        `.pipe(Effect.mapError(storeError("commitment")));
      }),
    );
    if (rows.length > 0) yield* publish;
    return rows.map(toCommitment);
  });

  const listArtifacts: SuiteServiceShape["listArtifacts"] = Effect.fn("SuiteService.listArtifacts")(
    function* (suiteId) {
      yield* get(suiteId).pipe(Effect.asVoid);
      return yield* loadArtifactSummaries(suiteId).pipe(
        Effect.mapError(storeError("read-artifact")),
      );
    },
  );

  const readArtifactRow = Effect.fnUntraced(function* (suiteId: SuiteId, name: string) {
    const rows = yield* sql<ArtifactRow>`
      SELECT name, content, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", length(content) AS size
      FROM suite_artifacts
      WHERE suite_id = ${suiteId} AND name = ${name}
    `;
    return Option.fromUndefinedOr(rows[0]);
  });

  const readArtifact: SuiteServiceShape["readArtifact"] = Effect.fn("SuiteService.readArtifact")(
    function* (input) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const name = input.name.trim();
      const row = yield* readArtifactRow(input.suiteId, name).pipe(
        Effect.mapError(storeError("read-artifact")),
      );
      if (Option.isNone(row)) {
        return yield* new SuiteInputError({ reason: `No artifact named '${name}'.` });
      }
      return toArtifact(row.value);
    },
  );

  const writeArtifactBody = Effect.fn("SuiteService.writeArtifact")(function* (
    input: Parameters<SuiteServiceShape["writeArtifact"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const name = yield* decodeArtifactName(input.name.trim()).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: SUITE_ARTIFACT_NAME_REASON })),
    );
    const content = yield* decodeArtifactContent(input.content).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: SUITE_ARTIFACT_CONTENT_REASON })),
    );

    return yield* artifactPermit.withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* readArtifactRow(input.suiteId, name).pipe(
          Effect.mapError(storeError("write-artifact")),
        );
        const currentRevision = Option.match(existing, {
          onNone: () => 0,
          onSome: (row) => row.revision,
        });
        if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
          return yield* new SuiteArtifactConflictError({ artifactName: name, currentRevision });
        }

        const updatedAt = yield* nowIso;
        const threadId = input.threadId ?? null;
        if (Option.isNone(existing)) {
          const rows = yield* sql<CountRow>`
            SELECT COUNT(*) AS "count" FROM suite_artifacts WHERE suite_id = ${input.suiteId}
          `.pipe(Effect.mapError(storeError("write-artifact")));
          if ((rows[0]?.count ?? 0) >= SUITE_ARTIFACT_MAX_COUNT) {
            return yield* new SuiteInputError({
              reason: `This Suite already has ${SUITE_ARTIFACT_MAX_COUNT} artifacts, so '${name}' was not added. Delete one first.`,
            });
          }
          yield* sql`
            INSERT INTO suite_artifacts
              (suite_id, name, content, revision, updated_at, updated_by_thread_id)
            VALUES (${input.suiteId}, ${name}, ${content}, 1, ${updatedAt}, ${threadId})
          `.pipe(Effect.mapError(storeError("write-artifact")));
        } else {
          yield* sql`
            UPDATE suite_artifacts
            SET content = ${content}, revision = ${currentRevision + 1},
                updated_at = ${updatedAt}, updated_by_thread_id = ${threadId}
            WHERE suite_id = ${input.suiteId} AND name = ${name}
          `.pipe(Effect.mapError(storeError("write-artifact")));
        }

        yield* publish;
        return yield* readArtifact({ suiteId: input.suiteId, name });
      }),
    );
  });

  const writeArtifact: SuiteServiceShape["writeArtifact"] = (input) =>
    withSuiteGate(input.suiteId, writeArtifactBody(input));

  const deleteArtifactBody = Effect.fn("SuiteService.deleteArtifact")(function* (
    input: Parameters<SuiteServiceShape["deleteArtifact"]>[0],
  ) {
    yield* assertWritable(input.suiteId);
    yield* get(input.suiteId).pipe(Effect.asVoid);
    // The same permit as a write, so a delete cannot land between a caller's read and its save.
    return yield* artifactPermit.withPermits(1)(
      Effect.gen(function* () {
        const name = input.name.trim();
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const removed = yield* sql<{ readonly name: string }>`
              DELETE FROM suite_artifacts
              WHERE suite_id = ${input.suiteId} AND name = ${name}
              RETURNING name
            `.pipe(Effect.mapError(storeError("delete-artifact")));
              if (removed.length === 0) return { removed: false };
              yield* deleteArtifactLinks(input.suiteId, name, yield* nowIso).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.mapError(storeError("delete-artifact")),
              );
              return { removed: true };
            }),
          )
          .pipe(
            Effect.catchTags({
              SqlError: (cause) =>
                Effect.fail(new SuiteStoreError({ operation: "delete-artifact", cause })),
            }),
          );
        if (!result.removed) return result;
        yield* publish;
        return result;
      }),
    );
  });

  const deleteArtifact: SuiteServiceShape["deleteArtifact"] = (input) =>
    withSuiteGate(input.suiteId, deleteArtifactBody(input));

  /** The server-owned Artifact that keeps archived entries readable to people and member threads. */
  const MEMORY_ARCHIVE_ARTIFACT = "memory-archive";
  const MEMORY_ARCHIVE_MAX_CHARS = 160_000;
  const DISMISSED_PROPOSAL_WINDOW_MS = 30 * 86_400_000;

  const consolidationKeysOf = (op: ConsolidationOp): ReadonlyArray<string> =>
    op.op === "merge" ? [...op.sourceKeys, op.newKey] : [op.key];

  const consolidationSourcesOf = (op: ConsolidationOp): ReadonlyArray<string> =>
    op.op === "merge" ? op.sourceKeys : [op.key];

  const archiveReasonOf = (op: ConsolidationOp): string =>
    op.op === "archive"
      ? `archive: ${op.reason}`
      : op.op === "forget"
        ? op.reason
        : `${op.op}: ${op.reason}`;

  const archiveMarker = (entry: {
    readonly key: string;
    readonly text: string;
    readonly updatedAt: string;
  }): string =>
    `<!-- kcode-archive:${NodeCrypto.createHash("sha256")
      .update(`${entry.key}|${entry.text}|${entry.updatedAt}`)
      .digest("hex")} -->`;

  const toArchiveEntry = (
    entry: SuiteMemoryEntry,
    reason: string,
    replacedBy: string | null,
  ): ArchiveEntry => ({
    key: entry.key,
    text: entry.text,
    kind: entry.kind,
    origin: entry.origin ?? "coordinator",
    updatedAt: entry.updatedAt,
    updatedByThreadId: entry.updatedByThreadId ?? null,
    reason,
    replacedBy,
  });

  const toConsolidationEntry = (entry: SuiteMemoryEntry): ConsolidationEntry => ({
    key: entry.key,
    text: entry.text,
    kind: entry.kind,
    origin: entry.origin ?? "coordinator",
    updatedAt: entry.updatedAt,
    updatedByThreadId: entry.updatedByThreadId ?? null,
  });

  const memoryChars = (entries: ReadonlyArray<SuiteMemoryEntry>): number =>
    entries.reduce((total, entry) => total + entry.text.length, 0);

  const insertArchiveRow = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    runId: string,
    entry: ArchiveEntry,
    archivedAt: string,
  ) {
    yield* sql`
      INSERT INTO memory_archive (
        archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
        updated_by_thread_id, reason, replaced_by, archived_at
      ) VALUES (
        ${yield* randomUuidV4}, ${suiteScopeId(suiteId)}, ${suiteId}, ${runId}, ${entry.key},
        ${entry.text}, ${entry.kind}, ${entry.origin}, ${entry.updatedAt},
        ${entry.updatedByThreadId}, ${entry.reason}, ${entry.replacedBy}, ${archivedAt}
      )
    `;
  });

  const writeTombstone = (suiteId: SuiteId, key: string, forgottenAt: string) =>
    sql`
      INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
      VALUES (${suiteId}, ${key}, ${forgottenAt})
      ON CONFLICT (suite_id, key) DO UPDATE SET forgotten_at = excluded.forgotten_at
    `;

  const deleteTombstone = (suiteId: SuiteId, key: string) =>
    sql`DELETE FROM suite_memory_tombstones WHERE suite_id = ${suiteId} AND key = ${key}`;

  const removeMemoryEntry = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    entry: SuiteMemoryEntry,
  ) {
    yield* sql`DELETE FROM suite_memories WHERE suite_id = ${suiteId} AND key = ${entry.key}`;
    // The version that was consumed, not now: a newer synced write is still accepted.
    yield* writeTombstone(suiteId, entry.key, entry.updatedAt);
  });

  const renderArchiveEntry = (entry: ArchiveEntry): string =>
    [
      `- key: ${entry.key}; kind: ${entry.kind}; origin: ${entry.origin}; reason: ${entry.reason}`,
      ...entry.text.split("\n").map((line) => `> ${line}`),
      archiveMarker(entry),
    ].join("\n");

  /** Drops whole dated sections from the oldest end; the deleted text stays in the table. */
  const trimArchiveSections = (content: string): string => {
    if (content.length <= MEMORY_ARCHIVE_MAX_CHARS) return content;
    const sections = content.split(/\n(?=## )/u);
    while (sections.length > 1 && sections.join("\n").length > MEMORY_ARCHIVE_MAX_CHARS) {
      sections.shift();
    }
    return sections.join("\n");
  };

  const appendArchiveEntries = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    runId: string,
    appliedAt: string,
    entries: ReadonlyArray<ArchiveEntry>,
  ) {
    if (entries.length === 0) return;
    const existing = yield* readArtifactRow(suiteId, MEMORY_ARCHIVE_ARTIFACT);
    const current = Option.match(existing, { onNone: () => "", onSome: (row) => row.content });
    const fresh = entries.filter((entry) => !current.includes(archiveMarker(entry)));
    if (fresh.length === 0) return;
    const section = [
      `## ${appliedAt.slice(0, 10)} run ${runId}`,
      "",
      fresh.map(renderArchiveEntry).join("\n\n"),
    ].join("\n");
    const content = trimArchiveSections(
      current.length === 0 ? section : `${current.trimEnd()}\n\n${section}`,
    );
    const updatedAt = yield* nowIso;
    yield* Option.match(existing, {
      onNone: () =>
        sql`
          INSERT INTO suite_artifacts
            (suite_id, name, content, revision, updated_at, updated_by_thread_id)
          VALUES (${suiteId}, ${MEMORY_ARCHIVE_ARTIFACT}, ${content}, 1, ${updatedAt}, NULL)
        `,
      onSome: (row) =>
        sql`
          UPDATE suite_artifacts
          SET content = ${content}, revision = ${row.revision + 1}, updated_at = ${updatedAt},
              updated_by_thread_id = NULL
          WHERE suite_id = ${suiteId} AND name = ${MEMORY_ARCHIVE_ARTIFACT}
        `,
    });
  });

  const requireMemoryEntry = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    current: ReadonlyArray<SuiteMemoryEntry>,
    key: string,
  ) {
    const entry = current.find((candidate) => candidate.key === key);
    if (entry === undefined) {
      return yield* new SuiteConsolidationError({
        suiteId,
        reason: `"${key}" is no longer in the Suite's memory.`,
      });
    }
    return entry;
  });

  const writeConsolidationOp = Effect.fnUntraced(function* (input: {
    readonly suiteId: SuiteId;
    readonly runId: string;
    readonly op: ConsolidationOp;
    readonly current: ReadonlyArray<SuiteMemoryEntry>;
    readonly writtenOrigin: SuiteMemoryOrigin;
    readonly reason: string;
    readonly at: string;
    readonly archived: Array<ArchiveEntry>;
  }) {
    const { suiteId, op, current } = input;
    switch (op.op) {
      case "archive":
      case "forget": {
        const entry = yield* requireMemoryEntry(suiteId, current, op.key);
        const archived = toArchiveEntry(entry, input.reason, null);
        input.archived.push(archived);
        yield* insertArchiveRow(suiteId, input.runId, archived, input.at);
        yield* removeMemoryEntry(suiteId, entry);
        return;
      }
      case "rewrite": {
        const entry = yield* requireMemoryEntry(suiteId, current, op.key);
        yield* keepHistory(suiteId, entry);
        const archived = toArchiveEntry(entry, input.reason, op.key);
        input.archived.push(archived);
        yield* insertArchiveRow(suiteId, input.runId, archived, input.at);
        yield* upsertMemory(suiteId, {
          key: op.key,
          text: op.text,
          kind: entry.kind,
          origin: input.writtenOrigin,
          updatedAt: input.at,
          updatedByThreadId: null,
        });
        yield* deleteTombstone(suiteId, op.key);
        return;
      }
      case "merge": {
        if (op.sourceKeys.includes(op.newKey)) {
          yield* keepHistory(suiteId, yield* requireMemoryEntry(suiteId, current, op.newKey));
        }
        for (const key of op.sourceKeys) {
          const entry = yield* requireMemoryEntry(suiteId, current, key);
          const archived = toArchiveEntry(entry, input.reason, op.newKey);
          input.archived.push(archived);
          yield* insertArchiveRow(suiteId, input.runId, archived, input.at);
          yield* removeMemoryEntry(suiteId, entry);
        }
        yield* upsertMemory(suiteId, {
          key: op.newKey,
          text: op.text,
          kind: op.kind,
          origin: input.writtenOrigin,
          updatedAt: input.at,
          updatedByThreadId: null,
        });
        yield* deleteTombstone(suiteId, op.newKey);
        return;
      }
    }
  });

  const readConsolidationRun = Effect.fnUntraced(function* (runId: string) {
    const rows = yield* sql<ConsolidationRunRow>`
      SELECT run_id AS "runId", scope_id AS "scopeId", state,
             snapshot_json AS "snapshotJson", applied_json AS "appliedJson"
      FROM memory_consolidation_runs
      WHERE run_id = ${runId}
    `;
    return rows[0];
  });

  const requireConsolidationRun = Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
    const run = yield* readConsolidationRun(runId);
    if (run === undefined || run.scopeId !== suiteScopeId(suiteId)) {
      return yield* new SuiteConsolidationError({
        suiteId,
        reason: `No consolidation run "${runId}" belongs to this Suite.`,
      });
    }
    return run;
  });

  /** A move between machines bumps the lease epoch, so the run this caller planned is stale. */
  const assertConsolidationEpoch = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    epoch: number,
    reason: string,
  ) {
    const lease = yield* controlPlane.get(suiteScopeId(suiteId));
    const unchanged = Option.match(lease, {
      onNone: () => epoch === 0,
      onSome: (value) => value.epoch === epoch && value.state === "active",
    });
    if (!unchanged) return yield* new SuiteConsolidationError({ suiteId, reason });
  });

  const rewriteReliesOn = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    sourceKeys: ReadonlyArray<string>,
    newKey: string,
  ) {
    const rows = yield* sql<{ readonly id: string; readonly reliesOn: string }>`
      SELECT commitment_id AS "id", relies_on AS "reliesOn" FROM suite_commitments
      WHERE suite_id = ${suiteId} AND state NOT IN ('done', 'dropped')
        AND EXISTS (
          SELECT 1 FROM json_each(relies_on) WHERE json_each.value IN ${sql.in(sourceKeys)}
        )
    `;
    for (const row of rows) {
      const keys = Option.getOrElse(decodeStringArrayJson(row.reliesOn), () => []);
      const next = [...new Set(keys.map((key) => (sourceKeys.includes(key) ? newKey : key)))];
      if (next.length === keys.length && next.every((key, index) => key === keys[index])) continue;
      yield* sql`
        UPDATE suite_commitments SET relies_on = ${encodeReliesOn(next)}
        WHERE suite_id = ${suiteId} AND commitment_id = ${row.id}
      `;
    }
  });

  const applyConsolidationBody = Effect.fn("SuiteService.applyConsolidation")(function* (
    input: Parameters<SuiteServiceShape["applyConsolidation"]>[0],
  ) {
    yield* get(input.suiteId).pipe(Effect.asVoid);
    return yield* memoryPermit.withPermits(1)(
      artifactPermit.withPermits(1)(
        Effect.gen(function* () {
          const outcome = yield* Effect.gen(function* () {
            yield* assertWritable(input.suiteId);
            yield* assertConsolidationEpoch(
              input.suiteId,
              input.epoch,
              "The Suite's lease moved since this run was planned, so nothing was applied.",
            );
            yield* requireConsolidationRun(input.suiteId, input.runId);
            const current = yield* readAllMemories(input.suiteId);
            const archived: Array<ArchiveEntry> = [];
            const applied: Array<string> = [];
            const skipped: Array<string> = [];
            for (const verified of input.ops) {
              // New text always goes to a person, so a lossless run carries only these two.
              if (verified.op.op === "rewrite" || verified.op.op === "merge") {
                return yield* new SuiteConsolidationError({
                  suiteId: input.suiteId,
                  reason:
                    "A run applies only archive and forget; a rewrite or merge waits for the user as a proposal.",
                });
              }
              const unchanged = verified.sources.every(
                (source) =>
                  current.find((entry) => entry.key === source.key)?.updatedAt === source.updatedAt,
              );
              if (!unchanged) {
                skipped.push(...consolidationSourcesOf(verified.op));
                continue;
              }
              yield* writeConsolidationOp({
                suiteId: input.suiteId,
                runId: input.runId,
                op: verified.op,
                current,
                writtenOrigin: "owner",
                reason: archiveReasonOf(verified.op),
                at: input.appliedAt,
                archived,
              });
              applied.push(...consolidationKeysOf(verified.op));
            }
            yield* appendArchiveEntries(input.suiteId, input.runId, input.appliedAt, archived);
            const after = yield* readAllMemories(input.suiteId);
            yield* sql`
              UPDATE memory_consolidation_runs
              SET state = 'applied',
                  applied_json = ${encodeJsonValue(input.ops.map((verified) => verified.op))},
                  applied_at = ${input.appliedAt},
                  stamp_after = ${memoryStamp(after.map(toConsolidationEntry))},
                  chars_after = ${memoryChars(after)}
              WHERE run_id = ${input.runId}
            `;
            return { applied, skipped };
          }).pipe(
            sql.withTransaction,
            Effect.mapError(storeErrorUnlessConsolidation("consolidation")),
          );
          if (outcome.applied.length > 0) yield* publish;
          return outcome;
        }),
      ),
    );
  });

  const applyConsolidation: SuiteServiceShape["applyConsolidation"] = (input) =>
    withSuiteGate(input.suiteId, applyConsolidationBody(input));

  /** True when every key still holds exactly what the run left, so restoring loses nothing. */
  const canUndoOp = (
    op: ConsolidationOp,
    snapshot: ReadonlyMap<string, SuiteMemoryEntry>,
    current: ReadonlyMap<string, SuiteMemoryEntry>,
    tombstones: ReadonlyMap<string, string>,
  ): boolean => {
    if (op.op === "rewrite") {
      return snapshot.has(op.key) && current.get(op.key)?.text === op.text;
    }
    const removed = consolidationSourcesOf(op).every((key) => {
      const before = snapshot.get(key);
      return (
        before !== undefined &&
        current.get(key) === undefined &&
        tombstones.get(key) === before.updatedAt
      );
    });
    if (!removed) return false;
    return op.op !== "merge" || current.get(op.newKey)?.text === op.text;
  };

  const undoConsolidationBody = Effect.fn("SuiteService.undoConsolidation")(function* (
    input: Parameters<SuiteServiceShape["undoConsolidation"]>[0],
  ) {
    yield* get(input.suiteId).pipe(Effect.asVoid);
    const outcome = yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const restored: Array<string> = [];
        const skipped: Array<string> = [];
        yield* Effect.gen(function* () {
          yield* assertWritable(input.suiteId);
          const run = yield* requireConsolidationRun(input.suiteId, input.runId);
          if (run.state === "undone") return;
          if (run.state !== "applied") {
            return yield* new SuiteConsolidationError({
              suiteId: input.suiteId,
              reason: `Run "${input.runId}" is ${run.state}, so there is nothing to undo.`,
            });
          }
          const snapshotEntries = Option.getOrNull(decodeConsolidationSnapshot(run.snapshotJson));
          const ops = Option.getOrNull(decodeConsolidationOps(run.appliedJson ?? "[]"));
          if (snapshotEntries === null || ops === null) {
            return yield* new SuiteConsolidationError({
              suiteId: input.suiteId,
              reason: `Run "${input.runId}" holds a record this build cannot read.`,
            });
          }
          const snapshot = new Map(snapshotEntries.map((entry) => [entry.key, entry] as const));
          const current = new Map(
            (yield* readAllMemories(input.suiteId)).map((entry) => [entry.key, entry] as const),
          );
          const tombstoneRows = yield* sql<{
            readonly key: string;
            readonly forgottenAt: string;
          }>`
            SELECT key, forgotten_at AS "forgottenAt" FROM suite_memory_tombstones
            WHERE suite_id = ${input.suiteId}
          `;
          const tombstones = new Map(
            tombstoneRows.map((row) => [row.key, row.forgottenAt] as const),
          );
          const at = yield* nowIso;
          for (const op of ops) {
            const keys = consolidationKeysOf(op);
            if (!canUndoOp(op, snapshot, current, tombstones)) {
              skipped.push(...keys);
              continue;
            }
            if (op.op === "merge" && !snapshot.has(op.newKey)) {
              const written = current.get(op.newKey);
              if (written !== undefined) yield* removeMemoryEntry(input.suiteId, written);
            }
            for (const key of consolidationSourcesOf(op)) {
              const before = snapshot.get(key);
              if (before === undefined) continue;
              yield* upsertMemory(input.suiteId, { ...before, updatedAt: at });
              yield* deleteTombstone(input.suiteId, key);
              restored.push(key);
            }
          }
          yield* sql`
            UPDATE memory_consolidation_runs SET state = 'undone', undone_at = ${at}
            WHERE run_id = ${input.runId}
          `;
        }).pipe(
          sql.withTransaction,
          Effect.mapError(storeErrorUnlessConsolidation("consolidation")),
        );
        return { restored, skipped };
      }),
    );
    if (outcome.restored.length > 0) yield* publish;
    return outcome;
  });

  const undoConsolidation: SuiteServiceShape["undoConsolidation"] = (input) =>
    withSuiteGate(input.suiteId, undoConsolidationBody(input));

  const readProposalRow = Effect.fnUntraced(function* (suiteId: SuiteId, proposalId: string) {
    const rows = yield* sql<ProposalRow>`
      SELECT proposal_id AS "proposalId", scope_id AS "scopeId", run_id AS "runId",
             op_json AS "opJson", sources_json AS "sourcesJson", state,
             created_at AS "createdAt", resolved_at AS "resolvedAt"
      FROM memory_proposals
      WHERE proposal_id = ${proposalId}
    `;
    const row = rows[0];
    return row === undefined || row.scopeId !== suiteScopeId(suiteId)
      ? Option.none<ProposalRow>()
      : Option.some(row);
  });

  const toMemoryProposal = Effect.fnUntraced(function* (suiteId: SuiteId, row: ProposalRow) {
    const op = Option.getOrNull(decodeConsolidationOp(row.opJson));
    const sources = Option.getOrNull(decodeConsolidationSources(row.sourcesJson));
    if (op === null || sources === null) {
      return yield* new SuiteConsolidationError({
        suiteId,
        reason: `Proposal "${row.proposalId}" holds a record this build cannot read.`,
      });
    }
    return {
      proposalId: row.proposalId,
      runId: row.runId,
      op,
      sources,
      state: isMemoryProposalState(row.state) ? row.state : "pending",
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
    } satisfies MemoryProposal;
  });

  const requireProposal = Effect.fnUntraced(function* (suiteId: SuiteId, proposalId: string) {
    const stored = yield* readProposalRow(suiteId, proposalId);
    if (Option.isNone(stored)) {
      return yield* new SuiteInputError({
        reason: `No proposal "${proposalId}" in this Suite.`,
      });
    }
    return stored.value;
  });

  const approveMemoryProposalBody = Effect.fn("SuiteService.approveMemoryProposal")(
    function* (input: Parameters<SuiteServiceShape["approveMemoryProposal"]>[0]) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const changed = yield* memoryPermit.withPermits(1)(
        artifactPermit.withPermits(1)(
          Effect.gen(function* () {
            yield* assertWritable(input.suiteId);
            const row = yield* requireProposal(input.suiteId, input.proposalId);
            if (row.state !== "pending") return false;
            const proposal = yield* toMemoryProposal(input.suiteId, row);
            const op = proposal.op;
            const current = yield* readAllMemories(input.suiteId);
            const at = yield* nowIso;
            const changedSource = proposal.sources.some(
              (source) =>
                current.find((entry) => entry.key === source.key)?.updatedAt !== source.updatedAt,
            );
            const newKeyTaken =
              op.op === "merge" &&
              current.some((entry) => entry.key === op.newKey) &&
              !op.sourceKeys.includes(op.newKey);
            if (changedSource || newKeyTaken) {
              yield* sql`
                UPDATE memory_proposals SET state = 'stale', resolved_at = ${at}
                WHERE proposal_id = ${input.proposalId}
              `;
              return false;
            }
            const archived: Array<ArchiveEntry> = [];
            yield* writeConsolidationOp({
              suiteId: input.suiteId,
              runId: proposal.runId,
              op: proposal.op,
              current,
              writtenOrigin: "owner",
              reason: `approved ${proposal.op.op}`,
              at,
              archived,
            });
            // A merge claims at least two keys, so it always makes room for its new key.
            if (proposal.op.op === "merge") {
              yield* rewriteReliesOn(input.suiteId, proposal.op.sourceKeys, proposal.op.newKey);
            }
            yield* appendArchiveEntries(input.suiteId, proposal.runId, at, archived);
            yield* sql`
              UPDATE memory_proposals SET state = 'approved', resolved_at = ${at}
              WHERE proposal_id = ${input.proposalId}
            `;
            return true;
          }).pipe(
            sql.withTransaction,
            Effect.mapError(storeErrorUnlessConsolidation("consolidation")),
          ),
        ),
      );
      const row = yield* requireProposal(input.suiteId, input.proposalId);
      if (changed) yield* publish;
      return yield* toMemoryProposal(input.suiteId, row);
    },
    Effect.mapError(storeErrorUnlessConsolidation("consolidation")),
  );

  const approveMemoryProposal: SuiteServiceShape["approveMemoryProposal"] = (input) =>
    withSuiteGate(input.suiteId, approveMemoryProposalBody(input));

  const dismissMemoryProposalBody = Effect.fn("SuiteService.dismissMemoryProposal")(
    function* (input: Parameters<SuiteServiceShape["dismissMemoryProposal"]>[0]) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      yield* assertWritable(input.suiteId);
      const row = yield* requireProposal(input.suiteId, input.proposalId);
      if (row.state === "pending") {
        yield* sql`
        UPDATE memory_proposals SET state = 'dismissed', resolved_at = ${yield* nowIso}
        WHERE proposal_id = ${input.proposalId}
      `;
      }
      return yield* toMemoryProposal(
        input.suiteId,
        yield* requireProposal(input.suiteId, input.proposalId),
      );
    },
    Effect.mapError(storeErrorUnlessConsolidation("consolidation")),
  );

  const dismissMemoryProposal: SuiteServiceShape["dismissMemoryProposal"] = (input) =>
    withSuiteGate(input.suiteId, dismissMemoryProposalBody(input));

  const dismissedFingerprints: SuiteServiceShape["dismissedFingerprints"] = Effect.fn(
    "SuiteService.dismissedFingerprints",
  )(
    function* (scopeId: ControlPlaneScopeId, at: string) {
      const since = DateTime.formatIso(
        DateTime.makeUnsafe(
          DateTime.toEpochMillis(DateTime.makeUnsafe(at)) - DISMISSED_PROPOSAL_WINDOW_MS,
        ),
      );
      const rows = yield* sql<{ readonly fingerprint: string }>`
        SELECT DISTINCT fingerprint FROM memory_proposals
        WHERE scope_id = ${scopeId} AND state = 'dismissed'
          AND resolved_at IS NOT NULL AND resolved_at >= ${since}
      `;
      return new Set(rows.map((row) => row.fingerprint));
    },
    Effect.mapError(storeError("consolidation")),
  );

  return {
    list,
    changes,
    get,
    resolveSuite,
    create,
    update,
    suiteOfCoordinator,
    suiteOfThread,
    addThread,
    removeThread,
    readMemories,
    writeMemory,
    forgetMemory,
    listMemories,
    undoMemory,
    listCommitments,
    openCommitment,
    updateCommitment,
    closeCommitment,
    setCommitmentStateByUser,
    dismissNeedsYou,
    refresh,
    setRemoteSettledMembers,
    ensureSuitesProject,
    noteThreadDispatch,
    noteThreadReport,
    listArtifacts,
    readArtifact,
    writeArtifact,
    deleteArtifact,
    applyConsolidation,
    undoConsolidation,
    approveMemoryProposal,
    dismissMemoryProposal,
    dismissedFingerprints,
  } satisfies SuiteServiceShape;
});

export const layer = Layer.effect(SuiteService, make);
