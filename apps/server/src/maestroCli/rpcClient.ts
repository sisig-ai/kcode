import {
  EnvironmentAuthorizationError,
  GlobalSkillError,
  KeybindingsConfigError,
  MaestroEnsureError,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadHistoryPage,
  SecretRequestError,
  ServerSettingsError,
  WS_METHODS,
  WsRpcGroup,
  type GlobalSkillListResult,
  type MaestroEnsureInput,
  type MaestroEnsureResult,
  type OrchestrationV2Command,
  type OrchestrationV2DispatchCommandResult,
  type OrchestrationV2GetTurnItemInput,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadStreamItem,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ThreadId,
} from "@kcode/contracts";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import type { MaestroConnection } from "./connection.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";
// Any decoded frame counts as liveness; 15s without one means the server stopped answering.
const PING_TIMEOUT = "15 seconds";
const HISTORY_TIMEOUT = "30 seconds";

export class MaestroRpcConnectError extends Schema.TaggedError<MaestroRpcConnectError>()(
  "MaestroRpcConnectError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Could not connect to the KCode server at ${this.origin}. Check that it is running, that the token matches it (pass --token or set KCODE_TOKEN), and that this CLI is not older than the server.`;
  }
}

export class MaestroDisconnectedError extends Schema.TaggedError<MaestroDisconnectedError>()(
  "MaestroDisconnectedError",
  { origin: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Connection to the KCode server at ${this.origin} dropped.`;
  }
}

export class MaestroHistoryPageError extends Schema.TaggedError<MaestroHistoryPageError>()(
  "MaestroHistoryPageError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Could not load older history from the KCode server at ${this.origin}.`;
  }
}

type RpcFailure<Specific> = RpcClientError.RpcClientError | Specific;

/**
 * The slice of the server RPC surface the Maestro CLI uses, over one WebSocket. `disconnected`
 * fails with MaestroDisconnectedError when the socket drops after connecting, so the UI can
 * exit instead of waiting on streams that will never emit again.
 */
export interface MaestroRpcClient {
  readonly disconnected: Deferred.Deferred<never, MaestroDisconnectedError>;
  readonly maestroEnsure: (
    input: MaestroEnsureInput,
  ) => Effect.Effect<
    MaestroEnsureResult,
    RpcFailure<MaestroEnsureError | EnvironmentAuthorizationError>
  >;
  readonly serverGetConfig: () => Effect.Effect<
    ServerConfig,
    RpcFailure<KeybindingsConfigError | ServerSettingsError | EnvironmentAuthorizationError>
  >;
  readonly dispatchCommand: (
    command: OrchestrationV2Command,
  ) => Effect.Effect<
    OrchestrationV2DispatchCommandResult,
    RpcFailure<OrchestrationV2DispatchCommandError | EnvironmentAuthorizationError>
  >;
  readonly subscribeThread: (
    input: OrchestrationV2SubscribeThreadInput,
  ) => Stream.Stream<
    OrchestrationV2ThreadStreamItem,
    RpcFailure<OrchestrationV2GetThreadProjectionError | EnvironmentAuthorizationError>
  >;
  readonly getTurnItem: (
    input: OrchestrationV2GetTurnItemInput,
  ) => Effect.Effect<
    OrchestrationV2GetTurnItemResult,
    RpcFailure<OrchestrationV2GetThreadProjectionError | EnvironmentAuthorizationError>
  >;
  readonly globalSkillsSubscribe: () => Stream.Stream<
    GlobalSkillListResult,
    RpcFailure<GlobalSkillError | EnvironmentAuthorizationError>
  >;
  readonly secretsAnswerRequest: (
    input: SecretRequestAnswerInput,
  ) => Effect.Effect<void, RpcFailure<SecretRequestError | EnvironmentAuthorizationError>>;
  readonly threadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, MaestroHistoryPageError>;
}

/** The /ws URL for an origin: http becomes ws, https becomes wss, protocol 2 is requested. */
const buildSocketUrl = (origin: string): string => {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const path = url.pathname.replace(/\/+$/u, "");
  url.pathname = `${path}/ws`;
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return url.toString();
};

/**
 * Opens the WsRpcGroup client over a Node WebSocket, scoped to the caller. The bearer rides
 * the upgrade as a header (NodeSocket passes headers to the global WebSocket). No reconnect:
 * the CLI reports the drop through `disconnected` and exits.
 */
export const makeMaestroRpcClient = Effect.fn("MaestroRpcClient.make")(function* (
  connection: MaestroConnection,
) {
  const connected = yield* Deferred.make<void>();
  const disconnected = yield* Deferred.make<never, MaestroDisconnectedError>();
  const hooks = RpcClient.ConnectionHooks.of({
    onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
    onDisconnect: Deferred.fail(
      disconnected,
      new MaestroDisconnectedError({ origin: connection.origin }),
    ).pipe(Effect.asVoid),
  });
  const layerProtocol = RpcClient.layerProtocolSocket({
    pingTimeout: PING_TIMEOUT,
    retryTransientErrors: false,
    retryPolicy: Schedule.recurs(0),
  }).pipe(
    Layer.provide(
      Socket.layerWebSocket(buildSocketUrl(connection.origin), {
        openTimeout: SOCKET_OPEN_TIMEOUT,
        headers: { authorization: `Bearer ${Redacted.value(connection.token)}` },
      }).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)),
    ),
    Layer.provide(RpcSerialization.layerJson),
    Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, hooks)),
  );
  const protocolContext = yield* Layer.build(layerProtocol);
  yield* Deferred.await(connected).pipe(
    Effect.raceFirst(Deferred.await(disconnected)),
    Effect.timeout(SOCKET_OPEN_TIMEOUT),
    Effect.mapError((cause) => new MaestroRpcConnectError({ origin: connection.origin, cause })),
  );
  const rpc = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocolContext));

  const threadHistoryPage = Effect.fn("MaestroRpcClient.threadHistoryPage")(
    function* (threadId: ThreadId, cursor: string) {
      const client = yield* HttpClient.HttpClient;
      const request = HttpClientRequest.get(
        `${connection.origin}/api/orchestration/threads/${encodeURIComponent(threadId)}/history?cursor=${encodeURIComponent(cursor)}`,
      ).pipe(
        HttpClientRequest.bearerToken(Redacted.value(connection.token)),
        HttpClientRequest.setHeader(
          ORCHESTRATION_PROTOCOL_HEADER,
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        ),
      );
      return yield* client
        .execute(request)
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
          ),
          Effect.timeout(HISTORY_TIMEOUT),
        );
    },
    (effect) => effect.pipe(Effect.provide(FetchHttpClient.layer)),
  );

  return {
    disconnected,
    maestroEnsure: (input) => rpc[WS_METHODS.maestroEnsure](input),
    serverGetConfig: () => rpc[WS_METHODS.serverGetConfig]({}),
    dispatchCommand: (command) => rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command),
    subscribeThread: (input) => rpc[ORCHESTRATION_V2_WS_METHODS.subscribeThread](input),
    getTurnItem: (input) => rpc[ORCHESTRATION_V2_WS_METHODS.getTurnItem](input),
    globalSkillsSubscribe: () => rpc[WS_METHODS.globalSkillsSubscribe]({}),
    secretsAnswerRequest: (input) => rpc[WS_METHODS.secretsAnswerRequest](input),
    threadHistoryPage: (threadId, cursor) =>
      threadHistoryPage(threadId, cursor).pipe(
        Effect.mapError(
          (cause) => new MaestroHistoryPageError({ origin: connection.origin, cause }),
        ),
      ),
  } satisfies MaestroRpcClient;
});
