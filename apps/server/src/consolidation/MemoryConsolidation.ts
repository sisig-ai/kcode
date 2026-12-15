import {
  ConsolidationOp as ConsolidationOpSchema,
  type ConsolidationOp,
  ControlPlaneScopeId,
  type DailyRolloverServerSettings,
  IsoDateTime,
  MAESTRO_PROJECT_ID,
  MaestroMemoryEntry,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
  type MemoryArchiveEntry,
  type MemoryConsolidationRunDetail,
  type MemoryConsolidationRunSummary,
  type MemoryConsolidationScope,
  MemoryConsolidationMode,
  MemoryConsolidationState,
  MemoryConsolidationSource as MemoryConsolidationSourceSchema,
  type MemoryProposal,
  type MemoryProposalState,
  MemoryProposalState as MemoryProposalStateSchema,
  type ModelSelection,
  ModelSelection as ModelSelectionSchema,
  NonNegativeInt,
  type SuiteId,
  SuiteId as SuiteIdSchema,
  type SuiteMemoryEntry,
  SuiteMemoryEntry as SuiteMemoryEntrySchema,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as NodeOS from "node:os";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import { MaestroMemory, MaestroMemoryStoreError } from "../maestro/MaestroMemory.ts";
import { buildMemoryBrief, MEMORY_BRIEF_BUDGET_CHARS } from "../mcp/toolkits/memoryBrief.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { newestRunOf } from "../rollover/DailyRollover.ts";
import { localDateOf } from "../rollover/rolloverDay.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  configuredOrChatModelSelection,
  implicitModelIsUnsupported,
} from "../rollover/modelSelection.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { MaestroConsolidation, MaestroConsolidationError } from "./MaestroConsolidation.ts";
import {
  type ConsolidationArtifactInfo,
  type ConsolidationEntry,
  type ConsolidationScopeKind,
  consolidationPrompt,
  memoryStamp,
  mentionedThreadIds,
  needsModelPass,
  parsePlan,
  prePass,
  verifyPlan,
  type VerifiedOp,
} from "./plan.ts";

const GENERATION_TIMEOUT = "120 seconds";
const RETENTION_MS = 30 * 86_400_000;
const MAX_RUN_LIST = 30;
const MAESTRO_SCOPE = "maestro";
// A Suite run stores an applied op array; a Maestro run stores {ops, hashBefore, hashAfter}.
const APPLIED_COUNT_SQL = `CASE
  WHEN json_type(r.applied_json) = 'array' THEN json_array_length(r.applied_json)
  WHEN json_type(r.applied_json) = 'object'
    THEN json_array_length(json_extract(r.applied_json, '$.ops'))
  ELSE 0
END`;

type ConsolidationFailure =
  | SqlError.SqlError
  | SuiteService.SuiteNotFoundError
  | SuiteService.SuiteStoreError
  | SuiteService.SuiteReadOnlyError
  | SuiteService.SuiteInputError
  | SuiteService.SuiteConsolidationError
  | MaestroConsolidationError
  | MaestroMemoryStoreError;

interface LatestRunRow {
  readonly createdAt: string;
  readonly stampBefore: string;
  readonly stampAfter: string | null;
}

interface RunSummaryRow {
  readonly runId: string;
  readonly scopeId: string;
  readonly suiteId: string | null;
  readonly localDate: string;
  readonly mode: string;
  readonly state: string;
  readonly createdAt: string;
  readonly appliedAt: string | null;
  readonly undoneAt: string | null;
  readonly appliedCount: number;
  readonly proposalCount: number;
  readonly droppedCount: number;
  readonly charsBefore: number | null;
  readonly charsAfter: number | null;
  readonly reason: string | null;
}

interface RunDetailRow extends RunSummaryRow {
  readonly planJson: string | null;
  readonly appliedJson: string | null;
  readonly droppedJson: string | null;
}

const StoredProposal = Schema.Struct({
  proposalId: Schema.String,
  op: ConsolidationOpSchema,
  sources: Schema.Array(MemoryConsolidationSourceSchema),
  fingerprint: Schema.String,
});

const StoredSource = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  origin: Schema.NullOr(Schema.Literals(["owner", "coordinator", "member"])),
  updatedAt: Schema.String,
});

const StoredVerifiedOp = Schema.Struct({
  op: ConsolidationOpSchema,
  sources: Schema.Array(StoredSource),
});

const MaestroSnapshotEntry = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  updatedAt: Schema.String,
});

const StoredPlan = Schema.Struct({
  lossless: Schema.Array(StoredVerifiedOp),
  proposals: Schema.Array(StoredProposal),
  notes: Schema.Array(Schema.String),
  rejected: Schema.Number,
});

const StoredDropped = Schema.Struct({ op: ConsolidationOpSchema, rule: Schema.String });

const RunSummarySchema = Schema.Struct({
  runId: Schema.String,
  scopeId: Schema.String,
  suiteId: Schema.NullOr(SuiteIdSchema),
  localDate: Schema.String,
  mode: MemoryConsolidationMode,
  state: MemoryConsolidationState,
  createdAt: IsoDateTime,
  appliedAt: Schema.NullOr(IsoDateTime),
  undoneAt: Schema.NullOr(IsoDateTime),
  appliedCount: NonNegativeInt,
  proposalCount: NonNegativeInt,
  droppedCount: NonNegativeInt,
  charsBefore: Schema.NullOr(NonNegativeInt),
  charsAfter: Schema.NullOr(NonNegativeInt),
  reason: Schema.NullOr(Schema.String),
});

