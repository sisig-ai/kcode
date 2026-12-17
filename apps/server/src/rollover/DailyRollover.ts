import {
  ControlPlaneScopeId,
  type DailyRolloverServerSettings,
  MAESTRO_PROJECT_ID,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type Suite,
  type ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import { derivePendingBackgroundWork } from "@kcode/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import { MemoryConsolidation } from "../consolidation/MemoryConsolidation.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as WikiDailyPass from "../wiki/WikiDailyPass.ts";
import { buildDigest, checkpointPrompt, type RolloverDigestMessage } from "./checkpoint.ts";
import { generateCheckpoint } from "./generateCheckpoint.ts";
import { configuredOrChatModelSelection, implicitModelIsUnsupported } from "./modelSelection.ts";
import * as RolloverStore from "./RolloverStore.ts";
import { localDateOf } from "./rolloverDay.ts";

/** The scheduler ticks every 5 s; one daily pass a minute is plenty. */
const PASS_INTERVAL_MS = 60_000;
const QUIET_MS = 30 * 60_000;
const MIN_READY_GAP_MS = 12 * 60 * 60_000;
const TRIVIAL_USER_TURNS = 4;
const TRIVIAL_CONTEXT_TOKENS = 30_000;
const GENERATION_TIMEOUT = "120 seconds";

const MAESTRO_SCOPE = ControlPlaneScopeId.make("maestro");

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const LIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export type RolloverRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "runtimeRequests"
  | "contextTransfers"
  | "providerThreads"
  | "providerTurns"
  | "turnItems"
>;

export type RolloverGuardResult =
  | { readonly due: true; readonly coveredFrom: number | null; readonly coveredTo: number }
  | { readonly due: false; readonly reason: string }
  | { readonly skip: "trivial" };

interface FinishedRollover {
  readonly localDate: string;
  readonly state: RolloverStore.RolloverRow["state"];
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
}

export interface RolloverGuardInput {
  readonly records: RolloverRecords;
  readonly nowMs: number;
  readonly nowLocalDate: string;
  readonly lastFinished: FinishedRollover | null;
  readonly lastReadyAt: string | null;
  /** `coveredRuns.to` of the previous checkpoint; null when the chat has none. */
  readonly coveredFrom: number | null;
  readonly suiteTurnOutstanding?: boolean;
}

export const newestRunOf = (runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | null =>
  runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<OrchestrationV2Run | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );

const startedOrdinal = (run: Pick<OrchestrationV2Run, "ordinal" | "startedAt">): boolean =>
  run.startedAt !== null;

const newestStartedOrdinal = (runs: ReadonlyArray<OrchestrationV2Run>): number | null =>
  runs
    .filter(startedOrdinal)
    .reduce<number | null>(
      (latest, run) => (latest === null || run.ordinal > latest ? run.ordinal : latest),
      null,
    );

const newestMessageAt = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): number | null =>
  messages.reduce<number | null>((latest, message) => {
    const at = DateTime.toEpochMillis(message.createdAt);
    return latest === null || at > latest ? at : latest;
  }, null);

const contextTokensOf = (records: RolloverRecords): number | null => {
  const turns = records.providerTurns.filter(
    (turn) =>
      turn.providerThreadId === records.thread.activeProviderThreadId &&
      turn.tokenUsage !== undefined,
  );
  const latest = turns.reduce<OrchestrationV2ThreadProjection["providerTurns"][number] | null>(
    (newest, turn) =>
      newest === null ||
      Date.parse(turn.tokenUsage?.updatedAt ?? "") >= Date.parse(newest.tokenUsage?.updatedAt ?? "")
        ? turn
        : newest,
    null,
  );
  return latest?.tokenUsage?.usedTokens ?? null;
};

const isOwnerMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.createdBy === "user" &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.outsideSender === undefined &&
  message.scheduledTaskId === undefined;

/**
 * G3 to G7, in order. The caller has already applied G1 (lease) and G2 (setting, archive, pause).
 * A trivial day returns `skip`, which writes a `skipped` row instead of calling the model.
 */
