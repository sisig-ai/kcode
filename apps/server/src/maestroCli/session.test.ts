import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MAESTRO_PROJECT_ID,
  MAESTRO_THREAD_TITLE,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2SubscribeThreadInput,
  type SecretRequestAnswerInput,
} from "@kcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import type { MaestroConnection } from "./connection.ts";
import type { MaestroRpcClient } from "./rpcClient.ts";
import { makeMaestroSession } from "./session.ts";

const threadId = ThreadId.make("maestro-thread-1");
const connection: MaestroConnection = {
  origin: "http://127.0.0.1:3773",
  token: Redacted.make("test-token"),
  label: "127.0.0.1:3773",
  local: true,
};

/** An in-memory MaestroRpcClient that records every command instead of opening a socket. */
const makeFakeClient = Effect.fnUntraced(function* () {
  const disconnected = yield* Deferred.make<
    never,
    import("./rpcClient.ts").MaestroDisconnectedError
  >();
  const dispatched: Array<OrchestrationV2Command> = [];
  const secretAnswers: Array<SecretRequestAnswerInput> = [];
  const subscribeInputs: Array<OrchestrationV2SubscribeThreadInput> = [];
  const client: MaestroRpcClient = {
    disconnected,
    maestroEnsure: () => Effect.succeed({ projectId: MAESTRO_PROJECT_ID, threadId }),
    serverGetConfig: () => Effect.die("unused in this test"),
    dispatchCommand: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: dispatched.length };
      }),
    subscribeThread: (input) =>
      Stream.suspend(() => {
        subscribeInputs.push(input);
        return Stream.make(
          { kind: "synchronized" } as const,
          { kind: "unknown-event", sequence: 7, eventType: "future.event" } as const,
        );
      }),
    getTurnItem: () => Effect.succeed({ item: null }),
    globalSkillsSubscribe: () => Stream.make({ skills: [] }),
    secretsAnswerRequest: (input) =>
      Effect.sync(() => {
        secretAnswers.push(input);
      }),
    threadHistoryPage: () =>
      Effect.succeed({
        snapshotSequence: 0,
        items: [],
        nextCursor: "cursor-0",
        hasMoreHistory: true,
      }),
  };
  return { client, dispatched, secretAnswers, subscribeInputs };
});

const commandOfType = <Type extends OrchestrationV2Command["type"]>(
  dispatched: ReadonlyArray<OrchestrationV2Command>,
  index: number,
  type: Type,
): Extract<OrchestrationV2Command, { readonly type: Type }> => {
  const command = dispatched[index]!;
  assert.strictEqual(command.type, type);
  return command as Extract<OrchestrationV2Command, { readonly type: Type }>;
};