const ProposalRowSchema = Schema.Struct({
  proposalId: Schema.String,
  runId: Schema.String,
  opJson: Schema.String,
  sourcesJson: Schema.String,
  state: MemoryProposalStateSchema,
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});

const ArchiveRowSchema = Schema.Struct({
  archiveId: Schema.String,
  scopeId: Schema.String,
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  origin: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
  reason: Schema.String,
  replacedBy: Schema.NullOr(MaestroMemoryKey),
  archivedAt: IsoDateTime,
  runId: Schema.String,
});

const decodeRunSummaries = Schema.decodeUnknownSync(Schema.Array(RunSummarySchema));
const decodeProposalRows = Schema.decodeUnknownSync(Schema.Array(ProposalRowSchema));
const decodeArchiveRows = Schema.decodeUnknownSync(Schema.Array(ArchiveRowSchema));
const decodePlan = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPlan));
const decodeApplied = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ConsolidationOpSchema)),
);
const decodeMaestroAppliedOps = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ops: Schema.Array(ConsolidationOpSchema) })),
);
const decodeDropped = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(StoredDropped)),
);
const decodeOp = Schema.decodeUnknownOption(Schema.fromJsonString(ConsolidationOpSchema));
const decodeSources = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(MemoryConsolidationSourceSchema)),
);

const encodeSnapshot = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(SuiteMemoryEntrySchema)),
);
const encodeMaestroSnapshot = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(MaestroSnapshotEntry)),
);
const encodePlan = Schema.encodeSync(Schema.fromJsonString(StoredPlan));
const encodeDropped = Schema.encodeSync(Schema.fromJsonString(Schema.Array(StoredDropped)));
const encodeModel = Schema.encodeSync(Schema.fromJsonString(ModelSelectionSchema));
const encodeOp = Schema.encodeSync(Schema.fromJsonString(ConsolidationOpSchema));
const encodeSources = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(MemoryConsolidationSourceSchema)),
);

const toEntry = (entry: SuiteMemoryEntry): ConsolidationEntry => ({
  key: entry.key,
  text: entry.text,
  kind: entry.kind,
  origin: entry.origin ?? "coordinator",
  updatedAt: entry.updatedAt,
  updatedByThreadId: entry.updatedByThreadId ?? null,
});

const toMaestroEntry = (entry: MaestroMemoryEntry): ConsolidationEntry => ({
  key: entry.key,
  text: entry.text,
  kind: entry.kind,
  origin: null,
  updatedAt: entry.updatedAt,
  updatedByThreadId: null,
});