export const rolloverGuard = (input: RolloverGuardInput): RolloverGuardResult => {
  const { records, nowMs, lastFinished, lastReadyAt, coveredFrom } = input;
  if (records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
    return { due: false, reason: "inactive" };
  }
  const runs = records.runs.filter((run) => run.status !== "cancelled" || run.startedAt !== null);
  if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) {
    return { due: false, reason: "active_run" };
  }
  const latestRun = newestRunOf(runs);
  if (latestRun === null || latestRun.status !== "completed" || latestRun.completedAt === null) {
    return { due: false, reason: "not_at_rest" };
  }
  if (records.runtimeRequests.some((request) => request.status === "pending")) {
    return { due: false, reason: "pending_request" };
  }
  if (
    records.contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === records.thread.id &&
        transfer.status === "pending",
    )
  ) {
    return { due: false, reason: "pending_merge_back" };
  }
  if (
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads: records.providerThreads,
      turnItems: records.turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: records.thread.activeProviderThreadId,
    }).length > 0
  ) {
    return { due: false, reason: "background_work" };
  }
  if (input.suiteTurnOutstanding === true) {
    return { due: false, reason: "suite_turn" };
  }
  if (nowMs - DateTime.toEpochMillis(latestRun.completedAt) < QUIET_MS) {
    return { due: false, reason: "not_quiet" };
  }
  const messageAt = newestMessageAt(records.messages);
  if (messageAt !== null && nowMs - messageAt < QUIET_MS) {
    return { due: false, reason: "not_quiet" };
  }
  if (lastReadyAt !== null) {
    const readyAt = Date.parse(lastReadyAt);
    if (Number.isFinite(readyAt) && nowMs - readyAt < MIN_READY_GAP_MS) {
      return { due: false, reason: "recent_ready" };
    }
  }
  if (lastFinished !== null && input.nowLocalDate <= lastFinished.localDate) {
    const retryable =
      lastFinished.state === "failed" &&
      lastFinished.localDate === input.nowLocalDate &&
      lastFinished.attempts < RolloverStore.MAX_ROLLOVER_ATTEMPTS &&
      (lastFinished.nextAttemptAt === null || Date.parse(lastFinished.nextAttemptAt) <= nowMs);
    if (!retryable) {
      return {
        due: false,
        reason:
          lastFinished.state === "failed" &&
          lastFinished.attempts >= RolloverStore.MAX_ROLLOVER_ATTEMPTS
            ? "exhausted"
            : "waiting_retry",
      };
    }
  }
  const completedSince = runs.some(
    (run) => run.status === "completed" && run.ordinal > (coveredFrom ?? 0),
  );
  if (!completedSince) return { skip: "trivial" };
  const coveredTo = newestStartedOrdinal(runs);
  if (coveredTo === null) return { due: false, reason: "not_at_rest" };
  const rangeRuns = runs.filter(
    (run) => run.startedAt !== null && run.ordinal > (coveredFrom ?? 0) && run.ordinal <= coveredTo,
  );
  const ownerMessages = records.messages.filter(
    (message) =>
      isOwnerMessage(message) &&
      rangeRuns.some((run) => String(run.userMessageId) === String(message.id)),
  );
  const tokens = contextTokensOf(records);
  if (
    ownerMessages.length < TRIVIAL_USER_TURNS &&
    (tokens === null || tokens < TRIVIAL_CONTEXT_TOKENS)
  ) {
    return { skip: "trivial" };
  }
  return { due: true, coveredFrom, coveredTo };
};

const digestRoleOf = (message: OrchestrationV2ConversationMessage): RolloverDigestMessage["role"] =>
  message.senderThreadId !== undefined
    ? "member"
    : message.role === "assistant"
      ? "assistant"
      : "user";

const digestMessages = (
  records: RolloverRecords,
  coveredFrom: number | null,
  coveredTo: number,
): ReadonlyArray<RolloverDigestMessage> => {
  const runs = records.runs
    .filter(
      (run) =>
        run.startedAt !== null && run.ordinal > (coveredFrom ?? 0) && run.ordinal <= coveredTo,
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const messages: RolloverDigestMessage[] = [];
  const toDigest = (
    message: OrchestrationV2ConversationMessage,
    runOrdinal: number,
  ): RolloverDigestMessage => ({
    messageId: String(message.id),
    runOrdinal,
    role: digestRoleOf(message),
    owner: isOwnerMessage(message),
    at: DateTime.formatIso(message.createdAt),
    text: message.text,
  });
  for (const run of runs) {
    const userMessage = records.messages.find(
      (message) => String(message.id) === String(run.userMessageId),
    );
    if (userMessage !== undefined) messages.push(toDigest(userMessage, run.ordinal));
    const assistant = records.messages
      .filter((message) => String(message.runId) === String(run.id) && message.role === "assistant")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      )
      .at(-1);
    if (assistant !== undefined) messages.push(toDigest(assistant, run.ordinal));
    for (const item of records.turnItems) {
      if (String(item.runId) !== String(run.id) || item.type !== "dynamic_tool") continue;
      if (item.toolName === null) continue;
      const args = JSON.stringify(item.input ?? null).slice(0, 200);
      messages.push({
        messageId: String(item.id),
        runOrdinal: run.ordinal,
        role: "assistant",
        owner: false,
        at: DateTime.formatIso(item.startedAt ?? item.updatedAt),
        text: `Tool call ${item.toolName}: ${args}`,
      });
    }
  }
  return messages;
};

