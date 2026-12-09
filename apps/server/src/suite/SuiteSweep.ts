import {
  CommandId,
  type EnvironmentId,
  MessageId,
  ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type Suite,
  suiteScopeId,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import { modelSelectionsEqual } from "@kcode/shared/model";
import { SUITE_WAKE_MESSAGE_ID_PREFIX } from "@kcode/shared/suiteWakeMessage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import * as SuiteService from "./SuiteService.ts";
import {
  SUITE_TURN_OUTCOME_SCHEMA,
  SWEEP_DAY_MS,
  commitmentConditions,
  encodeJsonValue,
  encodeStringList,
  isoAt,
  decodeTurnOutcome,
  isInQuietHours,
  needsYouDrafts,
  pullRequestPrefix,
  shouldNotify,
  threadConditions,
  wakeBlocker,
  wakeMessage,
  type NeedsYouDraft,
  type SweepThread,
} from "./sweep.ts";

/** The scheduler ticks every 5 s; a Suite's conditions do not need a faster pass than this. */
const SUITE_SWEEP_INTERVAL_MS = 30_000;
/** A wake's run is among the chat's newest runs. */
const WAKE_RUN_LOOKBACK = 20;
const MAX_WAKE_REASONS = 20;
const WAKE_RETRY_MAX_MS = 60 * 60_000;

const CONDITION_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** A wake whose run never appeared is over; nothing will report an outcome for it. */
const TURN_START_GRACE_MS = 6 * 60 * 60_000;

const TERMINAL_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

const decodeModelSelectionJson = Schema.decodeUnknownOption(Schema.fromJsonString(ModelSelection));

export interface SuiteSweepShape {
  /** One full pass over every Suite that is not archived. */
  readonly sweep: Effect.Effect<void>;
}

export class SuiteSweep extends Context.Service<SuiteSweep, SuiteSweepShape>()(
  "kcode/suite/SuiteSweep",
) {}

interface ConditionRow {
  readonly conditionKey: string;
  readonly kind: string;
  readonly label: string;
  readonly firstSeenAt: string;
  readonly wokenAt: string | null;
  readonly resolvedAt: string | null;
}

interface OutstandingTurnRow {
  readonly turnId: string;
  readonly messageId: string;
  readonly dispatchedAt: string;
  readonly restoreModelSelectionJson: string | null;
}

interface NeedsYouRow {
  readonly itemId: string;
  readonly kind: string;
  readonly notifiedAt: string | null;
}

interface NeedsUserTurnRow {
  readonly turnId: string;
  readonly summary: string | null;
  readonly recordedAt: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const suites = yield* SuiteService.SuiteService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const controlPlane = yield* ControlPlane.ControlPlane;

  const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
  const firstPass = yield* Ref.make(true);
  const lastPassMs = yield* Ref.make(0);
  const wakeRetries = yield* Ref.make(
    new Map<string, { readonly failures: number; readonly retryAtMs: number }>(),
  );

  /**
   * Background work belongs to the machine that owns the Suite: a standby copy is never woken and
   * never writes. A Suite with no lease row has never moved, so it is this machine's.
   */
  const leaseAllows = (suiteId: Suite["id"]) =>
    controlPlane.assertWritable(suiteScopeId(suiteId)).pipe(
      Effect.as(true),
      Effect.catchTags({
        ControlPlaneError: (error) =>
          Effect.logDebug("SuiteSweep.skipping a Suite this machine does not own", {
            suiteId,
            ownerEnvironmentId: error.ownerEnvironmentId ?? null,
          }).pipe(Effect.as(false)),
      }),
    );

  const loadConditions = Effect.fnUntraced(function* (suiteId: Suite["id"]) {
    return yield* sql<ConditionRow>`
      SELECT condition_key AS "conditionKey", kind, label,
             first_seen_at AS "firstSeenAt", woken_at AS "wokenAt", resolved_at AS "resolvedAt"
      FROM suite_wake_conditions
      WHERE suite_id = ${suiteId}
      ORDER BY rowid
    `;
  });

  const loadNeedsYou = Effect.fnUntraced(function* (suiteId: Suite["id"]) {
    return yield* sql<NeedsYouRow>`
      SELECT item_id AS "itemId", kind, notified_at AS "notifiedAt"
      FROM suite_needs_you
      WHERE suite_id = ${suiteId}
      ORDER BY rowid
    `;
  });

  const loadThreads = Effect.fnUntraced(function* (
    suite: Suite,
    localEnvironmentId: EnvironmentId,
  ) {
    const threads: SweepThread[] = [];
    for (const member of suite.members) {
      if (member.environmentId !== localEnvironmentId) continue;
      const shell = yield* projections.getThreadShell(member.threadId);
      if (shell === null) continue;
      threads.push(toSweepThread(member, shell));
    }
    return threads;
  });

  const toSweepThread = (
    member: Suite["members"][number],
    shell: OrchestrationV2ThreadShell,
  ): SweepThread => ({
    environmentId: member.environmentId,
    threadId: member.threadId,
    title: shell.title,
    status: shell.status,
    activeRunId: shell.activeRunId,
    latestRunId: shell.latestRunId,
    lastProgressAt: DateTime.formatIso(shell.updatedAt),
    settled: shell.settledAt !== null || shell.settledOverride === "settled",
    pendingRequest:
      shell.pendingRuntimeRequest === null
        ? null
        : {
            id: shell.pendingRuntimeRequest.id,
            kind: shell.pendingRuntimeRequest.kind,
            createdAt: DateTime.formatIso(shell.pendingRuntimeRequest.createdAt),
          },
    pullRequests: (shell.pullRequests ?? []).map((link) => ({
      key: threadPullRequestKeyOf(link),
      state: link.snapshot?.state ?? "unknown",
    })),
  });

  const syncConditions = Effect.fnUntraced(function* (input: {
    readonly suiteId: Suite["id"];
    readonly conditions: ReturnType<typeof threadConditions>;
    readonly nowMs: number;
    readonly nowIso: string;
  }) {
    if (!(yield* leaseAllows(input.suiteId))) return;
    const existing = yield* loadConditions(input.suiteId);
    const knownPrefixes = new Set(existing.map((row) => pullRequestPrefix(row.conditionKey)));
    const currentKeys = new Set(input.conditions.map((condition) => condition.key));
    yield* Effect.gen(function* () {
      for (const condition of input.conditions) {
        const prefix = pullRequestPrefix(condition.key);
        // A pull request the Suite has never seen is a baseline, not a change worth a wake.
        const baseline = condition.kind === "pull_request" && !knownPrefixes.has(prefix);
        if (condition.kind === "pull_request") knownPrefixes.add(prefix);
        yield* sql`
          INSERT INTO suite_wake_conditions
            (suite_id, condition_key, kind, label, first_seen_at, last_seen_at, woken_at, resolved_at)
          VALUES (
            ${input.suiteId}, ${condition.key}, ${condition.kind}, ${condition.label},
            ${input.nowIso}, ${input.nowIso}, ${baseline ? input.nowIso : null}, NULL
          )
          ON CONFLICT (suite_id, condition_key) DO UPDATE SET
            last_seen_at = excluded.last_seen_at,
            label = excluded.label,
            resolved_at = NULL
        `;
      }
      for (const row of existing) {
        if (row.resolvedAt !== null || currentKeys.has(row.conditionKey)) continue;
        yield* sql`
          UPDATE suite_wake_conditions
          SET resolved_at = ${input.nowIso}
          WHERE suite_id = ${input.suiteId} AND condition_key = ${row.conditionKey}
        `;
      }
      yield* sql`
        DELETE FROM suite_wake_conditions
        WHERE suite_id = ${input.suiteId}
          AND resolved_at IS NOT NULL
          AND resolved_at < ${isoAt(input.nowMs - CONDITION_RETENTION_MS)}
      `;
    }).pipe(sql.withTransaction);
  });

  /**
   * Puts back the model the chat had before a background turn borrowed it. The user's own pick made
   * meanwhile wins, so a chat that moved on is left alone.
   */
  const restoreModelSelection = Effect.fnUntraced(function* (input: {
    readonly suite: Suite;
    readonly turnId: string;
    readonly restoreJson: string | null;
  }) {
    if (input.restoreJson === null) return;
    const restore = Option.getOrNull(decodeModelSelectionJson(input.restoreJson));
    if (restore === null) return;
    const background = input.suite.autonomy.backgroundModelSelection;
    if (background === null) return;
    const shell = yield* projections.getThreadShell(input.suite.coordinatorThreadId);
    if (shell === null || !modelSelectionsEqual(shell.modelSelection, background)) return;
    yield* orchestrator
      .dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`server:suite-wake-restore:${input.turnId}`),
        threadId: input.suite.coordinatorThreadId,
        modelSelection: restore,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("SuiteSweep.model-restore-failed", {
            suiteId: input.suite.id,
            turnId: input.turnId,
            cause,
          }),
        ),
      );
  });

  /** Writes the outcome the run reported, if its run has finished. */
  const recordOutstandingTurn = Effect.fnUntraced(function* (input: {
    readonly suite: Suite;
    readonly outstanding: OutstandingTurnRow;
    readonly nowMs: number;
    readonly nowIso: string;
  }) {
    if (!(yield* leaseAllows(input.suite.id))) return false;
    const { runs } = yield* projections.getThreadRecords(
      input.suite.coordinatorThreadId,
      ["runs"],
      {
        latestRunLimit: WAKE_RUN_LOOKBACK,
      },
    );
    const run = runs.find((candidate) => candidate.userMessageId === input.outstanding.messageId);
    const recorded =
      run === undefined
        ? input.nowMs - Date.parse(input.outstanding.dispatchedAt) > TURN_START_GRACE_MS
          ? {
              outcome: "nothing" as const,
              summary: "The background check never started.",
              checked: [],
            }
          : null
        : terminalOutcome(run);
    if (recorded === null) return false;
    yield* sql`
      UPDATE suite_background_turns
      SET outcome = ${recorded.outcome}, summary = ${recorded.summary},
          checked_json = ${encodeStringList(recorded.checked)}, recorded_at = ${input.nowIso}
      WHERE turn_id = ${input.outstanding.turnId}
    `;
    yield* restoreModelSelection({
      suite: input.suite,
      turnId: input.outstanding.turnId,
      restoreJson: input.outstanding.restoreModelSelectionJson,
    });
    return true;
  });

  /**
   * The Suite's background model runs the wake turn only. A dispatch keeps it on the chat, so the
   * turn also records the model to put back. The chat's provider is the user's: never switch it.
   */
  const wakeModelSelection = Effect.fnUntraced(function* (suite: Suite) {
    const background = suite.autonomy.backgroundModelSelection;
    if (background === null) return null;
    const shell = yield* projections.getThreadShell(suite.coordinatorThreadId);
    if (shell === null) return null;
    if (background.instanceId !== shell.providerInstanceId) return null;
    if (modelSelectionsEqual(background, shell.modelSelection)) return null;
    return { modelSelection: background, restoreJson: encodeJsonValue(shell.modelSelection) };
  });

  const dispatchWake = Effect.fnUntraced(function* (input: {
    readonly suite: Suite;
    readonly pending: ReadonlyArray<ConditionRow>;
    readonly catchUp: boolean;
    readonly nowMs: number;
    readonly nowIso: string;
  }) {
    if (!(yield* leaseAllows(input.suite.id))) return false;
    const turnId = yield* randomUuidV4;
    const messageId = `${SUITE_WAKE_MESSAGE_ID_PREFIX}${turnId}`;
    const labels = input.pending.map((row) => row.label);
    const reasons =
      labels.length <= MAX_WAKE_REASONS
        ? labels
        : [
            ...labels.slice(0, MAX_WAKE_REASONS),
            `${labels.length - MAX_WAKE_REASONS} more items are due.`,
          ];
    const wake = yield* wakeModelSelection(input.suite);
    const dispatched = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:suite-wake:${turnId}`),
        threadId: input.suite.coordinatorThreadId,
        messageId: MessageId.make(messageId),
        text: wakeMessage(reasons, input.catchUp),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        outputSchema: SUITE_TURN_OUTCOME_SCHEMA,
        ...(wake === null ? {} : { modelSelection: wake.modelSelection }),
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("SuiteSweep.wake-failed", {
            suiteId: input.suite.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
    // A failed dispatch leaves every condition pending; retries back off so a chat that is gone
    // does not log on every pass.
    if (!dispatched) {
      yield* Ref.update(wakeRetries, (retries) => {
        const failures = (retries.get(input.suite.id)?.failures ?? 0) + 1;
        const delayMs = Math.min(WAKE_RETRY_MAX_MS, SUITE_SWEEP_INTERVAL_MS * 2 ** failures);
        return new Map(retries).set(input.suite.id, { failures, retryAtMs: input.nowMs + delayMs });
      });
      return false;
    }
    yield* Ref.update(wakeRetries, (retries) => {
      const next = new Map(retries);
      next.delete(input.suite.id);
      return next;
    });
    yield* Effect.gen(function* () {
      yield* sql`
        INSERT INTO suite_background_turns
          (turn_id, suite_id, message_id, reasons_json, catch_up, dispatched_at,
           restore_model_selection_json)
        VALUES (
          ${turnId}, ${input.suite.id}, ${messageId}, ${encodeStringList(reasons)},
          ${input.catchUp ? 1 : 0}, ${input.nowIso}, ${wake === null ? null : wake.restoreJson}
        )
      `;
      yield* sql`
        UPDATE suite_wake_conditions
        SET woken_at = ${input.nowIso}
        WHERE suite_id = ${input.suite.id} AND resolved_at IS NULL AND woken_at IS NULL
      `;
    }).pipe(sql.withTransaction);
    return true;
  });

  const syncNeedsYou = Effect.fnUntraced(function* (input: {
    readonly suite: Suite;
    readonly threads: ReadonlyArray<SweepThread>;
    readonly nowMs: number;
    readonly nowIso: string;
  }) {
    if (!(yield* leaseAllows(input.suite.id))) return false;
    const needsUserTurns = yield* sql<NeedsUserTurnRow>`
      SELECT turn_id AS "turnId", summary, recorded_at AS "recordedAt"
      FROM suite_background_turns
      WHERE suite_id = ${input.suite.id}
        AND outcome = 'needs_user'
        AND dismissed_at IS NULL
      ORDER BY recorded_at
    `;
    const memoryProposalRuns = yield* sql<{
      readonly runId: string;
      readonly state: string;
      readonly createdAt: string;
      readonly pendingProposals: number;
      readonly losslessOps: number;
    }>`
      SELECT r.run_id AS "runId", r.state, r.created_at AS "createdAt",
             (SELECT COUNT(*) FROM memory_proposals p
              WHERE p.run_id = r.run_id AND p.state = 'pending') AS "pendingProposals",
             COALESCE(json_array_length(json_extract(r.plan_json, '$.lossless')), 0) AS "losslessOps"
      FROM memory_consolidation_runs r
      WHERE r.scope_id = ${suiteScopeId(input.suite.id)}
        AND (r.state = 'planned' OR EXISTS (
          SELECT 1 FROM memory_proposals p
          WHERE p.run_id = r.run_id AND p.state = 'pending'
        ))
      ORDER BY r.created_at
    `;
    const drafts = needsYouDrafts({
      threads: input.threads,
      waitingCommitments: input.suite.commitments.filter(
        (commitment) => commitment.state === "waiting_user",
      ),
      needsUserTurns: needsUserTurns.map((turn) => ({
        id: turn.turnId,
        summary: turn.summary,
        recordedAt: turn.recordedAt ?? input.nowIso,
      })),
      memoryProposalRuns,
    });
    const existing = yield* loadNeedsYou(input.suite.id);
    const existingIds = new Set(existing.map((row) => row.itemId));
    const draftIds = new Set(drafts.map((draft) => draft.id));
    const membershipChanged =
      drafts.some((draft) => !existingIds.has(draft.id)) ||
      existing.some((row) => !draftIds.has(row.itemId));
    const quiet = isInQuietHours(input.suite.autonomy.quietHours, input.nowMs);
    const notified = yield* Effect.gen(function* () {
      for (const row of existing) {
        if (draftIds.has(row.itemId)) continue;
        yield* sql`
          DELETE FROM suite_needs_you
          WHERE suite_id = ${input.suite.id} AND item_id = ${row.itemId}
        `;
      }
      for (const draft of drafts) yield* upsertNeedsYou(input.suite.id, draft);
      const rows = yield* loadNeedsYou(input.suite.id);
      let count = 0;
      for (const row of rows) {
        if (row.notifiedAt !== null) continue;
        if (!shouldNotify(row.kind as NeedsYouDraft["kind"], input.suite.attention, quiet))
          continue;
        yield* sql`
          UPDATE suite_needs_you
          SET notified_at = ${input.nowIso}
          WHERE suite_id = ${input.suite.id} AND item_id = ${row.itemId}
        `;
        count += 1;
      }
      return count;
    }).pipe(sql.withTransaction);
    return membershipChanged || notified > 0;
  });

  const upsertNeedsYou = (suiteId: Suite["id"], draft: NeedsYouDraft) => sql`
    INSERT INTO suite_needs_you
      (suite_id, item_id, kind, title, detail, thread_environment_id, thread_id,
       commitment_id, activity_id, since)
    VALUES (
      ${suiteId}, ${draft.id}, ${draft.kind}, ${draft.title}, ${draft.detail},
      ${draft.threadEnvironmentId}, ${draft.threadId}, ${draft.commitmentId},
      ${draft.activityId}, ${draft.since}
    )
    ON CONFLICT (suite_id, item_id) DO UPDATE SET
      kind = excluded.kind,
      title = excluded.title,
      detail = excluded.detail,
      thread_environment_id = excluded.thread_environment_id,
      thread_id = excluded.thread_id,
      commitment_id = excluded.commitment_id,
      activity_id = excluded.activity_id,
      since = excluded.since
  `;

  const sweepSuite = Effect.fnUntraced(function* (input: {
    readonly suite: Suite;
    readonly localEnvironmentId: EnvironmentId;
    readonly nowMs: number;
    readonly nowIso: string;
    readonly catchUpOnFirstPass: boolean;
  }) {
    const { suite, nowMs, nowIso } = input;
    const threads = yield* loadThreads(suite, input.localEnvironmentId);
    yield* syncConditions({
      suiteId: suite.id,
      conditions: [
        ...commitmentConditions(suite.commitments, nowMs),
        ...threadConditions(threads, nowMs),
      ],
      nowMs,
      nowIso,
    });

    const outstandingRows = yield* sql<OutstandingTurnRow>`
      SELECT turn_id AS "turnId", message_id AS "messageId", dispatched_at AS "dispatchedAt",
             restore_model_selection_json AS "restoreModelSelectionJson"
      FROM suite_background_turns
      WHERE suite_id = ${suite.id} AND outcome IS NULL
      ORDER BY dispatched_at DESC, rowid DESC
      LIMIT 1
    `;
    const outstanding = outstandingRows[0] ?? null;
    const turnRecorded =
      outstanding === null
        ? false
        : yield* recordOutstandingTurn({ suite, outstanding, nowMs, nowIso });

    const conditions = yield* loadConditions(suite.id);
    const pending = conditions.filter((row) => row.resolvedAt === null && row.wokenAt === null);
    const turnCountRows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count"
      FROM suite_background_turns
      WHERE suite_id = ${suite.id}
        AND dispatched_at >= ${isoAt(nowMs - SWEEP_DAY_MS)}
    `;
    const blocker = wakeBlocker({
      archived: false,
      enabled: suite.autonomy.enabled,
      paused: suite.autonomy.paused,
      dailyLimit: suite.autonomy.dailyLimit,
      quietHours: suite.autonomy.quietHours,
      outstandingTurn: outstanding !== null && !turnRecorded,
      turnsInLastDay: turnCountRows[0]?.count ?? 0,
      pendingCount: pending.length,
      nowMs,
    });
    const retryAtMs = (yield* Ref.get(wakeRetries)).get(suite.id)?.retryAtMs ?? 0;
    const woken =
      blocker === null &&
      retryAtMs <= nowMs &&
      (yield* dispatchWake({
        suite,
        pending,
        catchUp:
          input.catchUpOnFirstPass &&
          pending.some((row) => Date.parse(row.firstSeenAt) < startedAtMs),
        nowMs,
        nowIso,
      }));

    const needsYouChanged = yield* syncNeedsYou({ suite, threads, nowMs, nowIso });
    return turnRecorded || woken || needsYouChanged;
  });

  const sweep = Effect.fn("SuiteSweep.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const previousPassMs = yield* Ref.get(lastPassMs);
    if (previousPassMs !== 0 && nowMs - previousPassMs < SUITE_SWEEP_INTERVAL_MS) return;
    yield* Ref.set(lastPassMs, nowMs);
    const catchUpOnFirstPass = yield* Ref.get(firstPass);
    const localEnvironmentId = yield* environment.getEnvironmentId;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const all = yield* suites.list.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("SuiteSweep.list-failed", { cause }).pipe(
          Effect.as([] as ReadonlyArray<Suite>),
        ),
      ),
    );
    let changed = false;
    for (const suite of all) {
      if (suite.archivedAt !== null) continue;
      const scopeId = suiteScopeId(suite.id);
      if (!(yield* controlPlane.isOwnedHere(scopeId))) continue;
      const suiteChanged = yield* controlPlane
        .withGate(
          scopeId,
          "shared",
        )(
          sweepSuite({
            suite,
            localEnvironmentId,
            nowMs,
            nowIso,
            catchUpOnFirstPass,
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("SuiteSweep.suite-failed", { suiteId: suite.id, cause }).pipe(
              Effect.as(false),
            ),
          ),
        );
      if (suiteChanged) changed = true;
    }
    // Every read in the next pass sees what this one wrote, catch-up state included.
    yield* Ref.set(firstPass, false);
    if (!changed) return;
    yield* suites.refresh.pipe(
      Effect.catchCause((cause) => Effect.logWarning("SuiteSweep.publish-failed", { cause })),
    );
  });

  return SuiteSweep.of({ sweep: sweep() });
});

const terminalOutcome = (run: OrchestrationV2Run) => {
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return null;
  const decoded = decodeTurnOutcome(run.output?.value);
  if (decoded !== null) return decoded;
  if (run.status === "failed") {
    return {
      outcome: "needs_user" as const,
      summary: "The background check failed.",
      checked: [],
    };
  }
  if (run.status === "interrupted") {
    return {
      outcome: "nothing" as const,
      summary: "You stopped this background check.",
      checked: [],
    };
  }
  return {
    outcome: "acted" as const,
    summary: "Finished without reporting an outcome.",
    checked: [],
  };
};

/** The service alone, for tests and callers that drive passes themselves. */
export const layerService = Layer.effect(SuiteSweep, make);

/** The service, registered on the shared scheduler so it sweeps while the server runs. */
export const layer = layerService.pipe(
  Layer.tap((context) =>
    Effect.gen(function* () {
      const sweep = Context.get(context, SuiteSweep);
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.register("suite-sweep", sweep.sweep);
    }),
  ),
);
