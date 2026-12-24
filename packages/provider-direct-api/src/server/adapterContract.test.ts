import { ProviderDriverKind, ProviderInstanceId } from "@kcode/contracts";
import * as AdapterContract from "@kcode/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HostProcess from "@kcode/shared/HostProcess";

import { makeDirectApiAdapter } from "./adapter.ts";
import {
  blockedResponse,
  dynamicReply,
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  textTurn,
  toolCall,
  usage,
  type FakeDirectApiOptions,
} from "./fakeDirectApi.testkit.ts";
import { makeToolRuntime } from "./tools/runtime.ts";
import type { ModelRequest, WireEvent } from "./types.ts";
import { makeRedactor } from "./wire/redact.ts";

const DRIVER = ProviderDriverKind.make("openaiCompatibleApi");
const INSTANCE = ProviderInstanceId.make("direct-api-contract");
const KEY = "fw_TESTKEY000000000000000000";
const TEST_ENVIRONMENT: NodeJS.ProcessEnv = {
  PATH: HostProcess.Environment.defaultValue().PATH ?? "",
  HOME: HostProcess.Environment.defaultValue().HOME ?? "",
};

const lastUserText = (request: ModelRequest): string => {
  const user = [...request.entries].reverse().find((entry) => entry.role === "user");
  return user?.role === "user" ? user.text : "";
};

const fallback = dynamicReply((request) => `Reply: ${lastUserText(request)}`);

const makeTestAdapter = (options: FakeDirectApiOptions = {}) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ fallback, ...options });
    const tools = yield* makeToolRuntime;
    const adapter = yield* makeDirectApiAdapter({
      driver: DRIVER,
      instanceId: INSTANCE,
      providerLabel: "Test API",
      client: fake.client,
      tools,
      redact: makeRedactor([KEY]),
      maxSteps: 100,
      maxOutputTokens: undefined,
      environment: TEST_ENVIRONMENT,
      contextWindow: (model) => (model === "served-model" ? 128_000 : undefined),
    });
    return { adapter, fake };
  });

AdapterContract.suite("DirectApiAdapter", {
  driver: DRIVER,
  defaultModel: "requested-model",
  layer: FetchHttpClient.layer,
  idle: () => makeTestAdapter(),
  basicTurn: () => makeTestAdapter(),
  multiTurn: () => makeTestAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestAdapter({
        scripts: [
          blockedResponse({
            started,
            onInterrupt: aborted,
            initial: [
              { type: "model", model: "served-model" },
              { type: "text", delta: "partial" },
            ],
            finish: Deferred.await(never).pipe(
              Effect.as<ReadonlyArray<WireEvent>>([
                {
                  type: "done",
                  stopReason: "stop",
                  text: "never",
                  reasoning: [],
                  toolCalls: [],
                  usage: undefined,
                },
              ]),
            ),
          }),
        ],
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        verify: () => Deferred.await(aborted).pipe(Effect.asVoid),
      };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      const { adapter, fake } = yield* makeTestAdapter({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "echo approved" })],
            usage: usage(),
          }),
          reply("Approved in direct API", { model: "served-model", usage: usage() }),
        ],
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        verify: () =>
          Effect.sync(() => {
            if (fake.requests.length !== 2) {
              throw new Error(`expected 2 model requests, got ${fake.requests.length}`);
            }
            const toolEntry = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
            if (toolEntry?.role !== "tool" || toolEntry.isError) {
              throw new Error("expected successful tool result in the second model request");
            }
            if (!toolEntry.output.includes("approved")) {
              throw new Error(
                `expected shell output in tool result, got ${JSON.stringify(toolEntry.output)}`,
              );
            }
          }),
      };
    }),
  turnFailure: () =>
    makeTestAdapter({
      scripts: [errorResponse(fakeError({ kind: "server", detail: "Upstream failure" }))],
    }),
  usageLimitFailure: () =>
    makeTestAdapter({
      scripts: [
        errorResponse(
          fakeError({
            kind: "rate_limit",
            detail: "HTTP 429 rate limited",
            status: 429,
            retryable: false,
            retryAfterMs: 30_000,
          }),
        ),
      ],
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crash = yield* Deferred.make<import("./types.ts").DirectApiError>();
      const { adapter } = yield* makeTestAdapter({
        scripts: [
          blockedResponse({
            started,
            initial: [
              { type: "model", model: "served-model" },
              { type: "text", delta: "partial" },
            ],
            finish: Deferred.await(crash).pipe(Effect.flatMap((error) => Effect.fail(error))),
          }),
        ],
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.succeed(
          crash,
          fakeError({ kind: "network", detail: "Connection closed", status: null }),
        ).pipe(Effect.asVoid),
      };
    }),
  hungOpen: {
    unsupported: "Direct API sessions open without a network handshake.",
  },
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makeTestAdapter({
        scripts: [
          blockedResponse({
            started,
            finish: Deferred.await(gate).pipe(
              Effect.as<ReadonlyArray<WireEvent>>([
                { type: "model", model: "served-model" },
                { type: "text", delta: "initial reply" },
                {
                  type: "done",
                  stopReason: "stop",
                  text: "initial reply",
                  reasoning: [],
                  toolCalls: [],
                  usage: usage(),
                },
              ]),
            ),
          }),
          reply("steered reply", { model: "served-model", usage: usage() }),
        ],
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        steerText: "Follow-up steer",
        afterSteer: Deferred.succeed(gate, undefined).pipe(Effect.asVoid),
        verify: (harness) =>
          Effect.sync(() => {
            if (fake.requests.length !== 2) {
              throw new Error(`expected 2 model requests after steer, got ${fake.requests.length}`);
            }
            const steered = fake.requests[1]!.entries.filter((entry) => entry.role === "user");
            const last = steered[steered.length - 1];
            if (last?.role !== "user" || last.text !== "Follow-up steer") {
              throw new Error("expected the steer to be appended as the next user entry");
            }
            const statuses = harness.eventsOf("steer.updated").map((event) => event.status);
            if (!statuses.includes("pending") || !statuses.includes("completed")) {
              throw new Error(
                `expected pending and completed steer events, got ${statuses.join(",")}`,
              );
            }
          }),
      };
    }),
  rollbackThread: () =>
    Effect.gen(function* () {
      const { adapter, fake } = yield* makeTestAdapter();
      return {
        adapter,
        verify: () =>
          Effect.sync(() => {
            if (fake.requests.length !== 2) {
              throw new Error(`expected 2 model requests, got ${fake.requests.length}`);
            }
            if (fake.requests[1]!.entries.length !== 1) {
              throw new Error(
                `expected only the post-rollback user entry, got ${JSON.stringify(fake.requests[1]!.entries)}`,
              );
            }
            const entry = fake.requests[1]!.entries[0];
            if (entry?.role !== "user" || entry.text !== "Turn after rollback") {
              throw new Error(
                `unexpected post-rollback entries: ${JSON.stringify(fake.requests[1]!.entries)}`,
              );
            }
          }),
      };
    }),
  forkThread: {
    unsupported: "Direct API sessions host one thread; fork coverage lives in adapter.test.ts.",
  },
});
