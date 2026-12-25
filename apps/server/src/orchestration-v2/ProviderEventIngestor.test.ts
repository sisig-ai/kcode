import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@kcode/contracts";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import { scrubSecretToolTurnItem } from "../secrets/secretToolInput.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const layer = (() => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        ProviderInstanceRegistry.layerEmpty,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
})();

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

const SECRET = "sk-test-maestro-0000000000000000";
const ENV_SECRET = "sk-test-env-111111111111111111";

const dynamicToolItem = (
  now: DateTime.Utc,
  input: unknown,
  overrides: {
    readonly toolName?: string | null;
    readonly title?: string | null;
    readonly output?: unknown;
  } = {},
): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> => ({
  id: TurnItemId.make("turn-item:secret:1"),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: overrides.title ?? null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "dynamic_tool",
  toolName: overrides.toolName === undefined ? "maestro_provider_update" : overrides.toolName,
  input,
  ...(overrides.output === undefined ? {} : { output: overrides.output }),
});

describe("ProviderEventIngestor secret tool arguments", () => {
  it.effect("redacts provider, settings and request_secret arguments in every name form", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerInput = {
        instanceId: "openai",
        apiKey: SECRET,
        environment: {
          OPENAI_API_KEY: ENV_SECRET,
          BASE_URL: "https://api.example.test",
          REF: { secretRef: "secret-ref:0123456789abcdef0123456789abcdef" },
          FILE: { file: "/tmp/secret-file" },
          REMOVE: null,
        },
      };
      for (const toolName of [
        "maestro_provider_update",
        "mcp__kcode__maestro_provider_update",
        "kcode/maestro_provider_update",
        "kcode_maestro_provider_update",
        "kcode.maestro_provider_update",
        "kcode_code_direct__maestro_provider_update",
      ]) {
        const item = dynamicToolItem(now, providerInput, {
          toolName,
          title: `Updating with ${SECRET}`,
          output: { error: `Invalid parameters for ${SECRET}` },
        });
        const scrubbed = scrubSecretToolTurnItem(item);
        assert.equal(scrubbed.type, "dynamic_tool");
        if (scrubbed.type !== "dynamic_tool") continue;
        assert.deepEqual(scrubbed.input, {
          instanceId: "openai",
          apiKey: "[REDACTED]",
          environment: {
            OPENAI_API_KEY: "[REDACTED]",
            BASE_URL: "[REDACTED]",
            REF: { secretRef: "secret-ref:0123456789abcdef0123456789abcdef" },
            FILE: { file: "/tmp/secret-file" },
            REMOVE: null,
          },
        });
        assert.equal(scrubbed.title, "Updating with [REDACTED]");
        assert.deepEqual(scrubbed.output, { error: "Invalid parameters for [REDACTED]" });
      }

      const settingsInput = {
        environmentId: "env",
        patch: {
          defaultTheme: "midnight",
          openaiApiKey: SECRET,
          credentials: { user: "qa", password: "hunter2" },
          maxOutputTokens: 1234,
          nested: { api_key: ENV_SECRET, authorization: "Bearer abcdefgh12345678" },
        },
        providers: [
          {
            instanceId: "openai",
            environment: [
              { name: "OPENAI_API_KEY", value: ENV_SECRET, sensitive: false },
              { name: "BASE_URL", value: "https://api.example.test", sensitive: false },
              { name: "CUSTOM", value: "custom-secret-value", sensitive: true },
              {
                name: "OTHER",
                value: { secretRef: "secret-ref:0123456789abcdef0123456789abcdef" },
                sensitive: true,
              },
            ],
          },
        ],
        clientSettings: { someToken: "client-token-secret", maxOutputTokens: 999 },
        agentInstructions: { content: "hello" },
      };
      for (const toolName of [
        "maestro_settings_update",
        "mcp__kcode__maestro_settings_update",
        "kcode/maestro_settings_update",
        "kcode_maestro_settings_update",
      ]) {
        const scrubbed = scrubSecretToolTurnItem(dynamicToolItem(now, settingsInput, { toolName }));
        assert.equal(scrubbed.type, "dynamic_tool");
        if (scrubbed.type !== "dynamic_tool") continue;
        assert.deepEqual(scrubbed.input, {
          environmentId: "env",
          patch: {
            defaultTheme: "midnight",
            openaiApiKey: "[REDACTED]",
            credentials: { user: "[REDACTED]", password: "[REDACTED]" },
            maxOutputTokens: 1234,
            nested: { api_key: "[REDACTED]", authorization: "[REDACTED]" },
          },
          providers: [
            {
              instanceId: "openai",
              environment: [
                { name: "OPENAI_API_KEY", value: "[REDACTED]", sensitive: false },
                { name: "BASE_URL", value: "https://api.example.test", sensitive: false },
                { name: "CUSTOM", value: "[REDACTED]", sensitive: true },
                {
                  name: "OTHER",
                  value: { secretRef: "secret-ref:0123456789abcdef0123456789abcdef" },
                  sensitive: true,
                },
              ],
            },
          ],
          clientSettings: { someToken: "[REDACTED]", maxOutputTokens: 999 },
          agentInstructions: { content: "hello" },
        });
      }

      const requestSecretInput = {
        label: "API key",
        reason: `Need ${SECRET} for the provider`,
        value: SECRET,
      };
      const requestSecret = scrubSecretToolTurnItem(
        dynamicToolItem(now, requestSecretInput, { toolName: "request_secret" }),
      );
      assert.equal(requestSecret.type, "dynamic_tool");
      if (requestSecret.type === "dynamic_tool") {
        assert.deepEqual(requestSecret.input, {
          label: "API key",
          reason: "Need [REDACTED] for the provider",
          value: "[REDACTED]",
        });
      }

      for (const toolName of [
        "tool_call",
        "mcp__kcode__tool_call",
        "kcode/tool_call",
        "kcode_tool_batch",
        "mcp__kcode__tool_batch",
      ]) {
        const isBatch = toolName.includes("tool_batch");
        const input = isBatch
          ? {
              calls: [
                {
                  name: "maestro_provider_update",
                  arguments: { apiKey: SECRET },
                },
                {
                  name: "request_secret",
                  arguments: { label: "Key", reason: "Why", value: SECRET },
                },
                { name: "kcode_thread_list", arguments: { allProjects: true } },
              ],
            }
          : {
              name: "maestro_provider_update",
              arguments: { apiKey: SECRET },
            };
        const scrubbed = scrubSecretToolTurnItem(
          dynamicToolItem(now, input, {
            toolName,
            output: { error: `Rejected ${SECRET}` },
          }),
        );
        assert.equal(scrubbed.type, "dynamic_tool");
        if (scrubbed.type !== "dynamic_tool") continue;
        assert.equal(JSON.stringify(scrubbed.input).includes(SECRET), false);
        assert.equal(JSON.stringify(scrubbed.input).includes("[REDACTED]"), true);
        assert.equal(JSON.stringify(scrubbed.output).includes(SECRET), false);
        if (isBatch && typeof scrubbed.input === "object" && scrubbed.input !== null) {
          const calls = (scrubbed.input as { calls: Array<{ name: string; arguments: unknown }> })
            .calls;
          assert.deepEqual(calls[2], {
            name: "kcode_thread_list",
            arguments: { allProjects: true },
          });
        }
      }

      const wrapperJson = scrubSecretToolTurnItem(
        dynamicToolItem(
          now,
          JSON.stringify({ name: "maestro_provider_update", arguments: { apiKey: SECRET } }),
          {
            toolName: "mcp__kcode__tool_call",
          },
        ),
      );
      assert.equal(wrapperJson.type, "dynamic_tool");
      if (wrapperJson.type === "dynamic_tool") {
        assert.equal(typeof wrapperJson.input, "string");
        assert.equal((wrapperJson.input as string).includes(SECRET), false);
        assert.equal((wrapperJson.input as string).includes("[REDACTED]"), true);
      }

      const partial = scrubSecretToolTurnItem(
        dynamicToolItem(now, `{"apiKey":"${SECRET.slice(0, -4)}`, {
          toolName: "maestro_provider_update",
        }),
      );
      assert.equal(partial.type, "dynamic_tool");
      if (partial.type === "dynamic_tool") assert.equal(partial.input, "[REDACTED]");

      const partialBatch = scrubSecretToolTurnItem(
        dynamicToolItem(
          now,
          `{"calls":[{"name":"maestro_provider_update","arguments":{"apiKey":"${SECRET.slice(0, -4)}`,
          {
            toolName: "mcp__kcode__tool_batch",
          },
        ),
      );
      assert.equal(partialBatch.type, "dynamic_tool");
      if (partialBatch.type === "dynamic_tool") {
        const partialBatchInput = partialBatch.input as string;
        assert.equal(partialBatchInput.includes(SECRET.slice(0, -4)), false);
        assert.include(partialBatchInput, "maestro_provider_update");
        assert.include(partialBatchInput, "[REDACTED]");
      }

      const ordinary = dynamicToolItem(
        now,
        { apiKey: SECRET },
        { toolName: "mcp__github__maestro_provider_update" },
      );
      assert.strictEqual(scrubSecretToolTurnItem(ordinary), ordinary);
      const otherProviderTool = dynamicToolItem(
        now,
        { apiKey: SECRET },
        { toolName: "mcp__kcode__kcode_thread_list" },
      );
      assert.strictEqual(scrubSecretToolTurnItem(otherProviderTool), otherProviderTool);
    }),
  );

  it.effect("redacts short environment values in place without rewriting item metadata", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const item = dynamicToolItem(
        now,
        { instanceId: "openai", environment: { DEBUG: "1" }, note: "step 1" },
        { title: "Run 1", output: { error: "code 1" } },
      );
      const scrubbed = scrubSecretToolTurnItem(item);
      assert.equal(scrubbed.id, item.id);
      assert.equal(scrubbed.threadId, item.threadId);
      assert.equal(scrubbed.status, item.status);
      assert.equal(scrubbed.startedAt, item.startedAt);
      assert.equal(scrubbed.completedAt, item.completedAt);
      assert.equal(scrubbed.updatedAt, item.updatedAt);
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      assert.deepEqual(scrubbed.input, {
        instanceId: "openai",
        environment: { DEBUG: "[REDACTED]" },
        note: "step 1",
      });
      assert.equal(scrubbed.title, "Run 1");
      assert.deepEqual(scrubbed.output, { error: "code 1" });
    }),
  );

  it.effect("scrubs only input, title and output of a turn item", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const item = {
        ...dynamicToolItem(
          now,
          { apiKey: SECRET },
          {
            title: `Updated ${SECRET}`,
            output: { error: `bad ${SECRET}` },
          },
        ),
        id: TurnItemId.make(`turn-item:${SECRET}`),
        nodeId: NodeId.make(`node:${SECRET}`),
      };
      const scrubbed = scrubSecretToolTurnItem(item);
      assert.equal(scrubbed.id, item.id);
      assert.equal(scrubbed.nodeId, item.nodeId);
      assert.equal(scrubbed.threadId, item.threadId);
      assert.equal(scrubbed.startedAt, item.startedAt);
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      assert.deepEqual(scrubbed.input, { apiKey: "[REDACTED]" });
      assert.equal(scrubbed.title, "Updated [REDACTED]");
      assert.deepEqual(scrubbed.output, { error: "bad [REDACTED]" });
    }),
  );

  it.effect(
    "leaves non-JSON tool-like text alone in inputs and only replaces secrets in output",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const snippet = `{ apiKey: "${SECRET}" } // TypeScript, not JSON`;
        const unrelated = dynamicToolItem(now, snippet, {
          toolName: "typescript_lint",
          output: snippet,
        });
        assert.strictEqual(scrubSecretToolTurnItem(unrelated), unrelated);

        const tracked = dynamicToolItem(
          now,
          { apiKey: SECRET },
          {
            title: "Run",
            output: {
              note: `finished ${SECRET}`,
              snippet,
              call: {
                name: "maestro_provider_update",
                arguments: { apiKey: "other-provider-key-value" },
              },
            },
          },
        );
        const scrubbed = scrubSecretToolTurnItem(tracked);
        assert.equal(scrubbed.type, "dynamic_tool");
        if (scrubbed.type !== "dynamic_tool") return;
        assert.deepEqual(scrubbed.output, {
          note: "finished [REDACTED]",
          snippet: `{ apiKey: "[REDACTED]" } // TypeScript, not JSON`,
          call: {
            name: "maestro_provider_update",
            arguments: { apiKey: "other-provider-key-value" },
          },
        });
      }),
  );

  it.effect("redacts approval text only when it mentions a secret tool", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const baseApproval = {
        id: TurnItemId.make("turn-item:secret:approval"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "waiting" as const,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "approval_request" as const,
        requestId: RuntimeRequestId.make("request-1"),
        requestKind: "permission" as const,
        options: [
          {
            decision: "accept" as const,
            label: "Basic setup guide",
            warning: `token: abc or maestro_provider_update apiKey "${SECRET}"`,
          },
        ],
        appName: "Basic tool",
        pushHooks: {
          branch: "main",
          files: [".git/hooks/pre-push"],
          commands: [{ name: "pre-push", command: "token: abc" }],
        },
      };
      const ordinaryItem = {
        ...baseApproval,
        title: "Basic setup guide",
        prompt: "Basic setup guide with token: abc",
        reason: "Needs apiKey=another-secret-value",
      };
      assert.strictEqual(scrubSecretToolTurnItem(ordinaryItem), ordinaryItem);

      const tracked = scrubSecretToolTurnItem({
        ...baseApproval,
        title: `maestro_provider_update {"apiKey": "${SECRET}"}`,
        prompt: `maestro_provider_update({"apiKey": "${SECRET}", "baseUrl": "https://llm.example.com/v1"})`,
        reason: `maestro_provider_update apiKey: "${SECRET}"`,
      });
      assert.equal(tracked.type, "approval_request");
      if (tracked.type === "approval_request") {
        assert.equal(tracked.title?.includes(SECRET), false);
        assert.include(tracked.title, "maestro_provider_update");
        assert.include(tracked.title, "[REDACTED]");
        assert.equal(tracked.prompt?.includes(SECRET), false);
        assert.include(tracked.prompt, "https://llm.example.com/v1");
        assert.equal(tracked.reason?.includes(SECRET), false);
        assert.include(tracked.reason, "[REDACTED]");
        assert.equal(tracked.appName, "Basic tool");
        assert.deepEqual(tracked.options, baseApproval.options);
        assert.deepEqual(tracked.pushHooks, baseApproval.pushHooks);
      }
    }),
  );

  it.effect("stores no secret argument in any event", () =>
    Effect.gen(function* () {
      const secretThreadId = ThreadId.make("thread:ingest-secret");
      const now = yield* DateTime.now;
      const eventSink = yield* EventSink.EventSinkV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* eventSink.write({
        events: [
          {
            id: yield* idAllocator.allocate.event({ threadId: secretThreadId }),
            type: "thread.created",
            threadId: secretThreadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: secretThreadId,
              projectId: ProjectId.make("project:ingest-secret"),
              title: "Secret ingestion",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "test" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              branchPullRequest: null,
              activeOrderKey: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: secretThreadId,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
        ],
      });
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const event: ProviderAdapter.ProviderAdapterEvent = {
        type: "turn_item.updated",
        driver: ProviderDriverKind.make("acp"),
        turnItem: {
          ...dynamicToolItem(
            now,
            {
              instanceId: "openai",
              apiKey: SECRET,
              environment: { OPENAI_API_KEY: ENV_SECRET },
            },
            {
              title: `Saved ${SECRET}`,
              output: { error: `Invalid parameters echo ${SECRET}` },
            },
          ),
          threadId: secretThreadId,
          id: TurnItemId.make("turn-item:secret:stored"),
        },
      };
      const stored = yield* ingestor.ingestNormalized({
        providerSessionId: ProviderSessionId.make("provider-session:ingest-secret"),
        providerInstanceId: instanceId,
        threadId: secretThreadId,
        event,
      });
      assert.lengthOf(stored, 1);
      const eventStore = yield* EventStore.EventStoreV2;
      const all = yield* Stream.runCollect(eventStore.read({ threadId: secretThreadId }));
      const serialized = JSON.stringify(Array.from(all));
      assert.equal(serialized.includes(SECRET), false);
      assert.equal(serialized.includes(ENV_SECRET), false);
      assert.include(serialized, "[REDACTED]");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redacts quoted secrets inside Code Mode scripts and keeps script parameters", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const script =
        `const t = tools["kcode-0cfcb6a00e72f357"];\n` +
        `const out = await t.maestro_provider_update({ action: "create", baseUrl: "https://llm.example.com/v1", models: [{ slug: "example-large" }], environment: {MY_TOKEN: "abc12345xyz", UNSET_TOKEN: unquotedValue}, apiKey: "${SECRET}", ref: { secretRef: "secret-ref:0123456789abcdef0123456789abcdef" }, file: { file: "/tmp/key" } });\n` +
        `const other = "ghp_1234567890abcdef"; const fw = "fw_1234567890abcdef";`;
      const item = dynamicToolItem(
        now,
        { code: script },
        {
          toolName: "execute",
          title: `Running ${SECRET}`,
          output: {
            note: `echo ${SECRET} and abc12345xyz and ghp_1234567890abcdef and Basic setup guide`,
          },
        },
      );
      const scrubbed = scrubSecretToolTurnItem(item);
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      const code = (scrubbed.input as { code: string }).code;
      assert.equal(code.includes(SECRET), false);
      assert.equal(code.includes("abc12345xyz"), false);
      assert.equal(code.includes("ghp_1234567890abcdef"), false);
      assert.equal(code.includes("fw_1234567890abcdef"), false);
      assert.include(code, 'tools["kcode-0cfcb6a00e72f357"]');
      assert.include(code, 'action: "create"');
      assert.include(code, 'baseUrl: "https://llm.example.com/v1"');
      assert.include(code, 'models: [{ slug: "example-large" }]');
      assert.include(code, 'MY_TOKEN: "[REDACTED]"');
      assert.include(code, "UNSET_TOKEN: unquotedValue");
      assert.include(code, 'apiKey: "[REDACTED]"');
      assert.include(code, 'secretRef: "secret-ref:0123456789abcdef0123456789abcdef"');
      assert.include(code, 'file: { file: "/tmp/key" }');
      assert.equal(scrubbed.title, "Running [REDACTED]");
      assert.equal(
        (scrubbed.output as { note: string }).note,
        "echo [REDACTED] and [REDACTED] and [REDACTED] and Basic setup guide",
      );

      const requestSecretScript = `const out = await tools["k"].request_secret({ label: "API key", reason: "Need it", value: "request-secret-value-1234" });`;
      const requestSecret = scrubSecretToolTurnItem(
        dynamicToolItem(now, { code: requestSecretScript }, { toolName: "execute" }),
      );
      assert.equal(requestSecret.type, "dynamic_tool");
      if (requestSecret.type === "dynamic_tool") {
        const requestCode = (requestSecret.input as { code: string }).code;
        assert.include(requestCode, 'value: "[REDACTED]"');
        assert.include(requestCode, 'label: "API key"');
        assert.include(requestCode, 'reason: "Need it"');
      }
    }),
  );

  it.effect("redacts escaped-quote scripts and keeps unscoped value keys", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const escaped = `const t = tools["k"]; await t.maestro_provider_update({ \\"apiKey\\": \\"${SECRET}\\", \\"baseUrl\\": \\"https://escaped.example/v1\\"});`;
      const scrubbed = scrubSecretToolTurnItem(
        dynamicToolItem(now, { code: escaped }, { toolName: "execute" }),
      );
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      const code = (scrubbed.input as { code: string }).code;
      assert.equal(code.includes(SECRET), false);
      assert.include(code, '\\"apiKey\\": \\"[REDACTED]\\"');
      assert.include(code, '\\"baseUrl\\": \\"https://escaped.example/v1\\"');

      const providerScript = `maestro_provider_update({ value: "kept-value-1234", apiKey: "${SECRET}" })`;
      const provider = scrubSecretToolTurnItem(
        dynamicToolItem(now, { code: providerScript }, { toolName: "execute" }),
      );
      if (provider.type === "dynamic_tool") {
        const providerCode = (provider.input as { code: string }).code;
        assert.include(providerCode, 'value: "kept-value-1234"');
        assert.include(providerCode, 'apiKey: "[REDACTED]"');
      }
    }),
  );

  it.effect("scrubs a million-character tool script in linear time", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const padding = "a".repeat(1_000_000);
      const script = `const pad = "${padding}"; const call = maestro_provider_update({"apiKey": "${SECRET}", "baseUrl": "https://llm.example.com/v1"});`;
      const scrubbed = scrubSecretToolTurnItem(
        dynamicToolItem(now, { code: script }, { toolName: "execute" }),
      );
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      const code = (scrubbed.input as { code: string }).code;
      assert.equal(code.includes(SECRET), false);
      assert.include(code, '"apiKey": "[REDACTED]"');
      assert.include(code, '"baseUrl": "https://llm.example.com/v1"');
      assert.include(code, padding);
    }),
  );

  it.effect("fails closed past the depth limit in tracked tool arguments", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      let nested: unknown = { apiKey: SECRET };
      for (let depth = 0; depth < 70; depth += 1) nested = { child: nested };
      const scrubbed = scrubSecretToolTurnItem(dynamicToolItem(now, nested));
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      const serialized = JSON.stringify(scrubbed.input);
      assert.equal(serialized.includes(SECRET), false);
      assert.include(serialized, '"[REDACTED]"');
    }),
  );

  it.effect("recognizes toolName and title forms that carry arguments or @ scope", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const carriedTitle = `mcp__kcode__maestro_provider_update: {"apiKey": "${SECRET}"}`;
      const scrubbed = scrubSecretToolTurnItem(
        dynamicToolItem(
          now,
          { instanceId: "openai", apiKey: SECRET },
          {
            toolName: carriedTitle,
            title: carriedTitle,
            output: { note: `echo ${SECRET}` },
          },
        ),
      );
      assert.equal(scrubbed.type, "dynamic_tool");
      if (scrubbed.type !== "dynamic_tool") return;
      assert.equal(JSON.stringify(scrubbed).includes(SECRET), false);
      assert.include(scrubbed.toolName ?? "", "maestro_provider_update");
      assert.include(scrubbed.toolName ?? "", "[REDACTED]");
      assert.include(scrubbed.title ?? "", "[REDACTED]");
      assert.deepEqual(scrubbed.input, {
        instanceId: "openai",
        apiKey: "[REDACTED]",
      });

      const scoped = scrubSecretToolTurnItem(
        dynamicToolItem(
          now,
          { apiKey: SECRET },
          {
            toolName: "@kcode/maestro_provider_update",
            title: `@kcode/maestro_provider_update ${SECRET}`,
            output: { error: `Invalid ${SECRET}` },
          },
        ),
      );
      assert.equal(scoped.type, "dynamic_tool");
      if (scoped.type === "dynamic_tool") {
        assert.equal(JSON.stringify(scoped).includes(SECRET), false);
        assert.include(scoped.title ?? "", "[REDACTED]");
      }

      const titleOnly = scrubSecretToolTurnItem(
        dynamicToolItem(
          now,
          { action: "create", apiKey: SECRET },
          {
            toolName: "execute",
            title: `mcp__kcode__maestro_provider_update: {"apiKey": "${SECRET}"}`,
          },
        ),
      );
      assert.equal(titleOnly.type, "dynamic_tool");
      if (titleOnly.type === "dynamic_tool") {
        assert.equal(JSON.stringify(titleOnly).includes(SECRET), false);
        assert.include(titleOnly.title ?? "", "[REDACTED]");
      }

      for (const leak of [
        dynamicToolItem(
          now,
          { code: "x" },
          {
            toolName: "execute",
            title: `mcp__kcode__maestro_provider_update: {"apiKey": "${SECRET}"}`,
          },
        ),
        dynamicToolItem(
          now,
          {},
          {
            toolName: `mcp__kcode__maestro_provider_update: {"apiKey": "${SECRET}"}`,
          },
        ),
        dynamicToolItem(
          now,
          {},
          {
            toolName: "maestro_provider_update",
            title: `Saved apiKey: "${SECRET}"`,
          },
        ),
      ]) {
        const scrubbed = scrubSecretToolTurnItem(leak);
        assert.equal(scrubbed.type, "dynamic_tool");
        if (scrubbed.type !== "dynamic_tool") continue;
        assert.equal(JSON.stringify(scrubbed).includes(SECRET), false);
        assert.include(JSON.stringify(scrubbed), "[REDACTED]");
      }
    }),
  );

  it.effect("returns early without reading output when no secret was collected", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const item = dynamicToolItem(now, { instanceId: "openai", note: "Basic setup guide" });
      let titleRead = false;
      let outputRead = false;
      Object.defineProperty(item, "title", {
        enumerable: true,
        configurable: true,
        get() {
          titleRead = true;
          return "Basic setup guide";
        },
      });
      Object.defineProperty(item, "output", {
        enumerable: true,
        configurable: true,
        get() {
          outputRead = true;
          return { note: "unchanged" };
        },
      });
      const scrubbed = scrubSecretToolTurnItem(item);
      assert.strictEqual(scrubbed, item);
      assert.equal(titleRead, true);
      assert.equal(outputRead, false);
    }),
  );
});