interface RolloverCandidate {
  readonly threadId: ThreadId;
  readonly scopeId: ControlPlaneScopeId;
  readonly epoch: number;
  /** Null for a Maestro conversation, which has no Suite lease. */
  readonly suiteId: Suite["id"] | null;
}

export class DailyRollover extends Context.Service<
  DailyRollover,
  {
    /** One pass over every coordinator chat. The scheduler calls this. */
    readonly runPass: Effect.Effect<void>;
    /** One pass for a single chat, so a tool or scheduled task can trigger it. */
    readonly runNow: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("kcode/rollover/DailyRollover") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const suites = yield* SuiteService.SuiteService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const store = yield* RolloverStore.RolloverStore;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const consolidation = yield* MemoryConsolidation;
  const wikiDailyPass = yield* Effect.serviceOption(WikiDailyPass.WikiDailyPass);

  const lastPassMs = yield* Ref.make(0);
  const lastWikiPassDate = yield* Ref.make<string | null>(null);

  const candidates = Effect.fnUntraced(function* () {
    const found: RolloverCandidate[] = [];
    const all = yield* suites.list.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.list-failed", { cause }).pipe(
          Effect.as([] as ReadonlyArray<Suite>),
        ),
      ),
    );
    for (const suite of all) {
      if (suite.archivedAt !== null || suite.autonomy.paused) continue;
      const scopeId = suiteScopeId(suite.id);
      const lease = yield* controlPlane.get(scopeId);
      found.push({
        threadId: suite.coordinatorThreadId,
        scopeId,
        epoch: Option.match(lease, { onNone: () => 0, onSome: (value) => value.epoch }),
        suiteId: suite.id,
      });
    }
    const snapshot = yield* projections
      .getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })
      .pipe(Effect.catchCause(() => Effect.succeed(null)));
    for (const thread of snapshot?.threads ?? []) {
      if (thread.lineage.relationshipToParent === "subagent") continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
      found.push({ threadId: thread.id, scopeId: MAESTRO_SCOPE, epoch: 0, suiteId: null });
    }
    return found;
  });

  /** G4: no live run, and no run or message within the last 30 minutes. */
  const isQuiet = (records: RolloverRecords, nowMs: number): boolean => {
    if (records.runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) return false;
    const latestRun = newestRunOf(records.runs);
    if (
      latestRun !== null &&
      latestRun.completedAt !== null &&
      nowMs - DateTime.toEpochMillis(latestRun.completedAt) < QUIET_MS
    ) {
      return false;
    }
    const messageAt = newestMessageAt(records.messages);
    return messageAt === null || nowMs - messageAt >= QUIET_MS;
  };

  const runConsolidations = Effect.fn("DailyRollover.runConsolidations")(function* (
    found: ReadonlyArray<RolloverCandidate>,
    settings: DailyRolloverServerSettings,
    nowMs: number,
  ) {
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const localDate = localDateOf(nowMs, settings.time, settings.timeZone);
    for (const candidate of found) {
      if (candidate.suiteId === null) continue;
      const records = yield* projections
        .getThreadProjection(candidate.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (records === null || !isQuiet(records, nowMs)) continue;
      yield* consolidation
        .runForSuite({ suiteId: candidate.suiteId, localDate, settings, nowIso })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("DailyRollover.consolidation-failed", {
              scopeId: candidate.scopeId,
              cause,
            }),
          ),
        );
    }

    let maestroBusy = false;
    for (const candidate of found) {
      if (candidate.suiteId !== null) continue;
      const records = yield* projections
        .getThreadProjection(candidate.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (records !== null && !isQuiet(records, nowMs)) {
        maestroBusy = true;
        break;
      }
    }
    if (maestroBusy) return;
    yield* consolidation
      .runForMaestro({ localDate, settings, nowIso })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("DailyRollover.maestro-consolidation-failed", { cause }),
        ),
      );
  });

  const resolveCwd = Effect.fnUntraced(function* (records: RolloverRecords) {
    if (records.thread.worktreePath !== null) return records.thread.worktreePath;
    const project = yield* projects
      .get(records.thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.match(project, {
      onNone: () => NodeOS.homedir(),
      onSome: (value) => value.workspaceRoot,
    });
  });

  const runCandidate = Effect.fn("DailyRollover.runCandidate")(function* (
    candidate: RolloverCandidate,
    settings: DailyRolloverServerSettings,
    nowMs: number,
  ) {
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const localDate = localDateOf(nowMs, settings.time, settings.timeZone);

    // G1: a Suite scope must be writable here and its lease, if any, must be active.
    let epoch = candidate.epoch;
    if (candidate.suiteId !== null) {
      const writable = yield* controlPlane
        .assertWritable(candidate.scopeId)
        .pipe(
          Effect.as(true),
          Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
        );
      if (!writable) return;
      const lease = yield* controlPlane.get(candidate.scopeId);
      if (Option.isSome(lease)) {
        if (lease.value.state !== "active") return;
        epoch = lease.value.epoch;
      } else {
        epoch = 0;
      }
    }

    const records = yield* projections.getThreadProjection(candidate.threadId);
    if (records.thread.archivedAt !== null || records.thread.deletedAt !== null) return;
    // G2: a Suite chat paused after the candidate list was read still never runs.
    if (candidate.suiteId !== null) {
      const suite = yield* suites.get(candidate.suiteId).pipe(Effect.orElseSucceed(() => null));
      if (suite === null || suite.archivedAt !== null || suite.autonomy.paused) return;
    }

    const lastFinished = yield* store.latestFinished(candidate.threadId);
    const lastReadyAt = yield* store.latestReadyAt(candidate.threadId);
    const previousCheckpoint = yield* store.latestCheckpoint(candidate.threadId);
    const suiteTurnOutstanding =
      candidate.suiteId === null
        ? false
        : (yield* sql<{ readonly one: number }>`
            SELECT 1 AS "one"
            FROM suite_background_turns
            WHERE suite_id = ${candidate.suiteId} AND outcome IS NULL
            LIMIT 1
          `).length > 0;

    const guard = rolloverGuard({
      records,
      nowMs,
      nowLocalDate: localDate,
      lastFinished,
      lastReadyAt,
      coveredFrom: previousCheckpoint?.coveredRuns.to ?? null,
      suiteTurnOutstanding,
    });
    if ("skip" in guard) {
      yield* store.markSkipped({
        threadId: candidate.threadId,
        localDate,
        scopeId: candidate.scopeId,
        epoch,
        reason: guard.skip,
        now,
      });
      return;
    }
    if (!guard.due) return;

    const latestRun = newestRunOf(records.runs);
    const modelSelection = configuredOrChatModelSelection(settings, latestRun);
    if (modelSelection === undefined) {
      yield* store.markSkipped({
        threadId: candidate.threadId,
        localDate,
        scopeId: candidate.scopeId,
        epoch,
        reason: "no_model",
        now,
      });
      return;
    }
    // A kiro or fx chat runs on an implicit model; only an explicit choice is safe to ask.
    if (settings.modelSelection === null) {
      const providerList = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
      if (implicitModelIsUnsupported(settings, modelSelection, providerList)) {
        yield* store.markSkipped({
          threadId: candidate.threadId,
          localDate,
          scopeId: candidate.scopeId,
          epoch,
          reason: "no_model",
          now,
        });
        return;
      }
    }

    const claimed = yield* store.claim({
      threadId: candidate.threadId,
      localDate,
      scopeId: candidate.scopeId,
      epoch,
      coveredFromOrdinal: guard.coveredFrom,
      coveredToOrdinal: guard.coveredTo,
      now,
    });
    if (!claimed) return;

    const messages = digestMessages(records, guard.coveredFrom, guard.coveredTo);
    const digest = buildDigest({ messages, previousCheckpoint });
    const included = new Set(digest.includedMessageIds);
    const prompt = checkpointPrompt({
      digest: digest.text,
      previousCheckpoint,
      localDate,
    });
    const cwd = yield* resolveCwd(records);
    const ask = (promptText: string) =>
      textGeneration.generateAdvice({ cwd, prompt: promptText, modelSelection }).pipe(
        Effect.timeout(GENERATION_TIMEOUT),
        Effect.map((result) => ({ ok: true as const, text: result.advice })),
        Effect.catchTags({
          TextGenerationError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call failed." }),
          TimeoutError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call timed out." }),
        }),
      );
    const generated = yield* generateCheckpoint({
      ask,
      prompt,
      messages: messages.filter((message) => included.has(message.messageId)),
      previousCheckpoint,
      localDate,
      coveredFrom: guard.coveredFrom,
      coveredTo: guard.coveredTo,
    });
    if (!generated.ok) {
      yield* store.recordAttemptFailure({ threadId: candidate.threadId, localDate, now });
      return;
    }
    const checkpoint = generated.checkpoint;

    const commit = sql.withTransaction(
      Effect.gen(function* () {
        if (candidate.suiteId !== null) {
          const writable = yield* controlPlane
            .assertWritable(candidate.scopeId)
            .pipe(
              Effect.as(true),
              Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
            );
          if (!writable) return "not_owned" as const;
          const lease = yield* controlPlane.get(candidate.scopeId);
          const unchanged = Option.match(lease, {
            onNone: () => epoch === 0,
            onSome: (value) => value.epoch === epoch && value.state === "active",
          });
          if (!unchanged) return "not_owned" as const;
        }
        const fresh = yield* projections.getThreadRecords(candidate.threadId, ["runs"]);
        if (newestStartedOrdinal(fresh.runs) !== guard.coveredTo) {
          yield* store.discardForNewRun({ threadId: candidate.threadId, localDate, now });
          return "discarded" as const;
        }
        yield* store.markReady({
          threadId: candidate.threadId,
          localDate,
          checkpointJson: encodeJson(checkpoint),
          modelJson: encodeJson(modelSelection),
          inputChars: prompt.length,
          now,
        });
        return "ready" as const;
      }),
    );
    yield* candidate.suiteId === null
      ? commit
      : controlPlane.withGate(candidate.scopeId, "shared")(commit);
  });

  const runForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.settings-failed", { cause }).pipe(Effect.as(null)),
      ),
    );
    if (settings === null || !settings.dailyRollover.enabled) return;
    const found = yield* candidates();
    const candidate = found.find((value) => String(value.threadId) === String(threadId));
    if (candidate === undefined) return;
    yield* runCandidate(
      candidate,
      settings.dailyRollover,
      DateTime.toEpochMillis(yield* DateTime.now),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.thread-failed", { threadId, cause }),
      ),
    );
  });

  const runPass = Effect.fn("DailyRollover.runPass")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const previous = yield* Ref.get(lastPassMs);
    if (previous !== 0 && nowMs - previous < PASS_INTERVAL_MS) return;
    yield* Ref.set(lastPassMs, nowMs);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.settings-failed", { cause }).pipe(Effect.as(null)),
      ),
    );
    if (settings === null) return;
    if (Option.isSome(wikiDailyPass)) {
      const localDate = localDateOf(
        nowMs,
        settings.dailyRollover.time,
        settings.dailyRollover.timeZone,
      );
      const lastWikiDate = yield* Ref.get(lastWikiPassDate);
      if (lastWikiDate !== localDate) {
        yield* wikiDailyPass.value.run.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("DailyRollover.wiki-pass-failed", { cause }),
          ),
        );
        yield* Ref.set(lastWikiPassDate, localDate);
      }
    }
    if (!settings.dailyRollover.enabled) return;
    const found = yield* candidates().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.candidates-failed", { cause }).pipe(
          Effect.as([] as ReadonlyArray<RolloverCandidate>),
        ),
      ),
    );
    for (const candidate of found) {
      yield* runCandidate(candidate, settings.dailyRollover, nowMs).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("DailyRollover.thread-failed", {
            threadId: candidate.threadId,
            cause,
          }),
        ),
      );
    }
    yield* runConsolidations(found, settings.dailyRollover, nowMs).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("DailyRollover.consolidation-pass-failed", { cause }),
      ),
    );
  });

  const runNow: DailyRollover["Service"]["runNow"] = Effect.fn("DailyRollover.runNow")(
    function* (threadId) {
      yield* runForThread(threadId);
    },
  );

  return DailyRollover.of({ runPass: runPass(), runNow });
});

/** The service alone, for tests and callers that drive passes themselves. */
export const layerService = Layer.effect(DailyRollover, make);

/** The service, registered on the shared scheduler so it rolls over while the server runs. */
export const layer = layerService.pipe(
  Layer.provideMerge(WikiDailyPass.layer),
  Layer.tap((context) =>
    Effect.gen(function* () {
      const rollover = Context.get(context, DailyRollover);
      const scheduler = yield* Scheduler.Scheduler;
      yield* scheduler.register("daily-rollover", rollover.runPass);
    }),
  ),
);