export class MemoryConsolidation extends Context.Service<
  MemoryConsolidation,
  {
    readonly runForSuite: (input: {
      readonly suiteId: SuiteId;
      readonly localDate: string;
      readonly settings: DailyRolloverServerSettings;
      readonly nowIso: string;
    }) => Effect.Effect<MemoryConsolidationRunSummary | null, ConsolidationFailure>;
    readonly runForMaestro: (input: {
      readonly localDate: string;
      readonly settings: DailyRolloverServerSettings;
      readonly nowIso: string;
    }) => Effect.Effect<MemoryConsolidationRunSummary | null, ConsolidationFailure>;
    /** Runs today's consolidation for one scope with the current settings; an existing run for today is returned as it stands. */
    readonly runNow: (input: {
      readonly scope: MemoryConsolidationScope;
    }) => Effect.Effect<MemoryConsolidationRunSummary | null, ConsolidationFailure>;
    readonly applyLosslessSet: (input: {
      readonly runId: string;
    }) => Effect.Effect<
      { readonly applied: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
      ConsolidationFailure
    >;
    readonly undoRun: (input: {
      readonly runId: string;
    }) => Effect.Effect<
      { readonly restored: ReadonlyArray<string>; readonly skipped: ReadonlyArray<string> },
      ConsolidationFailure
    >;
    readonly approveProposal: (input: {
      readonly proposalId: string;
    }) => Effect.Effect<MemoryProposal, ConsolidationFailure>;
    readonly dismissProposal: (input: {
      readonly proposalId: string;
    }) => Effect.Effect<MemoryProposal, ConsolidationFailure>;
    readonly approveAllProposals: (input: {
      readonly runId: string;
    }) => Effect.Effect<
      { readonly approved: ReadonlyArray<string>; readonly stale: ReadonlyArray<string> },
      ConsolidationFailure
    >;
    readonly listRuns: (
      scope: MemoryConsolidationScope,
    ) => Effect.Effect<ReadonlyArray<MemoryConsolidationRunSummary>, ConsolidationFailure>;
    readonly getRun: (
      runId: string,
    ) => Effect.Effect<MemoryConsolidationRunDetail | null, ConsolidationFailure>;
    readonly listProposals: (
      runId: string,
    ) => Effect.Effect<ReadonlyArray<MemoryProposal>, ConsolidationFailure>;
    readonly listJournal: (
      scope: MemoryConsolidationScope,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<MemoryArchiveEntry>, ConsolidationFailure>;
    readonly eraseJournalEntry: (
      archiveId: string,
    ) => Effect.Effect<{ readonly erased: boolean }, ConsolidationFailure>;
  }
>()("kcode/consolidation/MemoryConsolidation") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const suites = yield* SuiteService.SuiteService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const maestroMemory = yield* MaestroMemory;
  const maestroConsolidation = yield* MaestroConsolidation;
  const settingsService = yield* ServerSettings.ServerSettingsService;

  const currentIso = Effect.map(DateTime.now, DateTime.formatIso);

  const scopeIdOf = (scope: MemoryConsolidationScope): string =>
    scope.kind === "suite" ? String(suiteScopeId(scope.suiteId)) : MAESTRO_SCOPE;

  const runScopeOf = Effect.fnUntraced(function* (runId: string) {
    const rows = yield* sql<{ readonly suiteId: string | null }>`
      SELECT suite_id AS "suiteId" FROM memory_consolidation_runs WHERE run_id = ${runId}
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new SuiteService.SuiteInputError({
        reason: `No consolidation run "${runId}" is stored.`,
      });
    }
    return row.suiteId === null
      ? ({ kind: "maestro" } as const)
      : ({ kind: "suite", suiteId: SuiteIdSchema.make(row.suiteId) } as const);
  });

  const proposalScopeOf = Effect.fnUntraced(function* (proposalId: string) {
    const rows = yield* sql<{ readonly suiteId: string | null }>`
      SELECT suite_id AS "suiteId" FROM memory_proposals WHERE proposal_id = ${proposalId}
    `;
    const row = rows[0];
    if (row === undefined) {
      return yield* new SuiteService.SuiteInputError({
        reason: `No memory proposal "${proposalId}" is stored.`,
      });
    }
    return row.suiteId === null
      ? ({ kind: "maestro" } as const)
      : ({ kind: "suite", suiteId: SuiteIdSchema.make(row.suiteId) } as const);
  });

  const summaryOf = Effect.fnUntraced(function* (runId: string) {
    const rows = yield* sql<RunSummaryRow>`
      SELECT r.run_id AS "runId", r.scope_id AS "scopeId", r.suite_id AS "suiteId",
             r.local_date AS "localDate", r.mode, r.state, r.created_at AS "createdAt",
             r.applied_at AS "appliedAt", r.undone_at AS "undoneAt",
             ${sql.literal(APPLIED_COUNT_SQL)} AS "appliedCount",
             (SELECT COUNT(*) FROM memory_proposals p
              WHERE p.run_id = r.run_id AND p.state = 'pending') AS "proposalCount",
             COALESCE(json_array_length(r.dropped_json), 0) AS "droppedCount",
             r.chars_before AS "charsBefore", r.chars_after AS "charsAfter", r.reason
      FROM memory_consolidation_runs r
      WHERE r.run_id = ${runId}
    `;
    return decodeRunSummaries(rows)[0] ?? null;
  });

  const latestRunOf = Effect.fnUntraced(function* (scopeId: string) {
    const rows = yield* sql<LatestRunRow>`
      SELECT created_at AS "createdAt", stamp_before AS "stampBefore",
             stamp_after AS "stampAfter"
      FROM memory_consolidation_runs
      WHERE scope_id = ${scopeId}
      ORDER BY created_at DESC, run_id DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const runExists = Effect.fnUntraced(function* (scopeId: string, localDate: string) {
    const rows = yield* sql<{ readonly runId: string }>`
      SELECT run_id AS "runId" FROM memory_consolidation_runs
      WHERE scope_id = ${scopeId} AND local_date = ${localDate}
      LIMIT 1
    `;
    return rows[0] !== undefined;
  });

  const existingSummaryOf = Effect.fnUntraced(function* (scopeId: string, localDate: string) {
    const rows = yield* sql<{ readonly runId: string }>`
      SELECT run_id AS "runId" FROM memory_consolidation_runs
      WHERE scope_id = ${scopeId} AND local_date = ${localDate}
      LIMIT 1
    `;
    const row = rows[0];
    return row === undefined ? null : yield* summaryOf(row.runId);
  });

  const deadThreadIdsOf = Effect.fnUntraced(function* (
    entries: ReadonlyArray<{ readonly text: string }>,
  ) {
    const mentioned = new Set<string>();
    for (const entry of entries) {
      for (const id of mentionedThreadIds(entry.text)) mentioned.add(id);
    }
    const dead = new Set<string>();
    for (const id of mentioned) {
      const thread = yield* projections
        .findThread(ThreadId.make(id))
        .pipe(Effect.orElseSucceed(() => null));
      if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) dead.add(id);
    }
    return dead;
  });

  const cwdOf = Effect.fnUntraced(function* (threadId: string, worktreePath: string | null) {
    if (worktreePath !== null) return worktreePath;
    const thread = yield* projections
      .getThreadProjection(threadId as never)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null) return NodeOS.homedir();
    const project = yield* projects
      .get(thread.thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.match(project, {
      onNone: () => NodeOS.homedir(),
      onSome: (value) => value.workspaceRoot,
    });
  });

  interface GeneratedPlan {
    readonly modelOps: ReadonlyArray<ConsolidationOp>;
    readonly notes: ReadonlyArray<string>;
    readonly rejected: number;
    readonly reason: string | null;
    readonly model: ModelSelection | null;
  }

  const emptyPlan: GeneratedPlan = {
    modelOps: [],
    notes: [],
    rejected: 0,
    reason: null,
    model: null,
  };

  const generatePlanOps = Effect.fnUntraced(function* (input: {
    readonly entries: ReadonlyArray<ConsolidationEntry>;
    readonly scopeLabel: string;
    readonly scopeKind: ConsolidationScopeKind;
    readonly artifacts: ReadonlyArray<ConsolidationArtifactInfo>;
    readonly usedChars: number;
    readonly prePassOps: ReadonlyArray<ConsolidationOp>;
    readonly nowMs: number;
    readonly selection: ModelSelection | undefined;
    readonly settings: DailyRolloverServerSettings;
    readonly cwd: string;
  }): Effect.fn.Return<GeneratedPlan, never, never> {
    if (input.selection === undefined) {
      return { ...emptyPlan, reason: "No model is available for memory consolidation." };
    }
    const providerList =
      input.settings.modelSelection === null
        ? yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []))
        : [];
    if (implicitModelIsUnsupported(input.settings, input.selection, providerList)) {
      return { ...emptyPlan, reason: "No model is available for memory consolidation." };
    }
    const model = input.selection;
    const prompt = consolidationPrompt({
      scopeLabel: input.scopeLabel,
      scopeKind: input.scopeKind,
      entries: input.entries,
      artifacts: input.artifacts,
      budgetChars: MEMORY_BRIEF_BUDGET_CHARS,
      usedChars: input.usedChars,
      prePassOps: input.prePassOps,
      now: input.nowMs,
    });
    const generated = yield* textGeneration
      .generateAdvice({ cwd: input.cwd, prompt, modelSelection: model })
      .pipe(
        Effect.timeout(GENERATION_TIMEOUT),
        Effect.map((result) => ({ ok: true as const, text: result.advice })),
        Effect.catchTags({
          TextGenerationError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call failed." }),
          TimeoutError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call timed out." }),
        }),
      );
    if (!generated.ok) {
      return { ...emptyPlan, model, reason: generated.problem };
    }
    const parsed = parsePlan(generated.text);
    if (!parsed.ok) {
      return { ...emptyPlan, model, reason: parsed.problem };
    }
    return {
      modelOps: parsed.plan.ops,
      notes: parsed.plan.notes,
      rejected: parsed.plan.rejected.length,
      reason: null,
      model,
    };
  });

  const briefEntriesOf = (entries: ReadonlyArray<ConsolidationEntry>) =>
    entries.map((entry) => ({
      key: entry.key,
      text: entry.text,
      kind: entry.kind,
      updatedAt: entry.updatedAt,
      ...(entry.origin === null ? {} : { origin: entry.origin }),
    }));

  const newestMaestroConversation = Effect.fnUntraced(function* () {
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })
      .pipe(Effect.orElseSucceed(() => null));
    if (snapshot === null) return null;
    return (
      snapshot.threads
        .filter(
          (thread) =>
            thread.lineage.relationshipToParent !== "subagent" &&
            thread.archivedAt === null &&
            thread.deletedAt === null,
        )
        .reduce<(typeof snapshot.threads)[number] | null>(
          (latest, thread) =>
            latest === null ||
            DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
              ? thread
              : latest,
          null,
        ) ?? null
    );
  });

  const runForSuite = Effect.fn("MemoryConsolidation.runForSuite")(function* (
    input: Parameters<MemoryConsolidation["Service"]["runForSuite"]>[0],
  ) {
    if (!input.settings.enabled) return null;
    const mode = input.settings.consolidation;
    if (mode === "off") return null;

    const scope = suiteScopeId(input.suiteId);
    const scopeId = String(scope);

    const suite = yield* suites.get(input.suiteId).pipe(Effect.orElseSucceed(() => null));
    if (suite === null || suite.archivedAt !== null || suite.autonomy.paused) return null;

    const writable = yield* controlPlane
      .assertWritable(scope)
      .pipe(Effect.as(true), Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }));
    if (!writable) return null;
    const lease = yield* controlPlane.get(scope);
    const leaseActive = Option.match(lease, {
      onNone: () => true,
      onSome: (value) => value.state === "active",
    });
    if (!leaseActive) return null;
    const epoch = Option.match(lease, { onNone: () => 0, onSome: (value) => value.epoch });

    const nowMs = Date.parse(input.nowIso);

    yield* sql`
      DELETE FROM memory_consolidation_runs
      WHERE scope_id = ${scopeId}
        AND created_at < ${DateTime.formatIso(DateTime.makeUnsafe(nowMs - RETENTION_MS))}
    `;

    if (yield* runExists(scopeId, input.localDate)) return null;

    const entries = yield* suites.readMemories({ suiteId: input.suiteId });
    const snapshotJson = encodeSnapshot(entries);
    const entriesInPlan = entries.map(toEntry);
    const charsBefore = entries.reduce((total, entry) => total + entry.text.length, 0);
    const stamp = memoryStamp(entriesInPlan);
    const lastRun = yield* latestRunOf(scopeId);

    const deadThreadIds = yield* deadThreadIdsOf(entriesInPlan);
    const prePassOps = prePass({ entries: entriesInPlan, deadThreadIds, now: nowMs });

    const stampChanged = stamp !== (lastRun?.stampAfter ?? lastRun?.stampBefore);
    const briefWouldOmit = buildMemoryBrief(briefEntriesOf(entriesInPlan)).omitted > 0;
    const writesSinceLastRun =
      lastRun === null
        ? entries.length
        : entries.filter((entry) => Date.parse(entry.updatedAt) > Date.parse(lastRun.createdAt))
            .length;
    const modelNeeded = needsModelPass({
      stampChanged,
      briefWouldOmit,
      usedChars: charsBefore,
      budgetChars: MEMORY_BRIEF_BUDGET_CHARS,
      writesSinceLastRun,
    });

    let generatedPlan = emptyPlan;
    if (modelNeeded) {
      const records = yield* projections
        .getThreadProjection(suite.coordinatorThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      const chatLatestRun = records === null ? null : newestRunOf(records.runs);
      const selection = configuredOrChatModelSelection(input.settings, chatLatestRun);
      const artifacts = yield* suites.listArtifacts(input.suiteId);
      const cwd =
        records === null
          ? NodeOS.homedir()
          : yield* cwdOf(suite.coordinatorThreadId, records.thread.worktreePath);
      generatedPlan = yield* generatePlanOps({
        entries: entriesInPlan,
        scopeLabel: suite.title,
        scopeKind: "suite",
        artifacts: artifacts.map((artifact) => ({ name: artifact.name, chars: artifact.size })),
        usedChars: charsBefore,
        prePassOps,
        nowMs,
        selection,
        settings: input.settings,
        cwd,
      });
    }
    const { modelOps, notes, rejected, reason, model } = generatedPlan;

    const dismissedFingerprints = yield* suites.dismissedFingerprints(scope, input.nowIso);
    const verified = verifyPlan({
      entries: entriesInPlan,
      ops: [...prePassOps, ...modelOps],
      scopeKind: "suite",
      mode,
      now: nowMs,
      dismissedFingerprints,
      deadThreadIds,
    });

    const proposalIds: Array<string> = [];
    // oxlint-disable-next-line effecttsgo/for-loop-push-to-for-each -- This KCode loop predates the rule and stays sequential as written.
    for (const _proposal of verified.proposals) proposalIds.push(yield* randomUuidV4);
    const storedProposals = verified.proposals.map((proposal, index) => ({
      proposalId: proposalIds[index]!,
      op: proposal.op,
      sources: [...proposal.sources],
      fingerprint: proposal.fingerprint,
    }));
    const planJson = encodePlan({
      lossless: verified.lossless.map((lossless: VerifiedOp) => ({
        op: lossless.op,
        sources: [...lossless.sources],
      })),
      proposals: storedProposals,
      notes: [...notes],
      rejected,
    });
    const droppedJson = encodeDropped(verified.dropped);
    const state =
      verified.lossless.length === 0 && storedProposals.length === 0 ? "noop" : "planned";
    const runId = yield* randomUuidV4;

    const commit = sql
      .withTransaction(
        Effect.gen(function* () {
          const stillWritable = yield* controlPlane
            .assertWritable(scope)
            .pipe(
              Effect.as(true),
              Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
            );
          if (!stillWritable) return "not_owned" as const;
          const currentLease = yield* controlPlane.get(scope);
          const unchanged = Option.match(currentLease, {
            onNone: () => epoch === 0,
            onSome: (value) => value.epoch === epoch && value.state === "active",
          });
          if (!unchanged) return "not_owned" as const;
          if (yield* runExists(scopeId, input.localDate)) return "exists" as const;

          yield* sql`
          INSERT INTO memory_consolidation_runs (
            run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
            snapshot_json, plan_json, dropped_json, chars_before, model_json, reason, created_at
          ) VALUES (
            ${runId}, ${scopeId}, ${input.suiteId}, ${input.localDate}, ${mode}, ${state},
            ${epoch}, ${stamp}, ${snapshotJson}, ${planJson}, ${droppedJson}, ${charsBefore},
            ${model === null ? null : encodeModel(model)}, ${reason}, ${input.nowIso}
          )
        `;
          for (const proposal of storedProposals) {
            yield* sql`
            INSERT INTO memory_proposals (
              proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint,
              state, created_at
            ) VALUES (
              ${proposal.proposalId}, ${scopeId}, ${input.suiteId}, ${runId},
              ${encodeOp(proposal.op)}, ${encodeSources(proposal.sources)},
              ${proposal.fingerprint}, 'pending', ${input.nowIso}
            )
          `;
          }
          return "inserted" as const;
        }),
      )
      .pipe(
        Effect.catchReason("SqlError", "UniqueViolation", () => Effect.succeed("exists" as const)),
      );

    const outcome = yield* controlPlane.withGate(scope, "shared")(commit);
    if (outcome !== "inserted") return null;

    if (mode === "auto" && verified.lossless.length > 0) {
      yield* suites
        .applyConsolidation({
          suiteId: input.suiteId,
          runId,
          epoch,
          ops: verified.lossless,
          appliedAt: input.nowIso,
        })
        .pipe(
          Effect.catchTags({
            SuiteConsolidationError: (error) =>
              Effect.logWarning("MemoryConsolidation.apply-refused", { runId, error }),
            SuiteReadOnlyError: (error) =>
              Effect.logWarning("MemoryConsolidation.apply-read-only", { runId, error }),
          }),
        );
    }

    return yield* summaryOf(runId);
  });

  const runForMaestro = Effect.fn("MemoryConsolidation.runForMaestro")(function* (
    input: Parameters<MemoryConsolidation["Service"]["runForMaestro"]>[0],
  ) {
    if (!input.settings.enabled) return null;
    const mode = input.settings.consolidation;
    if (mode === "off") return null;

    const scopeId = MAESTRO_SCOPE;
    // Maestro is local-only until sync Phase 1b, so it runs with no lease.
    const epoch = 0;
    const nowMs = Date.parse(input.nowIso);

    yield* sql`
      DELETE FROM memory_consolidation_runs
      WHERE scope_id = ${scopeId}
        AND created_at < ${DateTime.formatIso(DateTime.makeUnsafe(nowMs - RETENTION_MS))}
    `;

    if (yield* runExists(scopeId, input.localDate)) return null;

    const entries = yield* maestroMemory.read();
    const snapshotJson = encodeMaestroSnapshot(entries);
    const entriesInPlan = entries.map(toMaestroEntry);
    const charsBefore = entries.reduce((total, entry) => total + entry.text.length, 0);
    const stamp = memoryStamp(entriesInPlan);
    const lastRun = yield* latestRunOf(scopeId);

    const deadThreadIds = yield* deadThreadIdsOf(entriesInPlan);
    const prePassOps = prePass({ entries: entriesInPlan, deadThreadIds, now: nowMs });

    const stampChanged = stamp !== (lastRun?.stampAfter ?? lastRun?.stampBefore);
    const briefWouldOmit = buildMemoryBrief(briefEntriesOf(entriesInPlan)).omitted > 0;
    const writesSinceLastRun =
      lastRun === null
        ? entries.length
        : entries.filter((entry) => Date.parse(entry.updatedAt) > Date.parse(lastRun.createdAt))
            .length;
    const modelNeeded = needsModelPass({
      stampChanged,
      briefWouldOmit,
      usedChars: charsBefore,
      budgetChars: MEMORY_BRIEF_BUDGET_CHARS,
      writesSinceLastRun,
    });

    let generatedPlan = emptyPlan;
    if (modelNeeded) {
      const conversation = yield* newestMaestroConversation();
      generatedPlan = yield* generatePlanOps({
        entries: entriesInPlan,
        scopeLabel: "Maestro",
        scopeKind: "maestro",
        artifacts: [],
        usedChars: charsBefore,
        prePassOps,
        nowMs,
        selection: input.settings.modelSelection ?? conversation?.modelSelection,
        settings: input.settings,
        cwd: conversation?.worktreePath ?? NodeOS.homedir(),
      });
    }
    const { modelOps, notes, rejected, reason, model } = generatedPlan;

    const dismissedFingerprints = yield* suites.dismissedFingerprints(
      ControlPlaneScopeId.make(MAESTRO_SCOPE),
      input.nowIso,
    );
    const verified = verifyPlan({
      entries: entriesInPlan,
      ops: [...prePassOps, ...modelOps],
      scopeKind: "maestro",
      mode,
      now: nowMs,
      dismissedFingerprints,
      deadThreadIds,
    });

    const proposalIds: Array<string> = [];
    // oxlint-disable-next-line effecttsgo/for-loop-push-to-for-each -- This KCode loop predates the rule and stays sequential as written.
    for (const _proposal of verified.proposals) proposalIds.push(yield* randomUuidV4);
    const storedProposals = verified.proposals.map((proposal, index) => ({
      proposalId: proposalIds[index]!,
      op: proposal.op,
      sources: [...proposal.sources],
      fingerprint: proposal.fingerprint,
    }));
    const planJson = encodePlan({
      lossless: verified.lossless.map((lossless: VerifiedOp) => ({
        op: lossless.op,
        sources: [...lossless.sources],
      })),
      proposals: storedProposals,
      notes: [...notes],
      rejected,
    });
    const droppedJson = encodeDropped(verified.dropped);
    const state =
      verified.lossless.length === 0 && storedProposals.length === 0 ? "noop" : "planned";
    const runId = yield* randomUuidV4;

    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (yield* runExists(scopeId, input.localDate)) return "exists" as const;

          yield* sql`
            INSERT INTO memory_consolidation_runs (
              run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
              snapshot_json, plan_json, dropped_json, chars_before, model_json, reason, created_at
            ) VALUES (
              ${runId}, ${scopeId}, NULL, ${input.localDate}, ${mode}, ${state},
              ${epoch}, ${stamp}, ${snapshotJson}, ${planJson}, ${droppedJson}, ${charsBefore},
              ${model === null ? null : encodeModel(model)}, ${reason}, ${input.nowIso}
            )
          `;
          for (const proposal of storedProposals) {
            yield* sql`
              INSERT INTO memory_proposals (
                proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint,
                state, created_at
              ) VALUES (
                ${proposal.proposalId}, ${scopeId}, NULL, ${runId},
                ${encodeOp(proposal.op)}, ${encodeSources(proposal.sources)},
                ${proposal.fingerprint}, 'pending', ${input.nowIso}
              )
            `;
          }
          return "inserted" as const;
        }),
      )
      .pipe(
        Effect.catchReason("SqlError", "UniqueViolation", () => Effect.succeed("exists" as const)),
      );
    if (outcome !== "inserted") return null;

    if (mode === "auto" && verified.lossless.length > 0) {
      yield* maestroConsolidation
        .apply({ runId, ops: verified.lossless, appliedAt: input.nowIso })
        .pipe(
          Effect.catchTags({
            MaestroConsolidationError: (error) =>
              Effect.logWarning("MemoryConsolidation.maestro-apply-refused", { runId, error }),
            MaestroMemoryStoreError: (error) =>
              Effect.logWarning("MemoryConsolidation.maestro-apply-failed", { runId, error }),
          }),
        );
    }

    return yield* summaryOf(runId);
  });

  const runNow = Effect.fn("MemoryConsolidation.runNow")(function* (
    input: Parameters<MemoryConsolidation["Service"]["runNow"]>[0],
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchTags({
        ServerSettingsError: (error) =>
          Effect.logWarning("MemoryConsolidation.settings-failed", { error }).pipe(Effect.as(null)),
      }),
    );
    if (settings === null) return null;
    const daily = settings.dailyRollover;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const localDate = localDateOf(nowMs, daily.time, daily.timeZone);
    const scopeId = scopeIdOf(input.scope);
    const existing = yield* existingSummaryOf(scopeId, localDate);
    if (existing !== null) return existing;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const run =
      input.scope.kind === "suite"
        ? yield* runForSuite({ suiteId: input.scope.suiteId, localDate, settings: daily, nowIso })
        : yield* runForMaestro({ localDate, settings: daily, nowIso });
    if (run !== null) return run;
    // A concurrent pass may have stored today's run while this one was deciding.
    return yield* existingSummaryOf(scopeId, localDate);
  });

  const applyLosslessSet = Effect.fn("MemoryConsolidation.applyLosslessSet")(function* (
    input: Parameters<MemoryConsolidation["Service"]["applyLosslessSet"]>[0],
  ) {
    const target = yield* runScopeOf(input.runId);
    const rows = yield* sql<{ readonly state: string; readonly planJson: string | null }>`
      SELECT state, plan_json AS "planJson" FROM memory_consolidation_runs
      WHERE run_id = ${input.runId}
    `;
    const row = rows[0];
    if (row === undefined || row.state !== "planned" || row.planJson === null) {
      return { applied: [], skipped: [] };
    }
    const plan = decodePlan(row.planJson);
    if (Option.isNone(plan)) return { applied: [], skipped: [] };
    const appliedAt = yield* currentIso;
    if (target.kind === "maestro") {
      return yield* maestroConsolidation.apply({
        runId: input.runId,
        ops: plan.value.lossless,
        appliedAt,
      });
    }
    const lease = yield* controlPlane.get(suiteScopeId(target.suiteId));
    const epoch = Option.match(lease, { onNone: () => 0, onSome: (value) => value.epoch });
    return yield* suites.applyConsolidation({
      suiteId: target.suiteId,
      runId: input.runId,
      epoch,
      ops: plan.value.lossless,
      appliedAt,
    });
  });

  const undoRun = Effect.fn("MemoryConsolidation.undoRun")(function* (
    input: Parameters<MemoryConsolidation["Service"]["undoRun"]>[0],
  ) {
    const target = yield* runScopeOf(input.runId);
    return target.kind === "maestro"
      ? yield* maestroConsolidation.undo({ runId: input.runId })
      : yield* suites.undoConsolidation({ suiteId: target.suiteId, runId: input.runId });
  });

  const approveProposal = Effect.fn("MemoryConsolidation.approveProposal")(function* (
    input: Parameters<MemoryConsolidation["Service"]["approveProposal"]>[0],
  ) {
    const target = yield* proposalScopeOf(input.proposalId);
    return target.kind === "maestro"
      ? yield* maestroConsolidation.approveProposal({ proposalId: input.proposalId })
      : yield* suites.approveMemoryProposal({
          suiteId: target.suiteId,
          proposalId: input.proposalId,
        });
  });

  const dismissProposal = Effect.fn("MemoryConsolidation.dismissProposal")(function* (
    input: Parameters<MemoryConsolidation["Service"]["dismissProposal"]>[0],
  ) {
    const target = yield* proposalScopeOf(input.proposalId);
    return target.kind === "maestro"
      ? yield* maestroConsolidation.dismissProposal({ proposalId: input.proposalId })
      : yield* suites.dismissMemoryProposal({
          suiteId: target.suiteId,
          proposalId: input.proposalId,
        });
  });

  const approveAllProposals = Effect.fn("MemoryConsolidation.approveAllProposals")(function* (
    input: Parameters<MemoryConsolidation["Service"]["approveAllProposals"]>[0],
  ) {
    const target = yield* runScopeOf(input.runId);
    const rows = yield* sql<{ readonly proposalId: string }>`
      SELECT proposal_id AS "proposalId" FROM memory_proposals
      WHERE run_id = ${input.runId} AND state = 'pending'
      ORDER BY created_at, proposal_id
    `;
    const approved: Array<string> = [];
    const stale: Array<string> = [];
    for (const row of rows) {
      const proposal =
        target.kind === "maestro"
          ? yield* maestroConsolidation.approveProposal({ proposalId: row.proposalId })
          : yield* suites.approveMemoryProposal({
              suiteId: target.suiteId,
              proposalId: row.proposalId,
            });
      if (proposal.state === "approved") approved.push(row.proposalId);
      else if (proposal.state === "stale") stale.push(row.proposalId);
    }
    return { approved, stale };
  });

  const listRuns = Effect.fn("MemoryConsolidation.listRuns")(function* (
    scope: MemoryConsolidationScope,
  ) {
    const scopeId = scopeIdOf(scope);
    const rows = yield* sql<RunSummaryRow>`
      SELECT r.run_id AS "runId", r.scope_id AS "scopeId", r.suite_id AS "suiteId",
             r.local_date AS "localDate", r.mode, r.state, r.created_at AS "createdAt",
             r.applied_at AS "appliedAt", r.undone_at AS "undoneAt",
             ${sql.literal(APPLIED_COUNT_SQL)} AS "appliedCount",
             (SELECT COUNT(*) FROM memory_proposals p
              WHERE p.run_id = r.run_id AND p.state = 'pending') AS "proposalCount",
             COALESCE(json_array_length(r.dropped_json), 0) AS "droppedCount",
             r.chars_before AS "charsBefore", r.chars_after AS "charsAfter", r.reason
      FROM memory_consolidation_runs r
      WHERE r.scope_id = ${scopeId}
      ORDER BY r.created_at DESC, r.run_id DESC
      LIMIT ${MAX_RUN_LIST}
    `;
    return decodeRunSummaries(rows);
  });

  const getRun = Effect.fn("MemoryConsolidation.getRun")(function* (runId: string) {
    const rows = yield* sql<RunDetailRow>`
      SELECT r.run_id AS "runId", r.scope_id AS "scopeId", r.suite_id AS "suiteId",
             r.local_date AS "localDate", r.mode, r.state, r.created_at AS "createdAt",
             r.applied_at AS "appliedAt", r.undone_at AS "undoneAt",
             ${sql.literal(APPLIED_COUNT_SQL)} AS "appliedCount",
             (SELECT COUNT(*) FROM memory_proposals p
              WHERE p.run_id = r.run_id AND p.state = 'pending') AS "proposalCount",
             COALESCE(json_array_length(r.dropped_json), 0) AS "droppedCount",
             r.chars_before AS "charsBefore", r.chars_after AS "charsAfter", r.reason,
             r.plan_json AS "planJson", r.applied_json AS "appliedJson",
             r.dropped_json AS "droppedJson"
      FROM memory_consolidation_runs r
      WHERE r.run_id = ${runId}
    `;
    const row = rows[0];
    if (row === undefined) return null;
    const summary = decodeRunSummaries([row])[0]!;
    const applied =
      row.appliedJson === null
        ? []
        : row.suiteId === null
          ? Option.match(decodeMaestroAppliedOps(row.appliedJson), {
              onNone: () => [],
              onSome: (record) => [...record.ops],
            })
          : Option.getOrElse(decodeApplied(row.appliedJson), () => []);
    const dropped =
      row.droppedJson === null ? [] : Option.getOrElse(decodeDropped(row.droppedJson), () => []);
    const plan = row.planJson === null ? Option.none() : decodePlan(row.planJson);
    const planNotes = Option.match(plan, {
      onNone: () => [],
      onSome: (value) => [...value.notes],
    });
    const lossless = Option.match(plan, {
      onNone: () => [],
      onSome: (value) =>
        value.lossless.map((entry) => ({ op: entry.op, sources: [...entry.sources] })),
    });
    return {
      ...summary,
      applied: [...applied],
      dropped: [...dropped],
      planNotes,
      lossless,
    } satisfies MemoryConsolidationRunDetail;
  });

  const listProposals = Effect.fn("MemoryConsolidation.listProposals")(function* (runId: string) {
    const rows = yield* sql<{
      readonly proposalId: string;
      readonly runId: string;
      readonly opJson: string;
      readonly sourcesJson: string;
      readonly state: string;
      readonly createdAt: string;
      readonly resolvedAt: string | null;
    }>`
      SELECT proposal_id AS "proposalId", run_id AS "runId", op_json AS "opJson",
             sources_json AS "sourcesJson", state, created_at AS "createdAt",
             resolved_at AS "resolvedAt"
      FROM memory_proposals
      WHERE run_id = ${runId}
      ORDER BY created_at, proposal_id
    `;
    const proposals: Array<MemoryProposal> = [];
    for (const row of decodeProposalRows(rows)) {
      const op = Option.getOrNull(decodeOp(row.opJson));
      const sources = Option.getOrNull(decodeSources(row.sourcesJson));
      if (op === null || sources === null) continue;
      proposals.push({
        proposalId: row.proposalId,
        runId: row.runId,
        op,
        sources,
        state: row.state as MemoryProposalState,
        createdAt: row.createdAt,
        resolvedAt: row.resolvedAt,
      });
    }
    return proposals;
  });

  const listJournal = Effect.fn("MemoryConsolidation.listJournal")(function* (
    scope: MemoryConsolidationScope,
    limit: number,
  ) {
    const scopeId = scopeIdOf(scope);
    const rows = yield* sql<{
      readonly archiveId: string;
      readonly scopeId: string;
      readonly key: string;
      readonly text: string;
      readonly kind: string;
      readonly origin: string | null;
      readonly updatedAt: string;
      readonly reason: string;
      readonly replacedBy: string | null;
      readonly archivedAt: string;
      readonly runId: string;
    }>`
      SELECT archive_id AS "archiveId", scope_id AS "scopeId", key, text, kind, origin,
             updated_at AS "updatedAt", reason, replaced_by AS "replacedBy",
             archived_at AS "archivedAt", run_id AS "runId"
      FROM memory_archive
      WHERE scope_id = ${scopeId}
      ORDER BY archived_at DESC, archive_id DESC
      LIMIT ${limit}
    `;
    return decodeArchiveRows(rows);
  });

  const eraseJournalEntry = Effect.fn("MemoryConsolidation.eraseJournalEntry")(function* (
    archiveId: string,
  ) {
    const deleted = yield* sql<{ readonly archiveId: string }>`
        DELETE FROM memory_archive WHERE archive_id = ${archiveId}
        RETURNING archive_id AS "archiveId"
      `;
    return { erased: deleted.length > 0 };
  });

  return MemoryConsolidation.of({
    runForSuite,
    runForMaestro,
    runNow,
    applyLosslessSet,
    undoRun,
    approveProposal,
    dismissProposal,
    approveAllProposals,
    listRuns,
    getRun,
    listProposals,
    listJournal,
    eraseJournalEntry,
  });
});

/** Provided by the server runtime next to DailyRollover; the rollover pass drives it. */
export const layer = Layer.effect(MemoryConsolidation, make);
