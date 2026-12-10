import { assert, it } from "@effect/vitest";
import {
  MessageId,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadStreamItem as StreamItem,
} from "@kcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import { makeStyle } from "./ansi.ts";
import { MaestroDisconnectedError } from "./rpcClient.ts";
import { runMaestroPrint } from "./printMode.ts";
import type { MaestroSession } from "./session.ts";

const messageId = MessageId.make("msg-1");
const runId = RunId.make("run-1");

function turnItem(fields: Record<string, unknown>): OrchestrationV2TurnItem {
  return {
    id: "item-1",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

function run(fields: Record<string, unknown>): OrchestrationV2Run {
  return {
    id: "run-1",
    threadId: "thread-1",
    ordinal: 1,
    status: "running",
    userMessageId: messageId,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-test" },
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    requestedAt: "2026-12-10T00:00:00.000Z",
    ...fields,
  } as unknown as OrchestrationV2Run;
}

const event = (sequence: number, type: string, payload: unknown): StreamItem =>
  ({ kind: "event", sequence, event: { type, payload } }) as unknown as StreamItem;

const snapshot = (): StreamItem =>
  ({
    kind: "snapshot",
    snapshotSequence: 1,
    projection: {
      thread: {
        modelSelection: { instanceId: "codex", model: "gpt-test" },
        runtimeMode: "full-access",
        advisor: { mode: "auto" },
      },
      turnItems: [],
      visibleTurnItems: [],
      runs: [],
      runtimeRequests: [],
    },
  }) as unknown as StreamItem;

const assistant = (text: string, streaming: boolean): OrchestrationV2TurnItem =>
  turnItem({
    id: "item-assistant",
    type: "assistant_message",
    text,
    streaming,
    runId,
    messageId: "assistant-msg",
  });

const userMessage = (): OrchestrationV2TurnItem =>
  turnItem({ id: "item-user", type: "user_message", text: "hi", messageId, runId: null });

const makeFakeSession = Effect.fnUntraced(function* () {
  const queue = yield* Queue.unbounded<StreamItem>();
  const disconnected = yield* Deferred.make<never, MaestroDisconnectedError>();
  const sentSignal = yield* Deferred.make<void>();
  const sent: string[] = [];
  const interrupted: string[] = [];
  const session = {
    threadId: ThreadId.make("thread-1"),
    origin: "http://127.0.0.1:3773",
    label: "127.0.0.1:3773",
    disconnected,
    serverConfig: Effect.die("unused"),
    subscribe: Stream.fromQueue(queue),
    loadOlderHistory: () => Effect.die("unused"),
    getTurnItem: () => Effect.succeed(null),
    sendMessage: (text: string) =>
      Effect.sync(() => {
        sent.push(text);
        return { result: { sequence: 1 }, messageId };
      }).pipe(Effect.tap(() => Deferred.succeed(sentSignal, undefined))),
    interrupt: (id: RunId) =>
      Effect.sync(() => {
        interrupted.push(String(id));
        return { sequence: 2 };
      }),
    respondToApproval: () => Effect.succeed({ sequence: 3 }),
    answerUserInput: () => Effect.succeed({ sequence: 4 }),
    dismissUserInput: () => Effect.succeed({ sequence: 5 }),
    answerSecret: () => Effect.void,
    setModel: () => Effect.succeed({ sequence: 6 }),
    setAdvisor: () => Effect.succeed({ sequence: 7 }),
    listGlobalSkills: Effect.succeed([]),
    newThread: () => Effect.die("unused"),
    token: Redacted.make("test-token"),
  } as unknown as MaestroSession;
  return { session, queue, disconnected, sentSignal, sent, interrupted };
});

const printOptions = (overrides: {
  readonly stdout: string[];
  readonly stderr: string[];
  readonly interrupt: Deferred.Deferred<never>;
  readonly verbose?: boolean;
  readonly onStderr?: (text: string) => void;
}) => ({
  prompt: "hi",
  verbose: overrides.verbose ?? false,
  style: makeStyle(false),
  width: 60,
  stdout: (text: string) => {
    overrides.stdout.push(text);
  },
  stderr: (text: string) => {
    overrides.stderr.push(text);
    overrides.onStderr?.(text);
  },
  interrupt: overrides.interrupt,
});

it.effect("prints only the final assistant text and exits 0", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "turn-item.updated", userMessage()));
    yield* Queue.offer(fake.queue, event(3, "run.created", run({})));
    yield* Queue.offer(fake.queue, event(4, "turn-item.updated", assistant("Hel", true)));
    yield* Queue.offer(fake.queue, event(5, "turn-item.updated", assistant("Hello world", false)));
    yield* Queue.offer(fake.queue, event(6, "run.updated", run({ status: "completed" })));
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(fake.sent, ["hi"]);
    assert.strictEqual(stdout.join(""), "Hello world\n");
    assert.strictEqual(stderr.join(""), "");
  }),
);