it.effect("session binds to the ensured thread and dispatches the web composer commands", () =>
  Effect.gen(function* () {
    const { client, dispatched, secretAnswers } = yield* makeFakeClient();
    const session = yield* makeMaestroSession({ connection, client });

    assert.strictEqual(session.threadId, threadId);
    assert.strictEqual(session.origin, "http://127.0.0.1:3773");
    assert.strictEqual(session.label, "127.0.0.1:3773");

    yield* session.sendMessage("hello maestro");
    const idleSend = commandOfType(dispatched, 0, "message.dispatch");
    assert.strictEqual(idleSend.threadId, threadId);
    assert.strictEqual(idleSend.text, "hello maestro");
    assert.deepStrictEqual(idleSend.attachments, []);
    assert.strictEqual(idleSend.createdBy, "user");
    assert.strictEqual(idleSend.creationSource, "web");
    assert.deepStrictEqual(idleSend.dispatchMode, { type: "start_immediately" });
    assert.strictEqual(idleSend.deliveryIntent, "auto");
    assert.isString(idleSend.commandId);
    assert.isString(idleSend.messageId);
    assert.notStrictEqual(String(idleSend.commandId), String(idleSend.messageId));

    const activeRunId = RunId.make("run-1");
    yield* session.sendMessage("steer it", { activeRunId });
    const activeSend = commandOfType(dispatched, 1, "message.dispatch");
    assert.deepStrictEqual(activeSend.dispatchMode, { type: "start_immediately" });
    assert.strictEqual(activeSend.deliveryIntent, "steer");

    yield* session.interrupt(activeRunId);
    const interrupt = commandOfType(dispatched, 2, "run.interrupt");
    assert.strictEqual(interrupt.threadId, threadId);
    assert.strictEqual(interrupt.runId, activeRunId);
    assert.strictEqual(interrupt.holdQueue, true);

    const approvalId = RuntimeRequestId.make("request-1");
    yield* session.respondToApproval(approvalId, "accept", "go ahead");
    const approval = commandOfType(dispatched, 3, "runtime-request.respond");
    assert.strictEqual(approval.requestId, approvalId);
    assert.strictEqual(approval.decision, "accept");
    assert.strictEqual(approval.feedback, "go ahead");

    const questionId = RuntimeRequestId.make("request-2");
    yield* session.answerUserInput(questionId, { choice: "yes" });
    const answer = commandOfType(dispatched, 4, "runtime-request.respond");
    assert.strictEqual(answer.requestId, questionId);
    assert.deepStrictEqual(answer.answers, { choice: "yes" });

    yield* session.dismissUserInput(RuntimeRequestId.make("request-3"));
    const dismiss = commandOfType(dispatched, 5, "thread.user-input.dismiss");
    assert.strictEqual(dismiss.threadId, threadId);

    const itemId = TurnItemId.make("item-1");
    yield* session.answerSecret(itemId, { type: "save", secret: "s3cr3t-value" });
    assert.deepStrictEqual(secretAnswers, [
      {
        threadId,
        turnItemId: itemId,
        answer: { type: "save", secret: "s3cr3t-value" },
      },
    ]);

    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-test",
    };
    yield* session.setModel(modelSelection);
    const model = commandOfType(dispatched, 6, "thread.model-selection.set");
    assert.deepStrictEqual(model.modelSelection, modelSelection);

    yield* session.setAdvisor({ mode: "auto" });
    const advisor = commandOfType(dispatched, 7, "thread.advisor.set");
    assert.deepStrictEqual(advisor.advisor, { mode: "auto" });

    const createdThreadId = yield* session.newThread(modelSelection);
    const create = commandOfType(dispatched, 8, "thread.create");
    assert.strictEqual(create.threadId, createdThreadId);
    assert.notStrictEqual(createdThreadId, threadId);
    assert.strictEqual(create.projectId, MAESTRO_PROJECT_ID);
    assert.strictEqual(create.title, MAESTRO_THREAD_TITLE);
    assert.strictEqual(create.runtimeMode, "full-access");
    assert.strictEqual(create.branch, null);
    assert.strictEqual(create.worktreePath, null);
    assert.strictEqual(session.threadId, createdThreadId);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect("subscribe requests a bounded snapshot and forwards items in order", () =>
  Effect.gen(function* () {
    const { client, subscribeInputs } = yield* makeFakeClient();
    const session = yield* makeMaestroSession({ connection, client });

    const items = yield* Stream.runCollect(session.subscribe);
    assert.deepStrictEqual(Array.from(items), [
      { kind: "synchronized" },
      { kind: "unknown-event", sequence: 7, eventType: "future.event" },
    ]);
    assert.deepStrictEqual(subscribeInputs, [
      {
        threadId,
        requestCompletionMarker: true,
        acceptBoundedSnapshot: true,
      },
    ]);

    const page = yield* session.loadOlderHistory("cursor-1");
    assert.deepStrictEqual(page, {
      items: [],
      nextCursor: "cursor-0",
      hasMoreHistory: true,
    });
    assert.deepStrictEqual(yield* session.listGlobalSkills, []);
    assert.strictEqual(yield* session.getTurnItem(TurnItemId.make("item-9")), null);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);
