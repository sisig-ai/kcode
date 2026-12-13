#!/usr/bin/env node
// GPUI spike actions oracle (PK-012): parent-side WS validation for the
// guarded `--actions` driver (SPIKE_ACTIONS=1). Releases each empty
// `action-ok-<stage>` marker only after its server-side check passes.
// Logs counts/statuses only: never payloads, credentials, or error text.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assertDisposableTempRoot, delay, logLine, record, redact } from "./run.ts";

// constants

export const ACTION_STAGES = [
  "interrupted",
  "approved",
  "answered",
  "elsewhere",
  "local",
  "denied",
  "localanswered",
  "created",
  "stop",
] as const;
export type ActionStage = (typeof ACTION_STAGES)[number];

export const ACTION_PASS_LINE = "ACTION_PASS";
const ACTION_READY_PREFIX = "ACTION_READY ";
export const PEER_LIVE_TEXT = "pk012-peer-live";
export const OFFLINE_DRAFT_TEXT = "pk012-offline-draft";

const STEP_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 2_000;
const WS_FIRST_CHUNK_TIMEOUT_MS = 20_000;
const REPLAY_INSTANCE = "devReplay";
const GPUI_REPLAY_INSTANCE = "gpuiReplay";
const EFFORT_OPTION_ID = "reasoningEffort";
const EXPECTED_EFFORT_VALUE = "high";
const APPROVAL_MODEL = "approval";
const QUESTION_MODEL = "question";
const BENCH_STREAM_MODEL = "bench-stream";
const MULTI_TURN_MODEL = "multi-turn";
const NONTERMINAL_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const ACCEPT_DECISIONS = new Set(["accept", "acceptForSession", "acceptAlways"]);
const DENY_DECISIONS = new Set(["decline", "cancel"]);

