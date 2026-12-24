import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type CustomModelSetting } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { AnthropicCompatibleSettings, OpenAICompatibleSettings } from "../settings.ts";
import { createModelSelection } from "@kcode/shared/model";
import { COMPACT_SLASH_COMMAND } from "@kcode/provider-core/server/snapshotProbe";

import { DEFAULT_CONTEXT_WINDOW } from "./compaction.ts";
import { resolveDirectApiConnection } from "./connection.ts";
import {
  checkDirectApiProviderStatus,
  buildInitialDirectApiProviderSnapshot,
  directApiEffort,
  resolveContextWindow,
} from "./status.ts";
import type { DirectApiProtocol } from "./types.ts";
import { makeDirectApiClient } from "./wire/client.ts";
import { makeRedactor } from "./wire/redact.ts";

const KEY = "fw_TESTKEY000000000000000000";
const decodeOpenAI = Schema.decodeSync(OpenAICompatibleSettings);
const decodeAnthropic = Schema.decodeSync(AnthropicCompatibleSettings);

type Handler = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const fakeLayer = (handler: Handler) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const textResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: string,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(body, { status, headers: { "content-type": "application/json" } }),
  );

const settingsOf = (
  protocol: DirectApiProtocol,
  overrides: Record<string, unknown> = {},
  customModels: ReadonlyArray<CustomModelSetting> = [],
) => {
  const input = {
    baseUrl: "https://api.test/v1",
    apiKey: KEY,
    customModels,
    ...overrides,
  };
  return protocol === "openai" ? decodeOpenAI(input) : decodeAnthropic(input);
};

const check = (input: {
  readonly protocol?: DirectApiProtocol;
  readonly settings: ReturnType<typeof settingsOf>;
  readonly handler: Handler;
  readonly displayName?: string;
  readonly providerLabel?: string;
}) =>
  Effect.gen(function* () {
    const providerLabel = input.providerLabel ?? "OpenAI Compatible";
    const settings = input.settings;
    const connection = resolveDirectApiConnection(
      input.protocol ?? "openai",
      settings,
      input.displayName,
    );
    const client = yield* makeDirectApiClient(connection, {
      redact: makeRedactor([KEY]),
    }).pipe(Effect.provide(fakeLayer(input.handler)));
    const contextWindows = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const snapshot = yield* checkDirectApiProviderStatus({
      settings,
      client,
      providerLabel,
      contextWindows,
    });
    return { snapshot, contextWindows };
  });