it.effect("prints the last final answer with exactly one trailing newline", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "run.created", run({})));
    yield* Queue.offer(
      fake.queue,
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-commentary",
          type: "assistant_message",
          text: "working on it",
          streaming: false,
          phase: "commentary",
          runId,
          messageId: "msg-commentary",
        }),
      ),
    );
    yield* Queue.offer(
      fake.queue,
      event(
        4,
        "turn-item.updated",
        turnItem({
          id: "item-final",
          type: "assistant_message",
          text: "final answer\n\n\n",
          streaming: false,
          phase: "final_answer",
          runId,
          messageId: "msg-final",
        }),
      ),
    );
    yield* Queue.offer(fake.queue, event(5, "run.updated", run({ status: "completed" })));
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 0);
    assert.strictEqual(stdout.join(""), "final answer\n");
    assert.strictEqual(stderr.join(""), "");
  }),
);

it.effect("verbose tool lines go to stderr, never stdout", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt, verbose: true }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "run.created", run({})));
    yield* Queue.offer(
      fake.queue,
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-tool",
          type: "dynamic_tool",
          toolName: "kcode_thread_list",
          input: {},
          output: "12 threads",
          runId,
          status: "completed",
        }),
      ),
    );
    yield* Queue.offer(fake.queue, event(4, "turn-item.updated", assistant("done", false)));
    yield* Queue.offer(fake.queue, event(5, "run.updated", run({ status: "completed" })));
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 0);
    assert.strictEqual(stdout.join(""), "done\n");
    assert.include(stderr.join(""), "kcode_thread_list");
  }),
);

it.effect("a failed run exits 1 with the error on stderr", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "run.created", run({})));
    yield* Queue.offer(
      fake.queue,
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-error",
          type: "error",
          failure: { class: "provider_error", message: "boom", code: null },
          runId,
        }),
      ),
    );
    yield* Queue.offer(fake.queue, event(4, "run.updated", run({ status: "failed" })));
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 1);
    assert.strictEqual(stdout.join(""), "");
    assert.include(stderr.join(""), "boom");
  }),
);

it.effect("a pending approval exits 2 instead of hanging", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "run.created", run({ status: "waiting" })));
    yield* Queue.offer(
      fake.queue,
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-approval",
          type: "approval_request",
          requestId: "req-1",
          requestKind: "command",
          prompt: "Run ls?",
          runId,
          status: "waiting",
        }),
      ),
    );
    yield* Queue.offer(
      fake.queue,
      event(4, "runtime-request.updated", {
        id: "req-1",
        kind: "command",
        status: "pending",
      }),
    );
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 2);
    assert.include(stderr.join(""), "waiting for an answer");
  }),
);

it.effect("a disconnect exits 1 with the dropped message", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({ stdout, stderr, interrupt }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Deferred.fail(
      fake.session.disconnected,
      new MaestroDisconnectedError({ origin: "http://127.0.0.1:3773" }),
    );
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 1);
    assert.include(stderr.join(""), "dropped");
  }),
);

it.effect("SIGINT interrupts the run and exits 130", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeSession();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const interrupt = yield* Deferred.make<never>();
    let resolveToolSeen: () => void = () => {};
    const toolSeen = new Promise<void>((resolve) => {
      resolveToolSeen = resolve;
    });
    const fiber = yield* runMaestroPrint(
      fake.session,
      printOptions({
        stdout,
        stderr,
        interrupt,
        verbose: true,
        onStderr: (text) => {
          if (text.includes("kcode_thread_list")) resolveToolSeen();
        },
      }),
    ).pipe(Effect.scoped, Effect.forkChild);
    yield* Queue.offer(fake.queue, snapshot());
    yield* Deferred.await(fake.sentSignal);
    yield* Queue.offer(fake.queue, event(2, "run.created", run({})));
    yield* Queue.offer(
      fake.queue,
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-tool",
          type: "dynamic_tool",
          toolName: "kcode_thread_list",
          input: {},
          output: "12 threads",
          runId,
          status: "completed",
        }),
      ),
    );
    // The verbose line proves the print loop consumed the run before interrupting.
    yield* Effect.promise(() => toolSeen);
    yield* Deferred.succeed(interrupt, undefined as never);
    const code = yield* Fiber.join(fiber);
    assert.strictEqual(code, 130);
    assert.deepStrictEqual(fake.interrupted, ["run-1"]);
  }),
);
