import {
  CommandId,
  EnvironmentAuthorizationError,
  GlobalSkillError,
  KeybindingsConfigError,
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  MessageId,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetThreadProjectionError,
  SecretRequestError,
  ServerSettingsError,
  ThreadId,
  type GlobalSkill,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2DispatchCommandResult,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type RunId,
  type RuntimeRequestId,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ThreadAdvisorSettings,
  type TurnItemId,
} from "@kcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as RpcClientError from "effect/rpc/RpcClientError";

import type { MaestroConnection } from "./connection.ts";
import type {
  MaestroDisconnectedError,
  MaestroHistoryPageError,
  MaestroRpcClient,
} from "./rpcClient.ts";

// The wire has no "cli" creation source. "web" is the user-client source the web composer sends,
// and the server treats web/mobile user messages as client messages (held queues resume on them).
const CREATION_SOURCE = "web" as const;

type DispatchFailure =
  | RpcClientError.RpcClientError
  | OrchestrationV2DispatchCommandError
  | EnvironmentAuthorizationError;

/** One older-history page: items oldest-first, plus the cursor for the page before it. */
export interface MaestroHistoryPage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
}

/**
 * The Maestro thread operations the CLI needs, over a MaestroConnection and its RPC client.
 * `threadId` starts at the thread `maestro.ensure` returns and switches when `newThread`
 * creates a fresh conversation; re-read it after a switch and re-subscribe.
 */