// small helpers (same shapes service/tree.ts reads from snapshots)

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(recordValue: Record<string, unknown>, key: string): string | undefined {
  const value = recordValue[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function listValue(recordValue: Record<string, unknown>, key: string): Array<unknown> {
  const value = recordValue[key];
  return Array.isArray(value) ? value : [];
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function newId(): string {
  return NodeCrypto.randomUUID();
}

// child stage lines -> ordered events

export type ActionEvent =
  | { readonly kind: "ready"; readonly stage: ActionStage }
  | { readonly kind: "pass" };

/**
 * Parses one child stdout line. Returns null for unrelated lines and the
 * string "malformed" for any line that starts with ACTION_READY but is not
 * exactly `ACTION_READY <known-stage>` (no extra tokens, no trailing space).
 */
export function parseActionLine(line: string): ActionEvent | "malformed" | null {
  if (line === ACTION_PASS_LINE) return { kind: "pass" };
  if (!line.startsWith(ACTION_READY_PREFIX) && line !== "ACTION_READY") return null;
  if (!line.startsWith(ACTION_READY_PREFIX)) return "malformed";
  const stage = line.slice(ACTION_READY_PREFIX.length);
  return (ACTION_STAGES as ReadonlyArray<string>).includes(stage)
    ? { kind: "ready", stage: stage as ActionStage }
    : "malformed";
}

/** Ordered, fail-fast queue between the stdout pump and the oracle loop. */
export class ActionEventQueue {
  private readonly items: Array<ActionEvent> = [];
  private readonly waiters: Array<{
    readonly resolve: (event: ActionEvent) => void;
    readonly reject: (error: Error) => void;
  }> = [];
  private failure: Error | null = null;

  push(event: ActionEvent): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter.resolve(event);
    else this.items.push(event);
  }

  fail(error: Error): void {
    if (this.failure !== null) return;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  async next(stageLabel: string, timeoutMillis = STEP_TIMEOUT_MS): Promise<ActionEvent> {
    const queued = this.items.shift();
    if (queued !== undefined) return queued;
    if (this.failure !== null) throw this.failure;
    return new Promise<ActionEvent>((resolve, reject) => {
      const waiter = {
        resolve: (event: ActionEvent) => {
          clearTimeout(timer);
          resolve(event);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timed out waiting for ACTION_READY ${stageLabel} (${timeoutMillis}ms)`));
      }, timeoutMillis);
      timer.unref();
      this.waiters.push(waiter);
    });
  }
}

// marker release: exactly one empty file per stage under the disposable HOME

export class ActionMarkerRelease {
  private readonly releasedStages = new Set<ActionStage>();
  private readonly root: string;

  constructor(root: string) {
    assertDisposableTempRoot(root);
    this.root = root;
  }

  pathFor(stage: ActionStage): string {
    return NodePath.join(this.root, `action-ok-${stage}`);
  }

  release(stage: ActionStage): void {
    if (this.releasedStages.has(stage)) {
      throw new Error(`action marker for ${stage} was already released`);
    }
    assertDisposableTempRoot(this.root);
    const markerPath = this.pathFor(stage);
    // wx: a pre-existing marker (or a symlink planted there) is a hard failure.
    NodeFS.writeFileSync(markerPath, "", { flag: "wx" });
    const stat = NodeFS.lstatSync(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0) {
      throw new Error(`action marker for ${stage} is not a regular empty file`);
    }
    this.releasedStages.add(stage);
    logLine(`actions: marker released stage=${stage}`);
  }

  released(): ReadonlySet<ActionStage> {
    return this.releasedStages;
  }
}

// structural client shape: service/tree.ts TreeClient satisfies this

export interface ActionWs {
  request(tag: string, payload: unknown, timeoutMillis?: number): Promise<unknown>;
  firstChunk(tag: string, payload: unknown, timeoutMillis: number): Promise<unknown>;
}

export interface ActionClient {
  readonly label: string;
  readonly ws: ActionWs;
}

// projection reads

function projectionOf(value: unknown): Record<string, unknown> | null {
  const root = plainRecord(value);
  if (root === null) return null;
  const snapshot = plainRecord(root.snapshot);
  return (
    plainRecord(root.projection) ??
    (snapshot === null ? null : plainRecord(snapshot.projection)) ??
    root
  );
}

function threadOf(projection: Record<string, unknown>): Record<string, unknown> | null {
  return plainRecord(projection.thread);
}

function messagesWithExactText(projection: Record<string, unknown>, text: string): Array<string> {
  const ids: Array<string> = [];
  for (const entry of listValue(projection, "messages")) {
    const message = plainRecord(entry);
    if (message?.role === "user" && message.text === text) {
      ids.push(stringValue(message, "id") ?? "");
    }
  }
  return ids;
}

function runsForMessage(
  projection: Record<string, unknown>,
  messageId: string,
): Array<Record<string, unknown>> {
  const runs: Array<Record<string, unknown>> = [];
  for (const entry of listValue(projection, "runs")) {
    const run = plainRecord(entry);
    if (run !== null && run.userMessageId === messageId) runs.push(run);
  }
  return runs;
}

function isTerminalStatus(status: string | undefined): boolean {
  return status !== undefined && status.length > 0 && !NONTERMINAL_RUN_STATUSES.has(status);
}

function modelOf(recordValue: Record<string, unknown> | null): {
  readonly instanceId: string | undefined;
  readonly model: string | undefined;
} {
  const selection = recordValue === null ? null : plainRecord(recordValue.modelSelection);
  return {
    instanceId: selection === null ? undefined : stringValue(selection, "instanceId"),
    model: selection === null ? undefined : stringValue(selection, "model"),
  };
}

/** Canonical `[{id, value}]` effort entry of a model selection, if any. */
function canonicalEffortValue(recordValue: Record<string, unknown> | null): string | undefined {
  const selection = recordValue === null ? null : plainRecord(recordValue.modelSelection);
  if (selection === null) return undefined;
  for (const entry of listValue(selection, "options")) {
    const option = plainRecord(entry);
    if (option !== null && stringValue(option, "id") === EFFORT_OPTION_ID) {
      return stringValue(option, "value");
    }
  }
  return undefined;
}

function runtimeRequest(
  projection: Record<string, unknown>,
  requestId: string,
): Record<string, unknown> | null {
  for (const entry of listValue(projection, "runtimeRequests")) {
    const request = plainRecord(entry);
    if (request !== null && request.id === requestId) return request;
  }
  return null;
}

interface PendingRequest {
  readonly requestId: string;
  readonly item: Record<string, unknown>;
  readonly runId: string | undefined;
  readonly questionId: string | undefined;
  readonly expectedAnswer: string | undefined;
}

/** The pending request of `itemType` whose turn item belongs to `runId`. */
function pendingRequest(
  projection: Record<string, unknown>,
  itemType: string,
  runId: string,
  exclude: ReadonlySet<string>,
): PendingRequest | null {
  const candidates: Array<Record<string, unknown>> = [];
  for (const entry of listValue(projection, "turnItems")) {
    const item = plainRecord(entry);
    if (item !== null && item.type === itemType) candidates.push(item);
  }
  if (candidates.length === 0) {
    for (const entry of listValue(projection, "visibleTurnItems")) {
      const row = plainRecord(entry);
      const item = row === null ? null : plainRecord(row.item);
      if (item !== null && item.type === itemType) candidates.push(item);
    }
  }
  for (const item of candidates) {
    const requestId = stringValue(item, "requestId");
    if (requestId === undefined || exclude.has(requestId)) continue;
    const itemRunId = stringValue(item, "runId");
    if (itemRunId !== undefined && itemRunId !== runId) continue;
    if (runtimeRequest(projection, requestId)?.status !== "pending") continue;
    let questionId: string | undefined;
    let expectedAnswer: string | undefined;
    if (itemType === "user_input_request") {
      const questions = listValue(item, "questions")
        .map((entry) => plainRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== null);
      const first = questions[0];
      const firstOption =
        first === undefined
          ? null
          : (listValue(first, "options")
              .map((entry) => plainRecord(entry))
              .find((entry) => entry !== null) ?? null);
      questionId = first === undefined ? undefined : stringValue(first, "id");
      expectedAnswer =
        firstOption === null
          ? undefined
          : (stringValue(firstOption, "value") ?? stringValue(firstOption, "label"));
      if (questions.length !== 1 || questionId === undefined || expectedAnswer === undefined) {
        continue;
      }
    }
    return { requestId, item, runId: itemRunId, questionId, expectedAnswer };
  }
  return null;
}

// polling over one thread's direct subscription

async function pollProjection(
  client: ActionClient,
  threadId: string,
  accept: (projection: Record<string, unknown>) => boolean,
  label: string,
  timeoutMillis = STEP_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMillis;
  let lastProblem = "no snapshot yet";
  for (;;) {
    try {
      const value = await client.ws.firstChunk(
        "orchestration.subscribeThread",
        { threadId, acceptBoundedSnapshot: true },
        WS_FIRST_CHUNK_TIMEOUT_MS,
      );
      const projection = projectionOf(value);
      if (projection !== null && accept(projection)) return projection;
      lastProblem = projection === null ? "chunk had no projection" : "condition not met yet";
    } catch (error) {
      lastProblem = errorText(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `${client.label} ${label}: timed out after ${timeoutMillis}ms (${lastProblem})`,
      );
    }
    await delay(POLL_INTERVAL_MS);
  }
}

async function fetchProjection(
  client: ActionClient,
  threadId: string,
): Promise<Record<string, unknown>> {
  return pollProjection(client, threadId, () => true, `projection of ${threadId}`);
}

// commands over WS (same wire fields as client-runtime operations)

async function dispatchMessage(
  client: ActionClient,
  threadId: string,
  text: string,
  model: string,
): Promise<string> {
  const messageId = newId();
  await client.ws.request("orchestration.dispatchCommand", {
    type: "message.dispatch",
    commandId: newId(),
    createdBy: "user",
    creationSource: "web",
    threadId,
    messageId,
    text,
    attachments: [],
    modelSelection: { instanceId: REPLAY_INSTANCE, model },
    dispatchMode: { type: "start_immediately" },
  });
  return messageId;
}

async function setApprovalRequired(
  client: ActionClient,
  threadId: string,
  label: string,
): Promise<void> {
  await client.ws.request("orchestration.dispatchCommand", {
    type: "thread.runtime-mode.set",
    commandId: newId(),
    threadId,
    runtimeMode: "approval-required",
  });
  const projection = await pollProjection(
    client,
    threadId,
    (candidate) => threadOf(candidate)?.runtimeMode === "approval-required",
    `${label} runtime mode approval-required`,
  );
  record(
    `actions ${label}: runtime mode approval-required sticks`,
    threadOf(projection)?.runtimeMode === "approval-required",
    `thread=${threadId} runtimeMode=${String(threadOf(projection)?.runtimeMode)}`,
  );
}

async function respondApproval(
  client: ActionClient,
  threadId: string,
  requestId: string,
  decision: "accept" | "decline",
): Promise<void> {
  await client.ws.request("orchestration.dispatchCommand", {
    type: "runtime-request.respond",
    commandId: newId(),
    threadId,
    requestId,
    decision: decision === "accept" ? "accept" : "decline",
  });
}

// pending / resolved waits

async function waitPendingRequest(
  client: ActionClient,
  threadId: string,
  itemType: "approval_request" | "user_input_request",
  messageId: string,
  expectedModel: string,
  exclude: ReadonlySet<string>,
  label: string,
): Promise<PendingRequest> {
  let capturedRun: Record<string, unknown> | null = null;
  const projection = await pollProjection(
    client,
    threadId,
    (candidate) => {
      const runs = runsForMessage(candidate, messageId);
      if (runs.length !== 1) return false;
      capturedRun = runs[0] ?? null;
      const pending = pendingRequest(
        candidate,
        itemType,
        stringValue(runs[0] as Record<string, unknown>, "id") ?? "",
        exclude,
      );
      return pending !== null;
    },
    `${label} pending ${itemType}`,
  );
  const run = capturedRun;
  const runId = run === null ? undefined : stringValue(run, "id");
  if (run === null || runId === undefined) {
    throw new Error(`${label}: run for the posted message disappeared while waiting`);
  }
  const pending = pendingRequest(projection, itemType, runId, exclude);
  if (pending === null) throw new Error(`${label}: pending ${itemType} disappeared before capture`);
  const runModel = modelOf(run);
  const modelReal = runModel.instanceId === REPLAY_INSTANCE && runModel.model === expectedModel;
  record(
    `actions ${label}: posted run really selected ${expectedModel}`,
    modelReal,
    `model=${String(runModel.model)} instance=${String(runModel.instanceId)} expected=${expectedModel}`,
  );
  if (!modelReal) {
    throw new Error(`${label}: provider did not adopt model ${expectedModel} for the posted run`);
  }
  return pending;
}

async function waitResolved(
  client: ActionClient,
  threadId: string,
  pending: PendingRequest,
  messageId: string,
  expectation:
    | { readonly kind: "accept" }
    | { readonly kind: "deny" }
    | { readonly kind: "question" },
  label: string,
): Promise<void> {
  const projection = await pollProjection(
    client,
    threadId,
    (candidate) => {
      const request = runtimeRequest(candidate, pending.requestId);
      if (request?.status !== "resolved") return false;
      const runs = runsForMessage(candidate, messageId);
      return (
        runs.length === 1 &&
        isTerminalStatus(stringValue(runs[0] as Record<string, unknown>, "status"))
      );
    },
    `${label} resolved and terminal`,
  );
  const request = runtimeRequest(projection, pending.requestId);
  const run = runsForMessage(projection, messageId)[0];
  const decisions = expectation.kind === "accept" ? ACCEPT_DECISIONS : DENY_DECISIONS;
  let ok = request?.status === "resolved" && run !== undefined;
  let detail = `status=${String(request?.status)} runStatus=${String(run === undefined ? undefined : run.status)}`;
  if (expectation.kind === "question") {
    const answers = request === null ? null : plainRecord(request.answers);
    const answerValue =
      answers === null || pending.questionId === undefined
        ? undefined
        : answers[pending.questionId];
    ok = ok && answerValue === pending.expectedAnswer;
    detail += ` answerMatchesFirstOption=${String(answerValue === pending.expectedAnswer)}`;
  } else {
    const decision = request === null ? undefined : stringValue(request, "decision");
    ok = ok && decision !== undefined && decisions.has(decision);
    detail += ` decision=${String(decision)}`;
  }
  record(`actions ${label}: request resolved and run terminal`, ok, detail);
  if (!ok) throw new Error(`${label}: resolution check failed (${detail})`);
}

// created-thread verification through a fresh shell snapshot + projection

async function verifyCreatedThread(
  client: ActionClient,
  baselineThreadIds: ReadonlySet<string>,
  mainProjectId: string,
  effort: boolean,
): Promise<void> {
  const expectedInstanceId = effort ? GPUI_REPLAY_INSTANCE : REPLAY_INSTANCE;
  const matches = (shell: Record<string, unknown>): boolean => {
    const model = modelOf(shell);
    return (
      shell.projectId === mainProjectId &&
      model.instanceId === expectedInstanceId &&
      model.model === MULTI_TURN_MODEL &&
      shell.runtimeMode === "approval-required" &&
      shell.interactionMode === "plan"
    );
  };
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let lastProblem = "no shell snapshot yet";
  let createdId: string | undefined;
  for (;;) {
    try {
      const value = await client.ws.firstChunk(
        "orchestration.subscribeShell",
        {},
        WS_FIRST_CHUNK_TIMEOUT_MS,
      );
      const root = plainRecord(value);
      const snapshot = root === null ? null : plainRecord(root.snapshot);
      const threads =
        snapshot === null
          ? []
          : listValue(snapshot, "threads")
              .map((entry) => plainRecord(entry))
              .filter((entry): entry is Record<string, unknown> => entry !== null);
      const fresh = threads.filter((shell) => {
        const id = stringValue(shell, "id");
        return id !== undefined && !baselineThreadIds.has(id);
      });
      if (fresh.length === 1 && matches(fresh[0] as Record<string, unknown>)) {
        createdId = stringValue(fresh[0] as Record<string, unknown>, "id");
        record(
          "actions created: fresh shell shows exactly one new matching thread",
          createdId !== undefined,
          `freshCount=${fresh.length} thread=${createdId ?? "?"} project=${mainProjectId}`,
        );
        break;
      }
      lastProblem = `freshCount=${fresh.length} matching=${fresh.filter(matches).length}`;
    } catch (error) {
      lastProblem = errorText(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`created thread not visible in fresh shell (${lastProblem})`);
    }
    await delay(POLL_INTERVAL_MS);
  }
  if (createdId === undefined) throw new Error("created thread id was not captured from the shell");
  const projection = await fetchProjection(client, createdId);
  const thread = threadOf(projection);
  const model = modelOf(thread);
  const effortValue = canonicalEffortValue(thread);
  const ok =
    thread !== null &&
    thread.projectId === mainProjectId &&
    model.instanceId === expectedInstanceId &&
    model.model === MULTI_TURN_MODEL &&
    (!effort || effortValue === EXPECTED_EFFORT_VALUE) &&
    thread.runtimeMode === "approval-required" &&
    thread.interactionMode === "plan";
  record(
    "actions created: projection payload carries the created selections",
    ok,
    `project=${String(thread?.projectId)} instance=${String(model.instanceId)} model=${String(model.model)} effort=${effort ? String(effortValue ?? "none") : "n/a"} runtime=${String(thread?.runtimeMode)} interaction=${String(thread?.interactionMode)}`,
  );
  if (!ok)
    throw new Error("created thread projection does not carry the selected provider/model/modes");
}

// oracle

export interface ActionsOracleDeps {
  readonly mainClient: ActionClient;
  readonly peerAClient: ActionClient;
  readonly localThreadId: string;
  readonly linkedThreadId: string;
  readonly mainProjectId: string;
  /** Created thread expects gpuiReplay with reasoningEffort=high. */
  readonly effort?: boolean;
  readonly baselineThreadIds: ReadonlySet<string>;
  readonly queue: ActionEventQueue;
  readonly markers: ActionMarkerRelease;
  /** Stops peer A by its captured pid; resolves with that pid. */
  readonly stopPeerA: () => Promise<number>;
}

export interface ActionsOracleResult {
  readonly seenStages: ReadonlyArray<ActionStage>;
  readonly passSeen: boolean;
}

export async function runActionsOracle(deps: ActionsOracleDeps): Promise<ActionsOracleResult> {
  const seen: Array<ActionStage> = [];
  const excludedRequests = new Set<string>();

  const expectStage = async (stage: ActionStage): Promise<void> => {
    const event = await deps.queue.next(stage);
    if (event.kind !== "ready") {
      throw new Error(`expected ACTION_READY ${stage} but the child printed ACTION_PASS early`);
    }
    if (event.stage !== stage) {
      throw new Error(
        `expected ACTION_READY ${stage} but the child printed ACTION_READY ${event.stage}`,
      );
    }
    seen.push(stage);
    logLine(`actions: stage observed stage=${stage}`);
  };

  // 1. The child sent pk012-peer-live on the linked thread (bench-stream)
  //    from its real composer and interrupted the stream itself.
  await expectStage("interrupted");
  const peerLive = await pollProjection(
    deps.peerAClient,
    deps.linkedThreadId,
    (candidate) => {
      const messageIds = messagesWithExactText(candidate, PEER_LIVE_TEXT);
      if (messageIds.length !== 1) return false;
      const runs = runsForMessage(candidate, messageIds[0] as string);
      if (runs.length !== 1) return false;
      const run = runs[0] as Record<string, unknown>;
      const model = modelOf(run);
      const status = stringValue(run, "status");
      return (
        model.instanceId === REPLAY_INSTANCE &&
        model.model === BENCH_STREAM_MODEL &&
        (status === "interrupted" || status === "cancelled")
      );
    },
    "peer-live unique bench-stream interrupted run",
  );
  const peerLiveRun = runsForMessage(
    peerLive,
    messagesWithExactText(peerLive, PEER_LIVE_TEXT)[0] as string,
  )[0];
  record(
    "actions interrupted: peer uniquely holds pk012-peer-live on bench-stream, interrupted",
    peerLiveRun !== undefined,
    `runStatus=${String(peerLiveRun?.status)} model=${String(modelOf(peerLiveRun ?? null).model)}`,
  );
  const localAfterPeer = await fetchProjection(deps.mainClient, deps.localThreadId);
  const localFallbackCount = messagesWithExactText(localAfterPeer, PEER_LIVE_TEXT).length;
  record(
    "actions interrupted: no local fallback copy of pk012-peer-live",
    localFallbackCount === 0,
    `localCopies=${localFallbackCount}`,
  );
  if (localFallbackCount !== 0) throw new Error("pk012-peer-live also landed on the local thread");

  await setApprovalRequired(deps.peerAClient, deps.linkedThreadId, "linked approval");
  const linkedApprovalMessage = await dispatchMessage(
    deps.peerAClient,
    deps.linkedThreadId,
    "pk012-linked-approval",
    APPROVAL_MODEL,
  );
  const linkedApproval = await waitPendingRequest(
    deps.peerAClient,
    deps.linkedThreadId,
    "approval_request",
    linkedApprovalMessage,
    APPROVAL_MODEL,
    excludedRequests,
    "linked approval",
  );
  excludedRequests.add(linkedApproval.requestId);
  deps.markers.release("interrupted");

  // 2. Child clicks Approve on the linked approval, then answers the linked
  //    question; a second linked approval is resolved here, from this
  //    independent client, while the child only watches it clear.
  await expectStage("approved");
  await waitResolved(
    deps.peerAClient,
    deps.linkedThreadId,
    linkedApproval,
    linkedApprovalMessage,
    { kind: "accept" },
    "linked approval",
  );
  const linkedQuestionMessage = await dispatchMessage(
    deps.peerAClient,
    deps.linkedThreadId,
    "pk012-linked-question",
    QUESTION_MODEL,
  );
  const linkedQuestion = await waitPendingRequest(
    deps.peerAClient,
    deps.linkedThreadId,
    "user_input_request",
    linkedQuestionMessage,
    QUESTION_MODEL,
    excludedRequests,
    "linked question",
  );
  excludedRequests.add(linkedQuestion.requestId);
  deps.markers.release("approved");

  await expectStage("answered");
  await waitResolved(
    deps.peerAClient,
    deps.linkedThreadId,
    linkedQuestion,
    linkedQuestionMessage,
    { kind: "question" },
    "linked question",
  );
  const linkedApproval2Message = await dispatchMessage(
    deps.peerAClient,
    deps.linkedThreadId,
    "pk012-linked-approval-2",
    APPROVAL_MODEL,
  );
  const linkedApproval2 = await waitPendingRequest(
    deps.peerAClient,
    deps.linkedThreadId,
    "approval_request",
    linkedApproval2Message,
    APPROVAL_MODEL,
    excludedRequests,
    "linked second approval",
  );
  excludedRequests.add(linkedApproval2.requestId);
  deps.markers.release("answered");

  await expectStage("elsewhere");
  await respondApproval(deps.peerAClient, deps.linkedThreadId, linkedApproval2.requestId, "accept");
  await waitResolved(
    deps.peerAClient,
    deps.linkedThreadId,
    linkedApproval2,
    linkedApproval2Message,
    { kind: "accept" },
    "linked second approval (resolved elsewhere)",
  );
  deps.markers.release("elsewhere");

  // 3. Local thread: child denies the local approval and answers the local
  //    question through the real widgets.
  await expectStage("local");
  await setApprovalRequired(deps.mainClient, deps.localThreadId, "local approval");
  const localApprovalMessage = await dispatchMessage(
    deps.mainClient,
    deps.localThreadId,
    "pk012-local-approval",
    APPROVAL_MODEL,
  );
  const localApproval = await waitPendingRequest(
    deps.mainClient,
    deps.localThreadId,
    "approval_request",
    localApprovalMessage,
    APPROVAL_MODEL,
    excludedRequests,
    "local approval",
  );
  excludedRequests.add(localApproval.requestId);
  deps.markers.release("local");

  await expectStage("denied");
  await waitResolved(
    deps.mainClient,
    deps.localThreadId,
    localApproval,
    localApprovalMessage,
    { kind: "deny" },
    "local approval denied",
  );
  const localQuestionMessage = await dispatchMessage(
    deps.mainClient,
    deps.localThreadId,
    "pk012-local-question",
    QUESTION_MODEL,
  );
  const localQuestion = await waitPendingRequest(
    deps.mainClient,
    deps.localThreadId,
    "user_input_request",
    localQuestionMessage,
    QUESTION_MODEL,
    excludedRequests,
    "local question",
  );
  excludedRequests.add(localQuestion.requestId);
  deps.markers.release("denied");

  await expectStage("localanswered");
  await waitResolved(
    deps.mainClient,
    deps.localThreadId,
    localQuestion,
    localQuestionMessage,
    { kind: "question" },
    "local question",
  );
  deps.markers.release("localanswered");

  // 4. Child created a real thread on the primary project; verify it from a
  //    fresh shell snapshot and its own projection payload.
  await expectStage("created");
  await verifyCreatedThread(
    deps.mainClient,
    deps.baselineThreadIds,
    deps.mainProjectId,
    deps.effort === true,
  );
  deps.markers.release("created");

  // 5. Child pretyped the offline draft on the linked thread; stop peer A by
  //    its captured pid, then let the child prove the offline error path.
  await expectStage("stop");
  const stoppedPid = await deps.stopPeerA();
  record(
    "actions stop: peer A stopped by captured pid",
    Number.isInteger(stoppedPid) && stoppedPid > 0,
    `pid=${stoppedPid} stage=stop`,
  );
  deps.markers.release("stop");

  const passEvent = await deps.queue.next(ACTION_PASS_LINE);
  if (passEvent.kind !== "pass") {
    throw new Error("expected ACTION_PASS but the child printed another ACTION_READY");
  }
  const localFinal = await fetchProjection(deps.mainClient, deps.localThreadId);
  const offlineCopies = messagesWithExactText(localFinal, OFFLINE_DRAFT_TEXT).length;
  record(
    "actions pass: zero local fallback copies of the offline draft",
    offlineCopies === 0,
    `localCopies=${offlineCopies}`,
  );
  if (offlineCopies !== 0) throw new Error("pk012-offline-draft fell back to the local thread");
  record(
    "actions pass: every stage observed in order plus ACTION_PASS",
    seen.length === ACTION_STAGES.length &&
      ACTION_STAGES.every((stage, index) => seen[index] === stage),
    `stages=${seen.join(",")}`,
  );
  return { seenStages: seen, passSeen: true };
}