describe("direct API provider status", () => {
  it.effect("reports disabled without probing", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { snapshot } = yield* check({
        settings: settingsOf("openai", { enabled: false }),
        handler: () => {
          calls += 1;
          return Effect.die("unexpected request");
        },
      });
      expect(snapshot.status).toBe("disabled");
      expect(snapshot.installed).toBe(false);
      expect(snapshot.enabled).toBe(false);
      expect(calls).toBe(0);
    }),
  );

  it.effect("reports a missing base URL as an error without probing", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { snapshot } = yield* check({
        settings: settingsOf("openai", { baseUrl: "" }),
        handler: () => {
          calls += 1;
          return Effect.die("unexpected request");
        },
      });
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(false);
      expect(snapshot.version).toBeNull();
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.message).toBe("Set the base URL in this provider's settings.");
      expect(calls).toBe(0);
    }),
  );

  it.effect("reports an invalid base URL as not installed", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { snapshot } = yield* check({
        settings: settingsOf("anthropic", { baseUrl: "ftp://api.test" }),
        protocol: "anthropic",
        providerLabel: "Anthropic Compatible",
        handler: () => {
          calls += 1;
          return Effect.die("unexpected request");
        },
      });
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(false);
      expect(snapshot.message).toBe("Set the base URL in this provider's settings.");
      expect(calls).toBe(0);
    }),
  );

  it.effect("reports an unresolved API key secret as an error without probing", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { snapshot } = yield* check({
        settings: settingsOf("openai", {
          apiKey: { provider: "vault", reference: "op://private/key" },
        }),
        handler: () => {
          calls += 1;
          return Effect.die("unexpected request");
        },
      });
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.message).toContain("API key");
      expect(calls).toBe(0);
    }),
  );

  it.effect("lists discovered models sorted and capped and records context windows", () =>
    Effect.gen(function* () {
      const discovered = Array.from({ length: 205 }, (_, index) => ({
        id: `m${String(index).padStart(3, "0")}`,
        context_length: index === 0 || index === 204 ? 128_000 : undefined,
        supports_chat: true,
        supports_tools: true,
      }));
      const headers: Array<Readonly<Record<string, string | undefined>>> = [];
      const { snapshot, contextWindows } = yield* check({
        settings: settingsOf("openai"),
        providerLabel: "OpenAI Compatible",
        handler: (request) =>
          Effect.sync(() => {
            headers.push(request.headers);
            return jsonResponse(request, 200, { data: discovered });
          }),
      });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBeNull();
      expect(snapshot.auth).toEqual({ status: "authenticated" });
      expect(snapshot.displayName).toBe("OpenAI Compatible");
      expect(snapshot.showInteractionModeToggle).toBe(true);
      expect(snapshot.reportsContextWindow).toBe(true);
      expect(snapshot.supportsConversationRollback).toBe(true);
      expect(snapshot.supportedRuntimeModes).toEqual([
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      expect(snapshot.supportsTextGeneration).toBe(true);
      expect(snapshot.slashCommands).toEqual([COMPACT_SLASH_COMMAND]);
      expect(snapshot.models).toHaveLength(200);
      for (const model of snapshot.models) {
        expect(model.capabilities?.optionDescriptors).toEqual([
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            currentValue: "default",
            options: [
              { id: "default", label: "Provider default", isDefault: true },
              { id: "none", label: "Off" },
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
              { id: "max", label: "Max" },
            ],
          },
        ]);
      }
      expect(snapshot.models[0]?.slug).toBe("m000");
      expect(snapshot.models[199]?.slug).toBe("m199");
      expect(snapshot.models.every((model) => model.isCustom === false)).toBe(true);
      expect(headers[0]?.authorization).toBe(`Bearer ${KEY}`);
      expect(headers[0]?.["x-api-key"]).toBeUndefined();
      const windows = yield* Ref.get(contextWindows);
      expect(windows.get("m000")).toBe(128_000);
      expect(windows.get("m204")).toBe(128_000);
      expect(windows.has("m001")).toBe(false);
    }),
  );

  it.effect("uses only configured custom models when present", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai", {}, [{ slug: "auto", name: "Nexus Auto" }, "extra"]),
        handler: (request) =>
          Effect.succeed(jsonResponse(request, 200, { data: [{ id: "alpha" }, { id: "beta" }] })),
      });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.models.map((model) => [model.slug, model.name, model.isCustom])).toEqual([
        ["auto", "Nexus Auto", true],
        ["extra", "extra", true],
      ]);
      for (const model of snapshot.models) {
        expect(model.capabilities?.optionDescriptors?.[0]?.id).toBe("reasoningEffort");
      }
    }),
  );

  it("maps the reasoning option to an effort and ignores defaults and unknown values", () => {
    const instanceId = ProviderInstanceId.make("direct-api-status");
    const effort = (value?: string) =>
      directApiEffort(
        createModelSelection(
          instanceId,
          "model-a",
          value === undefined ? undefined : [{ id: "reasoningEffort", value }],
        ),
      );
    expect(effort()).toBeUndefined();
    expect(effort("default")).toBeUndefined();
    expect(effort("unknown")).toBeUndefined();
    expect(effort("none")).toBe("none");
    expect(effort("low")).toBe("low");
    expect(effort("medium")).toBe("medium");
    expect(effort("high")).toBe("high");
    expect(effort("xhigh")).toBe("xhigh");
    expect(effort("max")).toBe("max");
  });

  it("prefers the configured context window, then the reported one, then the default", () => {
    const reported = new Map([["model-a", 200_000]]);
    const base = { baseUrl: "https://api.test/v1" };
    expect(
      resolveContextWindow({
        settings: settingsOf("openai", { ...base, contextWindow: "64000" }),
        contextWindows: reported,
        model: "model-a",
      }),
    ).toBe(64_000);
    expect(
      resolveContextWindow({
        settings: settingsOf("openai", base),
        contextWindows: reported,
        model: "model-a",
      }),
    ).toBe(200_000);
    expect(
      resolveContextWindow({
        settings: settingsOf("openai", base),
        contextWindows: reported,
        model: "model-b",
      }),
    ).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(
      resolveContextWindow({
        settings: { contextWindow: "not-a-number" },
        contextWindows: reported,
        model: "model-a",
      }),
    ).toBe(200_000);
  });

  it.effect("treats a missing models endpoint as ready with unknown auth", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai"),
        handler: (request) =>
          Effect.succeed(jsonResponse(request, 404, { error: { message: "not found" } })),
      });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.message).toBeUndefined();
    }),
  );

  it.effect("treats an unreadable models reply as ready with unknown auth", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai"),
        handler: (request) => Effect.succeed(textResponse(request, 200, "not json")),
      });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unknown" });
    }),
  );

  it.effect("marks a 401 as unauthenticated without exposing the key", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai"),
        handler: (request) =>
          Effect.succeed(
            jsonResponse(request, 401, {
              error: {
                message: `The API key ${KEY} is invalid.`,
                code: "UNAUTHORIZED",
                type: "error",
              },
            }),
          ),
      });
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unauthenticated" });
      expect(snapshot.message).toContain("rejected the API key (HTTP 401)");
      expect(snapshot.message).not.toContain(KEY);
      expect(snapshot.message).toContain("[REDACTED]");
    }),
  );

  it.effect("sends x-api-key for Anthropic by default and Bearer when selected", () =>
    Effect.gen(function* () {
      const seen: Array<Readonly<Record<string, string | undefined>>> = [];
      const handler: Handler = (request) =>
        Effect.sync(() => {
          seen.push(request.headers);
          return jsonResponse(request, 200, { data: [{ id: "model-a" }] });
        });
      yield* check({
        settings: settingsOf("anthropic"),
        protocol: "anthropic",
        providerLabel: "Anthropic Compatible",
        handler,
      });
      yield* check({
        settings: settingsOf("anthropic", { authHeader: "bearer" }),
        protocol: "anthropic",
        providerLabel: "Anthropic Compatible",
        handler,
      });
      expect(seen[0]?.["x-api-key"]).toBe(KEY);
      expect(seen[0]?.authorization).toBeUndefined();
      expect(seen[0]?.["anthropic-version"]).toBe("2023-06-01");
      expect(seen[1]?.authorization).toBe(`Bearer ${KEY}`);
      expect(seen[1]?.["x-api-key"]).toBeUndefined();
    }),
  );

  it.effect("reports a network failure as an error without exposing the key", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai"),
        displayName: "My Endpoint",
        handler: (request) =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                cause: new Error(`connect failed with ${KEY}`),
              }),
            }),
          ),
      });
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.message).toContain("Couldn't reach My Endpoint");
      expect(snapshot.message).not.toContain(KEY);
    }),
  );

  it.effect("reports unknown auth when no API key is set", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        settings: settingsOf("openai", { apiKey: "" }),
        handler: (request) =>
          Effect.succeed(jsonResponse(request, 200, { data: [{ id: "model-a" }] })),
      });
      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.auth).toEqual({ status: "unknown" });
      expect(snapshot.models.map((model) => model.slug)).toEqual(["model-a"]);
    }),
  );

  it.effect("builds a pending snapshot only after configuration checks pass", () =>
    Effect.gen(function* () {
      const pending = yield* buildInitialDirectApiProviderSnapshot({
        settings: settingsOf("openai"),
        providerLabel: "OpenAI Compatible",
      });
      expect(pending.status).toBe("warning");
      expect(pending.installed).toBe(true);
      expect(pending.checkedAt).toBeDefined();
      const invalid = yield* buildInitialDirectApiProviderSnapshot({
        settings: settingsOf("openai", { baseUrl: "" }),
        providerLabel: "OpenAI Compatible",
      });
      expect(invalid.status).toBe("error");
      expect(invalid.installed).toBe(false);
    }),
  );
});