export interface MaestroSession {
  readonly threadId: ThreadId;
  readonly origin: string;
  readonly label: string;
  readonly disconnected: Deferred.Deferred<never, MaestroDisconnectedError>;
  readonly serverConfig: Effect.Effect<
    ServerConfig,
    | RpcClientError.RpcClientError
    | KeybindingsConfigError
    | ServerSettingsError
    | EnvironmentAuthorizationError
  >;
  readonly subscribe: Stream.Stream<
    OrchestrationV2ThreadStreamItem,
    | RpcClientError.RpcClientError
    | OrchestrationV2GetThreadProjectionError
    | EnvironmentAuthorizationError
  >;
  readonly loadOlderHistory: (
    cursor: string,
  ) => Effect.Effect<MaestroHistoryPage, MaestroHistoryPageError>;
  readonly getTurnItem: (
    id: TurnItemId,
  ) => Effect.Effect<
    OrchestrationV2TurnItem | null,
    | RpcClientError.RpcClientError
    | OrchestrationV2GetThreadProjectionError
    | EnvironmentAuthorizationError
  >;
  readonly sendMessage: (
    text: string,
    options?: { readonly activeRunId?: RunId },
  ) => Effect.Effect<
    { readonly result: OrchestrationV2DispatchCommandResult; readonly messageId: MessageId },
    DispatchFailure
  >;
  readonly interrupt: (
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly respondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly answerUserInput: (
    requestId: RuntimeRequestId,
    answers: ProviderUserInputAnswers,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly dismissUserInput: (
    requestId: RuntimeRequestId,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly answerSecret: (
    turnItemId: TurnItemId,
    answer: SecretRequestAnswerInput["answer"],
  ) => Effect.Effect<
    void,
    RpcClientError.RpcClientError | SecretRequestError | EnvironmentAuthorizationError
  >;
  readonly setModel: (
    modelSelection: ModelSelection,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly setAdvisor: (
    advisor: ThreadAdvisorSettings,
  ) => Effect.Effect<OrchestrationV2DispatchCommandResult, DispatchFailure>;
  readonly listGlobalSkills: Effect.Effect<
    ReadonlyArray<GlobalSkill>,
    RpcClientError.RpcClientError | GlobalSkillError | EnvironmentAuthorizationError
  >;
  readonly newThread: (modelSelection: ModelSelection) => Effect.Effect<ThreadId, DispatchFailure>;
}

/**
 * Ensures the Maestro thread (`maestro.ensure` returns the latest top-level Maestro thread,
 * creating one only when none exists) and binds the session to it. `modelSelection` is used
 * only when the server has to create that thread.
 */
export const makeMaestroSession = Effect.fn("MaestroSession.make")(function* (input: {
  readonly connection: MaestroConnection;
  readonly client: MaestroRpcClient;
  readonly modelSelection?: ModelSelection;
}) {
  const { client } = input;
  const random = yield* SecureRandom.SecureRandom;
  const ensured = yield* client.maestroEnsure(
    input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection },
  );
  let currentThreadId = ensured.threadId;

  const dispatch = Effect.fn("MaestroSession.dispatch")(function* (
    command: OrchestrationV2Command,
  ) {
    return yield* client.dispatchCommand(command);
  });

  const session: MaestroSession = {
    get threadId() {
      return currentThreadId;
    },
    origin: input.connection.origin,
    label: input.connection.label,
    disconnected: client.disconnected,
    serverConfig: client.serverGetConfig(),
    subscribe: Stream.suspend(() =>
      client.subscribeThread({
        threadId: currentThreadId,
        requestCompletionMarker: true,
        acceptBoundedSnapshot: true,
      }),
    ),
    loadOlderHistory: Effect.fn("MaestroSession.loadOlderHistory")(function* (cursor: string) {
      const page = yield* client.threadHistoryPage(currentThreadId, cursor);
      return {
        items: page.items,
        nextCursor: page.nextCursor,
        hasMoreHistory: page.hasMoreHistory,
      } satisfies MaestroHistoryPage;
    }),
    getTurnItem: Effect.fn("MaestroSession.getTurnItem")(function* (id: TurnItemId) {
      const result = yield* client.getTurnItem({ threadId: currentThreadId, itemId: id });
      return result.item;
    }),
    sendMessage: Effect.fn("MaestroSession.sendMessage")(function* (
      text: string,
      options?: { readonly activeRunId?: RunId },
    ) {
      const messageUuid = yield* random.uuidV4();
      const commandUuid = yield* random.uuidV4();
      // Mirrors the web composer on the wire: start_immediately plus a delivery intent, and the
      // server resolves the intent (steer target, steering capability, preparing gaps queue).
      const running = options?.activeRunId !== undefined;
      const messageId = MessageId.make(messageUuid);
      const result = yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(commandUuid),
        createdBy: "user",
        creationSource: CREATION_SOURCE,
        threadId: currentThreadId,
        messageId,
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: running ? "steer" : "auto",
      });
      return { result, messageId };
    }),
    interrupt: Effect.fn("MaestroSession.interrupt")(function* (runId: RunId) {
      return yield* dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        runId,
        holdQueue: true,
      });
    }),
    respondToApproval: Effect.fn("MaestroSession.respondToApproval")(function* (
      requestId: RuntimeRequestId,
      decision: ProviderApprovalDecision,
      feedback?: string,
    ) {
      return yield* dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      });
    }),
    answerUserInput: Effect.fn("MaestroSession.answerUserInput")(function* (
      requestId: RuntimeRequestId,
      answers: ProviderUserInputAnswers,
    ) {
      return yield* dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        requestId,
        answers,
      });
    }),
    dismissUserInput: Effect.fn("MaestroSession.dismissUserInput")(function* (
      requestId: RuntimeRequestId,
    ) {
      return yield* dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        requestId,
      });
    }),
    answerSecret: Effect.fn("MaestroSession.answerSecret")(function* (
      turnItemId: TurnItemId,
      answer: SecretRequestAnswerInput["answer"],
    ) {
      return yield* client.secretsAnswerRequest({ threadId: currentThreadId, turnItemId, answer });
    }),
    setModel: Effect.fn("MaestroSession.setModel")(function* (modelSelection: ModelSelection) {
      return yield* dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        modelSelection,
      });
    }),
    setAdvisor: Effect.fn("MaestroSession.setAdvisor")(function* (advisor: ThreadAdvisorSettings) {
      return yield* dispatch({
        type: "thread.advisor.set",
        commandId: CommandId.make(yield* random.uuidV4()),
        threadId: currentThreadId,
        advisor,
      });
    }),
    listGlobalSkills: client.globalSkillsSubscribe().pipe(
      Stream.runHead,
      Effect.map((head) =>
        Option.match(head, { onNone: () => [], onSome: (result) => result.skills }),
      ),
    ),
    newThread: Effect.fn("MaestroSession.newThread")(function* (modelSelection: ModelSelection) {
      const threadId = ThreadId.make(yield* random.uuidV4());
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make(yield* random.uuidV4()),
        createdBy: "user",
        creationSource: CREATION_SOURCE,
        threadId,
        projectId: MAESTRO_PROJECT_ID,
        title: MAESTRO_THREAD_TITLE,
        modelSelection,
        runtimeMode: MAESTRO_RUNTIME_MODE,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      currentThreadId = threadId;
      return threadId;
    }),
  };
  return session;
});
