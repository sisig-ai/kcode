import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@kcode/provider-testing/TestProviderHost";

import { AnthropicCompatibleDriver, OpenAICompatibleDriver } from "./driver.ts";

const KEY = "fw_TESTKEY000000000000000000";

const modelsResponse = (
  request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify({ data: [{ id: "zeta" }, { id: "alpha" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

const layerTest = Layer.mergeAll(
  TestProviderHost.layer({
    cwd: "/machine",
    settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
    runBackgroundWork: false,
  }),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  IdAllocator.layer,
  McpProviderSessions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => Effect.succeed(modelsResponse(request))),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("direct API drivers", () => {
  it("exposes both drivers without a default instance", () => {
    expect(OpenAICompatibleDriver.driverKind).toBe("openaiCompatibleApi");
    expect(AnthropicCompatibleDriver.driverKind).toBe("anthropicCompatibleApi");
    expect(OpenAICompatibleDriver.metadata).toEqual({
      displayName: "OpenAI Compatible",
      supportsMultipleInstances: true,
      hasDefaultInstance: false,
    });
    expect(AnthropicCompatibleDriver.metadata).toEqual({
      displayName: "Anthropic Compatible",
      supportsMultipleInstances: true,
      hasDefaultInstance: false,
    });
    expect(OpenAICompatibleDriver.defaultConfig().baseUrl).toBe("");
    expect(OpenAICompatibleDriver.defaultConfig().enabled).toBe(true);
    expect(AnthropicCompatibleDriver.defaultConfig().authHeader).toBe("x-api-key");
  });

  it.layer(layerTest)("creates configured instances and refreshes their snapshots", (it) => {
    it.effect("creates an OpenAI Compatible instance", () =>
      Effect.gen(function* () {
        const instance = yield* OpenAICompatibleDriver.create({
          instanceId: ProviderInstanceId.make("direct_api_openai_test"),
          displayName: "My Endpoint",
          accentColor: "#abcdef",
          environment: [],
          enabled: true,
          config: {
            ...OpenAICompatibleDriver.defaultConfig(),
            baseUrl: "https://api.test/v1",
            apiKey: KEY,
          },
        });
        expect(instance.driverKind).toBe("openaiCompatibleApi");
        expect(instance.continuationIdentity.continuationKey).toBe(
          "openaiCompatibleApi:instance:direct_api_openai_test",
        );
        expect(instance.displayName).toBe("My Endpoint");
        expect(instance.accentColor).toBe("#abcdef");
        expect(instance.enabled).toBe(true);
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth).toEqual({ status: "authenticated" });
        expect(snapshot.models.map((model) => model.slug)).toEqual(["alpha", "zeta"]);
        expect(snapshot.displayName).toBe("My Endpoint");
        expect(instance.orchestrationAdapter).toBeDefined();
        expect(instance.textGeneration).toBeDefined();
      }),
    );

    it.effect("resolves context windows from settings and defaults", () =>
      Effect.gen(function* () {
        const instance = yield* OpenAICompatibleDriver.create({
          instanceId: ProviderInstanceId.make("direct_api_openai_context"),
          displayName: "Context Endpoint",
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: {
            ...OpenAICompatibleDriver.defaultConfig(),
            baseUrl: "https://api.test/v1",
            apiKey: KEY,
            contextWindow: "200000",
          },
        });
        const session = yield* Effect.scoped(
          instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread:driver-context"),
            providerSessionId: ProviderSessionId.make("session:driver-context"),
            modelSelection: { instanceId: instance.instanceId, model: "alpha" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/machine",
            },
          }),
        );
        expect(
          session.getModelContextWindow?.({ instanceId: instance.instanceId, model: "alpha" }),
        ).toBe(200_000);

        const defaults = yield* OpenAICompatibleDriver.create({
          instanceId: ProviderInstanceId.make("direct_api_openai_defaults"),
          displayName: undefined,
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: {
            ...OpenAICompatibleDriver.defaultConfig(),
            baseUrl: "https://api.test/v1",
            apiKey: KEY,
          },
        });
        const defaultSession = yield* Effect.scoped(
          defaults.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread:driver-defaults"),
            providerSessionId: ProviderSessionId.make("session:driver-defaults"),
            modelSelection: { instanceId: defaults.instanceId, model: "alpha" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/machine",
            },
          }),
        );
        expect(
          defaultSession.getModelContextWindow?.({
            instanceId: defaults.instanceId,
            model: "alpha",
          }),
        ).toBe(128_000);
      }),
    );

    it.effect("creates an Anthropic Compatible instance", () =>
      Effect.gen(function* () {
        const instance = yield* AnthropicCompatibleDriver.create({
          instanceId: ProviderInstanceId.make("direct_api_anthropic_test"),
          displayName: undefined,
          accentColor: undefined,
          environment: [],
          enabled: true,
          config: {
            ...AnthropicCompatibleDriver.defaultConfig(),
            baseUrl: "https://api.test/inference",
            apiKey: KEY,
          },
        });
        expect(instance.driverKind).toBe("anthropicCompatibleApi");
        yield* instance.snapshot.refresh;
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth).toEqual({ status: "authenticated" });
        expect(snapshot.displayName).toBe("Anthropic Compatible");
      }),
    );
  });
});
