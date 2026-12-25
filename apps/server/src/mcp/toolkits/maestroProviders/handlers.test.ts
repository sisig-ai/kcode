import {
  AgentRole,
  type AuthMcpClientAccess,
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  type ManagedPolicyDocument,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  resolveProviderInstanceEnabled,
  SecretRef,
  SecretRequestError,
  SUITES_PROJECT_ID,
  ThreadId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ProviderInstanceRegistryMutator from "../../../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as MaestroProvidersHandlers from "./handlers.ts";
import { MaestroProvidersToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:maestro-providers");
const callerThreadId = ThreadId.make("thread:maestro-providers");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const API_KEY = "sk-test-maestro-0000000000000000";
const API_KEY_2 = "sk-test-maestro-1111111111111111";
const REF_KEY = "sk-test-maestro-ref-2222222222222222";
const FILE_KEY = "sk-test-maestro-file-3333333333333333";

const READ = "maestro_providers_read" as const;
const UPDATE = "maestro_provider_update" as const;

interface HarnessOptions {
  readonly projectId?: ProjectId;
  readonly client?: McpInvocationContext.McpClientCaller;
  readonly runtimeMode?: RuntimeMode;
  readonly managedPolicy?: ManagedPolicyDocument;
  readonly refs?: Readonly<Record<string, string>>;
  readonly files?: Readonly<Record<string, string>>;
  readonly neverRefresh?: boolean;
  readonly onRefresh?: Deferred.Deferred<void>;
  readonly refreshedModels?: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  readonly messages?: Readonly<Record<string, string>>;
}

const scopeOf = (options: HarnessOptions): McpInvocationContext.McpInvocationScope => {
  const projectId = options.projectId ?? MAESTRO_PROJECT_ID;
  return {
    environmentId,
    requestNamespace: `provider-session:${callerThreadId}`,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 0,
    thread:
      options.client === undefined
        ? {
            threadId: callerThreadId,
            providerSessionId: "provider-session",
            providerInstanceId: PROVIDER_INSTANCE_ID,
          }
        : undefined,
    client: options.client,
    ...(projectId === MAESTRO_PROJECT_ID ? { maestro: true } : {}),
  };
};

const linkedClient = (
  agentRole?: AgentRole,
  access: AuthMcpClientAccess = "full-access",
): McpInvocationContext.McpClientCaller => ({
  sessionId: "session:linked",
  label: "KCode · Laptop",
  access,
  linked: true,
  senderThread: {
    environmentId: EnvironmentId.make("environment:linked"),
    threadId: ThreadId.make("thread:linked-maestro"),
    title: "Maestro",
    ...(agentRole === undefined ? {} : { agentRole }),
  },
});

const seedThreadState = (projectId: ProjectId) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:maestro-providers"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Providers",
          workspaceRoot: "/workspace/maestro-providers",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const runId = RunId.make("run:maestro-providers");
      const shell = {
        ...liveThreadShell(callerThreadId, {
          runtimeMode: "full-access",
        }),
        projectId,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:thread:maestro-providers"),
            type: "thread.created",
            threadId: callerThreadId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make("seed:run:maestro-providers"),
            type: "run.created",
            threadId: callerThreadId,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: {
              id: runId,
              threadId: callerThreadId,
              ordinal: 1,
              providerInstanceId: PROVIDER_INSTANCE_ID,
              modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: MessageId.make("msg:maestro-providers:1"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: DateTime.makeUnsafe(0),
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
    }),
  );

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const scope = scopeOf(options);
    const threadProjectId = options.projectId ?? MAESTRO_PROJECT_ID;
    const consumedRefs: Array<{ readonly ref: string; readonly projectId: string }> = [];
    const fileReads: string[] = [];
    const removedFiles: string[] = [];
    const logs: string[] = [];
    const refs = new Map(Object.entries(options.refs ?? {}));
    const files = new Map(Object.entries(options.files ?? {}));
    const refreshCalls: Array<ProviderInstanceId> = [];
    const refreshUsageCalls: Array<ProviderInstanceId | undefined> = [];
    const reconcileCalls: Array<ProviderInstanceConfigMap> = [];

    const makeSnapshot = (
      instanceId: ProviderInstanceId,
      instance: ProviderInstanceConfig,
    ): ServerProvider => {
      const config =
        instance.config !== null &&
        typeof instance.config === "object" &&
        !Array.isArray(instance.config)
          ? (instance.config as Record<string, unknown>)
          : {};
      const customModels = Array.isArray(config.customModels) ? config.customModels : [];
      const models = customModels.flatMap((raw): ReadonlyArray<{ slug: string; name: string }> => {
        if (typeof raw === "string") return [{ slug: raw, name: raw }];
        if (
          raw !== null &&
          typeof raw === "object" &&
          typeof (raw as { slug?: unknown }).slug === "string"
        ) {
          const slug = (raw as { slug: string }).slug;
          const name =
            typeof (raw as { name?: unknown }).name === "string"
              ? (raw as { name: string }).name
              : slug;
          return [{ slug, name }];
        }
        return [];
      });
      const enabled = resolveProviderInstanceEnabled(instance);
      const message = options.messages?.[instanceId];
      return {
        instanceId,
        driver: instance.driver,
        enabled,
        installed: true,
        version: "test",
        status: enabled ? "ready" : "warning",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        ...(message === undefined ? {} : { message }),
        models: models.map(({ slug, name }) => ({
          slug,
          name,
          isCustom: true,
          capabilities: null,
        })),
        slashCommands: [],
        skills: [],
      };
    };

    const configMapRef = yield* Ref.make<ProviderInstanceConfigMap>({});
    const snapshotsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ServerProvider>>(
      new Map(),
    );
    const currentProviders = () =>
      Ref.get(snapshotsRef).pipe(Effect.map((map) => Array.from(map.values())));

    const mutator = ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator.of({
      reconcile: (configMap) =>
        Effect.gen(function* () {
          reconcileCalls.push(configMap);
          yield* Ref.set(configMapRef, configMap);
          yield* Ref.set(
            snapshotsRef,
            new Map(
              Object.entries(configMap).map(([id, instance]) => [
                id as ProviderInstanceId,
                makeSnapshot(id as ProviderInstanceId, instance),
              ]),
            ),
          );
        }),
      reloadSecrets: () => Effect.void,
      rebuild: () => Effect.void,
      applySecret: () => Effect.succeed([]),
    });

    const registry = ProviderRegistry.ProviderRegistry.of({
      getProviders: currentProviders(),
      refresh: () => currentProviders(),
      refreshInstance: (instanceId) => {
        refreshCalls.push(instanceId);
        return Effect.gen(function* () {
          if (options.onRefresh !== undefined) {
            yield* Deferred.succeed(options.onRefresh, undefined);
          }
          if (options.neverRefresh === true) return yield* Effect.never;
          const configMap = yield* Ref.get(configMapRef);
          const instance = configMap[instanceId];
          if (instance === undefined) return yield* currentProviders();
          const snapshot = makeSnapshot(instanceId, instance);
          const refreshed: ServerProvider = {
            ...snapshot,
            status: "ready",
            ...(options.refreshedModels === undefined
              ? {}
              : {
                  models: options.refreshedModels.map(({ slug, name }) => ({
                    slug,
                    name,
                    isCustom: true,
                    capabilities: null,
                  })),
                }),
          };
          yield* Ref.update(snapshotsRef, (current) => {
            const next = new Map(current);
            next.set(instanceId, refreshed);
            return next;
          });
          return yield* currentProviders();
        });
      },
      reloadSecretsAndRefresh: () => currentProviders(),
      rebuildMissingAndRefresh: currentProviders(),
      applySecretAndRefresh: () => currentProviders(),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => currentProviders(),
      refreshWorkspaceSnapshot: () => currentProviders(),
      rescanWorkspace: () => Effect.void,
      preloadAdapter: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: (instanceId) =>
        Effect.sync(() => {
          refreshUsageCalls.push(instanceId);
        }),
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.die(`unused maintenance for ${provider}`),
      setProviderMaintenanceActionState: () => currentProviders(),
      streamChanges: Stream.empty,
    });

    const logger = Logger.make((entry) => {
      logs.push(Logger.formatLogFmt.log(entry));
    });

    const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "kcode-maestro-providers-base-",
      name: "maestro-providers",
      providerRegistry: Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
    });
    const baseContext = yield* Layer.build(
      seedThreadState(threadProjectId).pipe(Layer.provideMerge(layerBase)),
    );
    const settingsContext = yield* Layer.build(
      Settings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest(options.managedPolicy)),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "kcode-maestro-providers-settings-",
            }),
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    );
    const realSecretRequests = Context.get(baseContext, SecretRequests.SecretRequests);
    const secretRequests = SecretRequests.SecretRequests.of({
      ...realSecretRequests,
      consume: (input) => {
        const value = refs.get(input.ref);
        if (value === undefined) {
          return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
        }
        consumedRefs.push({ ref: input.ref, projectId: input.projectId });
        refs.delete(input.ref);
        return Effect.succeed(value);
      },
      readFile: (input) => {
        fileReads.push(input.file);
        const value = files.get(input.file);
        return value === undefined
          ? Effect.fail(new SecretRequestError({ reason: "file_unavailable" }))
          : Effect.succeed(value);
      },
      removeFile: (input) =>
        Effect.sync(() => {
          removedFiles.push(input.file);
          files.delete(input.file);
        }),
    });
    const extraContext = yield* Layer.build(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
        ThreadCommandExecutor.layer,
        Layer.succeed(SecretRequests.SecretRequests, secretRequests),
        Layer.succeed(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, mutator),
        Logger.layer([logger], { mergeWithExisting: false }),
      ),
    );
    const context = Context.mergeAll(baseContext, settingsContext, extraContext);
    const toolkit = yield* MaestroProvidersToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(MaestroProvidersHandlers.layer).pipe(
          Layer.provide(Layer.succeedContext(context)),
        ),
      ),
    );
    const call = <Name extends keyof typeof MaestroProvidersToolkit.tools>(
      name: Name,
      params: Schema.Json,
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((chunks) => chunks.at(-1)?.result),
        Effect.provide(Layer.succeedContext(context)),
      );
    const settingsService = Context.get(context, Settings.ServerSettingsService);
    const config = Context.get(context, ServerConfig.ServerConfig);
    const fs = Context.get(context, FileSystem.FileSystem);
    const errorText = (value: unknown) => JSON.stringify(value);
    const file = () => fs.readFileString(config.settingsPath);
    return {
      settings: settingsService,
      call,
      errorText,
      file,
      consumedRefs,
      fileReads,
      removedFiles,
      logs,
      refreshCalls,
      refreshUsageCalls,
      reconcileCalls,
      refs,
      files,
      scope,
    };
  });

const withHarness = <A, E>(
  options: HarnessOptions,
  use: (
    harness: Effect.Success<ReturnType<typeof makeHarness>>,
  ) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeHarness(options);
      return yield* use(harness);
    }),
  );

const providerOf = (result: unknown) =>
  (result as { readonly provider?: Record<string, unknown> }).provider;

it.effect("refuses a non-Maestro thread and a Suite agent, and hides the tools from them", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const visibility = Context.getOrUndefined(
        MaestroProvidersToolkit.tools[UPDATE].annotations,
        McpSchema.EnabledWhen,
      );
      expect(visibility).toBeDefined();
      if (visibility === undefined) return;
      const payload = {} as Parameters<typeof visibility>[0];
      const shown = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.provideService(
          Effect.sync(() => visibility(payload)),
          McpInvocationContext.McpInvocationContext,
          scope,
        );
      expect(yield* shown(harness.scope)).toBe(true);
      for (const projectId of [ProjectId.make("project:ordinary"), SUITES_PROJECT_ID]) {
        expect(yield* shown(scopeOf({ projectId }))).toBe(false);
      }
      expect(yield* shown(scopeOf({ client: linkedClient("maestro") }))).toBe(true);

      const ordinary = yield* makeHarness({ projectId: ProjectId.make("project:ordinary") });
      expect(yield* ordinary.call(READ, {})).toMatchObject({ code: "capability_denied" });
      expect(
        yield* ordinary.call(UPDATE, {
          action: "create",
          instanceId: "custom",
          driver: "openaiCompatibleApi",
        }),
      ).toMatchObject({ code: "capability_denied" });

      const suite = yield* makeHarness({ projectId: SUITES_PROJECT_ID });
      expect(yield* suite.call(UPDATE, { action: "remove", instanceId: "codex" })).toMatchObject({
        code: "capability_denied",
      });
    }),
  ),
);

it.effect("allows linked Maestro calls and refuses other linked senders", () =>
  withHarness(
    {
      client: linkedClient("maestro"),
      refs: { [SecretRef.make("secret-ref:12121212121212121212121212121212")]: REF_KEY },
    },
    (harness) =>
      Effect.gen(function* () {
        const read = yield* harness.call(READ, { catalog: true });
        expect(read).toMatchObject({ environmentId });
        expect(
          yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "linked",
            driver: "openaiCompatibleApi",
            baseUrl: "https://api.example.test/v1",
          }),
        ).toMatchObject({ action: "create" });
        expect(
          yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "linked-secret",
            driver: "openaiCompatibleApi",
            baseUrl: "https://api.example.test/v1",
            apiKey: { secretRef: SecretRef.make("secret-ref:12121212121212121212121212121212") },
          }),
        ).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("belong to the calling machine"),
        });
        expect(harness.consumedRefs).toEqual([]);

        for (const client of [linkedClient("suite"), linkedClient()]) {
          const refused = yield* makeHarness({ client });
          expect(yield* refused.call(READ, {})).toMatchObject({ code: "capability_denied" });
          expect(
            yield* refused.call(UPDATE, { action: "remove", instanceId: "codex" }),
          ).toMatchObject({ code: "capability_denied" });
        }

        const readOnly = yield* makeHarness({ client: linkedClient("maestro", "read-only") });
        expect(yield* readOnly.call(READ, {})).toMatchObject({ environmentId });
        expect(
          yield* readOnly.call(UPDATE, { action: "remove", instanceId: "codex" }),
        ).toMatchObject({ code: "capability_denied" });
      }),
  ),
);

it.effect("creates, updates, and removes both direct API providers", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const openaiId = ProviderInstanceId.make("nexus-openai");
      const anthropicId = ProviderInstanceId.make("nexus-anthropic");

      const created = yield* harness.call(UPDATE, {
        action: "create",
        instanceId: openaiId,
        driver: "openaiCompatibleApi",
        preset: "fireworks-nexus",
        apiKey: API_KEY,
      });
      expect(created).toMatchObject({
        environmentId,
        action: "create",
        provider: {
          instanceId: openaiId,
          driver: "openaiCompatibleApi",
          driverLabel: "OpenAI Compatible",
          builtIn: false,
          enabled: true,
          preset: "fireworks-nexus",
          baseUrl: "https://api.fireworks.ai/inference/v1",
          hasApiKey: true,
        },
      });
      expect(providerOf(created)?.config).toEqual({});
      expect(harness.errorText(created)).not.toContain(API_KEY);

      const updated = yield* harness.call(UPDATE, {
        action: "update",
        instanceId: openaiId,
        baseUrl: "https://custom.example/v1?token=hidden",
        apiFormat: "responses",
        models: ["model-a", { slug: "model-b", name: "Model B" }],
        config: { maxSteps: "50", contextWindow: "128000" },
      });
      expect(updated).toMatchObject({
        action: "update",
        provider: {
          baseUrl: "https://custom.example/v1",
          apiFormat: "responses",
          models: [
            { slug: "model-a", name: "model-a" },
            { slug: "model-b", name: "Model B" },
          ],
          config: { maxSteps: "50", contextWindow: "128000" },
        },
      });
      expect(providerOf(updated)?.preset).toBeUndefined();

      const anthropic = yield* harness.call(UPDATE, {
        action: "create",
        instanceId: anthropicId,
        driver: "anthropicCompatibleApi",
        baseUrl: "https://api.fireworks.ai/inference",
        apiFormat: "responses",
      });
      expect(anthropic).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("apiFormat"),
      });
      const anthropicCreated = yield* harness.call(UPDATE, {
        action: "create",
        instanceId: anthropicId,
        driver: "anthropicCompatibleApi",
        baseUrl: "https://api.fireworks.ai/inference",
        apiKey: API_KEY_2,
        config: { authHeader: "bearer" },
      });
      expect(anthropicCreated).toMatchObject({
        provider: {
          instanceId: anthropicId,
          driverLabel: "Anthropic Compatible",
          baseUrl: "https://api.fireworks.ai/inference",
          hasApiKey: true,
          config: { authHeader: "bearer" },
        },
      });
      expect(providerOf(anthropicCreated)?.apiFormat).toBeUndefined();

      for (const instanceId of [openaiId, anthropicId]) {
        const settings = yield* harness.settings.getSettings;
        expect(settings.providerInstances[instanceId]).toBeDefined();
        const removed = yield* harness.call(UPDATE, { action: "remove", instanceId });
        expect(removed).toMatchObject({ environmentId, action: "remove" });
        expect(providerOf(removed)).toBeUndefined();
        expect((yield* harness.settings.getSettings).providerInstances[instanceId]).toBeUndefined();
      }
    }),
  ),
);

it.effect(
  "stores literal, secretRef, and file keys only in the secret store, and never returns them",
  () =>
    withHarness(
      {
        refs: { [SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")]: REF_KEY },
        files: { "/tmp/kcode-secret-file": FILE_KEY },
      },
      (harness) =>
        Effect.gen(function* () {
          const ref = SecretRef.make("secret-ref:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
          const literal = yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "literal",
            driver: "openaiCompatibleApi",
            baseUrl: "https://api.example.test/v1",
            apiKey: API_KEY,
          });
          expect(literal).toMatchObject({ provider: { hasApiKey: true } });
          expect(harness.errorText(literal)).not.toContain(API_KEY);

          const fromRef = yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "from-ref",
            driver: "openaiCompatibleApi",
            baseUrl: "https://api.example.test/v1",
            apiKey: { secretRef: ref },
          });
          expect(fromRef).toMatchObject({ provider: { hasApiKey: true } });
          expect(harness.consumedRefs).toEqual([{ ref, projectId: MAESTRO_PROJECT_ID }]);
          expect(harness.errorText(fromRef)).not.toContain(REF_KEY);

          const fromFile = yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "from-file",
            driver: "anthropicCompatibleApi",
            baseUrl: "https://api.example.test",
            apiKey: { file: "/tmp/kcode-secret-file" },
          });
          expect(fromFile).toMatchObject({ provider: { hasApiKey: true } });
          expect(harness.fileReads).toEqual(["/tmp/kcode-secret-file"]);
          expect(harness.removedFiles).toEqual(["/tmp/kcode-secret-file"]);
          expect(harness.errorText(fromFile)).not.toContain(FILE_KEY);

          const settingsText = yield* harness.file();
          const logs = harness.logs.join("\n");
          for (const key of [API_KEY, REF_KEY, FILE_KEY]) {
            expect(settingsText).not.toContain(key);
            expect(logs).not.toContain(key);
          }
          const read = yield* harness.call(READ, {});
          const text = harness.errorText(read);
          for (const key of [API_KEY, REF_KEY, FILE_KEY]) expect(text).not.toContain(key);
          expect(read).toMatchObject({
            providers: expect.arrayContaining([
              expect.objectContaining({ instanceId: "literal", hasApiKey: true }),
              expect.objectContaining({ instanceId: "from-ref", hasApiKey: true }),
              expect.objectContaining({ instanceId: "from-file", hasApiKey: true }),
            ]),
          });

          const configured = yield* harness.settings.getSettings;
          const literalConfig = configured.providerInstances[ProviderInstanceId.make("literal")]
            ?.config as Record<string, unknown> | undefined;
          expect(literalConfig).toMatchObject({ apiKey: API_KEY });
          expect((yield* harness.file()).includes(API_KEY)).toBe(false);
          expect(literalConfig?.apiKey).toBe(API_KEY);

          const cleared = yield* harness.call(UPDATE, {
            action: "update",
            instanceId: "literal",
            apiKey: null,
          });
          expect(cleared).toMatchObject({ provider: { hasApiKey: false } });
          const clearedConfig = (yield* harness.settings.getSettings).providerInstances[
            ProviderInstanceId.make("literal")
          ]?.config as Record<string, unknown> | undefined;
          expect(clearedConfig?.apiKey).toBeUndefined();

          const rotated = yield* harness.call(UPDATE, {
            action: "update",
            instanceId: "literal",
            apiKey: API_KEY_2,
          });
          expect(rotated).toMatchObject({ provider: { hasApiKey: true } });
          const afterRotate = yield* harness.settings.getSettings;
          const rotatedConfig = afterRotate.providerInstances[ProviderInstanceId.make("literal")]
            ?.config as Record<string, unknown> | undefined;
          expect(rotatedConfig?.apiKey).toBe(API_KEY_2);
          const afterRotateFile = yield* harness.file();
          expect(afterRotateFile).not.toContain(API_KEY);
          expect(afterRotateFile).not.toContain(API_KEY_2);
        }),
    ),
);

it.effect("keeps a kept key on the same address and clears it on a new one", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      yield* harness.call(UPDATE, {
        action: "create",
        instanceId: "kept",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: API_KEY,
      });
      const keyOf = (settings: ServerSettings) =>
        (
          settings.providerInstances[ProviderInstanceId.make("kept")]?.config as
            | Record<string, unknown>
            | undefined
        )?.apiKey;
      const same = yield* harness.call(UPDATE, {
        action: "update",
        instanceId: "kept",
        displayName: "Renamed",
        baseUrl: "https://api.example.test/v1/",
      });
      expect(same).toMatchObject({ provider: { displayName: "Renamed", hasApiKey: true } });
      expect(keyOf(yield* harness.settings.getSettings)).toBe(API_KEY);
      const moved = yield* harness.call(UPDATE, {
        action: "update",
        instanceId: "kept",
        baseUrl: "https://other.example.test/v1",
      });
      expect(moved).toMatchObject({ provider: { hasApiKey: false } });
      expect(keyOf(yield* harness.settings.getSettings)).toBe("");
      expect(yield* harness.file()).not.toContain(API_KEY);
    }),
  ),
);

it.effect("merges environment values by name and stores sensitive ones off disk", () =>
  withHarness(
    {
      refs: { [SecretRef.make("secret-ref:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")]: REF_KEY },
      files: { "/tmp/env-file": FILE_KEY },
    },
    (harness) =>
      Effect.gen(function* () {
        const created = yield* harness.call(UPDATE, {
          action: "create",
          instanceId: "env",
          driver: "openaiCompatibleApi",
          baseUrl: "https://api.example.test/v1",
          environment: {
            API_TOKEN: "plain-token",
            DEBUG: "1",
            REF_VAL: { secretRef: SecretRef.make("secret-ref:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") },
          },
        });
        expect(competitorEnvironment(created)).toEqual({
          API_TOKEN: { stored: true },
          DEBUG: "1",
          REF_VAL: { stored: true },
        });
        const settings = yield* harness.settings.getSettings;
        const rawEnvironment =
          settings.providerInstances[ProviderInstanceId.make("env")]?.environment;
        expect(rawEnvironment).toMatchObject([
          { name: "API_TOKEN", value: "plain-token", sensitive: true },
          { name: "DEBUG", value: "1", sensitive: false },
          { name: "REF_VAL", value: REF_KEY, sensitive: true },
        ]);
        const file = yield* harness.file();
        expect(file).not.toContain("plain-token");
        expect(file).not.toContain(REF_KEY);
        expect(file).toContain("DEBUG");

        const merged = yield* harness.call(UPDATE, {
          action: "update",
          instanceId: "env",
          environment: {
            DEBUG: null,
            API_TOKEN: "rotated",
            FILE_VAL: { file: "/tmp/env-file" },
            CUSTOM_VALUE: "kept",
          },
        });
        expect(competitorEnvironment(merged)).toEqual({
          API_TOKEN: { stored: true },
          REF_VAL: { stored: true },
          FILE_VAL: { stored: true },
          CUSTOM_VALUE: "kept",
        });
        expect(harness.removedFiles).toEqual(["/tmp/env-file"]);
        expect(harness.errorText(merged)).not.toContain("rotated");
        expect((yield* harness.file()).includes("rotated")).toBe(false);
        expect((yield* harness.file()).includes(FILE_KEY)).toBe(false);

        const beforeRename = (yield* harness.settings.getSettings).providerInstances[
          ProviderInstanceId.make("env")
        ]?.environment;
        const renamed = yield* harness.call(UPDATE, {
          action: "update",
          instanceId: "env",
          displayName: "Renamed",
        });
        expect(renamed).toMatchObject({ provider: { displayName: "Renamed" } });
        expect(
          (yield* harness.settings.getSettings).providerInstances[ProviderInstanceId.make("env")]
            ?.environment,
        ).toEqual(beforeRename);

        const cleared = yield* harness.call(UPDATE, {
          action: "update",
          instanceId: "env",
          environment: {
            API_TOKEN: null,
            REF_VAL: null,
            FILE_VAL: null,
            CUSTOM_VALUE: null,
          },
        });
        expect(competitorEnvironment(cleared)).toBeUndefined();
        expect(
          (yield* harness.settings.getSettings).providerInstances[ProviderInstanceId.make("env")]
            ?.environment,
        ).toBeUndefined();
      }),
  ),
);

it.effect(
  "keeps unknown saved settings through a provider update and still refuses unknown input",
  () =>
    withHarness({}, (harness) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("future");
        yield* harness.settings.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("openaiCompatibleApi"),
            config: {
              baseUrl: "https://api.example.test/v1",
              futureSetting: "keep-me",
            },
          },
        });

        const updated = yield* harness.call(UPDATE, {
          action: "update",
          instanceId,
          displayName: "Updated",
          config: { maxSteps: "12" },
        });
        expect(updated).toMatchObject({ provider: { displayName: "Updated" } });
        const config = (yield* harness.settings.getSettings).providerInstances[instanceId]
          ?.config as Record<string, unknown> | undefined;
        expect(config).toMatchObject({
          baseUrl: "https://api.example.test/v1",
          futureSetting: "keep-me",
          maxSteps: "12",
        });
        expect(yield* harness.file()).toContain("futureSetting");

        const refused = yield* harness.call(UPDATE, {
          action: "update",
          instanceId,
          config: { callerUnknown: "x" },
        });
        expect(refused).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("callerUnknown"),
        });
      }),
    ),
);

const competitorEnvironment = (result: unknown) =>
  (result as { readonly provider?: { readonly environment?: Record<string, unknown> } }).provider
    ?.environment;

it.effect("updates built-in providers and resets a removed built-in with a note", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const pi = yield* harness.call(UPDATE, {
        action: "update",
        instanceId: "pi",
        enabled: true,
        config: { binaryPath: "/opt/pi" },
        models: ["pi-model"],
      });
      expect(pi).toMatchObject({
        provider: {
          instanceId: "pi",
          driver: "pi",
          builtIn: true,
          enabled: true,
          config: { binaryPath: "/opt/pi" },
          models: [{ slug: "pi-model", name: "pi-model" }],
        },
      });

      yield* harness.call(UPDATE, {
        action: "update",
        instanceId: "codex",
        config: { binaryPath: "/opt/codex" },
      });
      const reset = yield* harness.call(UPDATE, { action: "remove", instanceId: "codex" });
      expect(reset).toMatchObject({
        action: "remove",
        provider: { instanceId: "codex", builtIn: true },
        note: expect.stringContaining("built-in"),
      });
      expect(reset).toMatchObject({ note: expect.stringContaining("reset") });
    }),
  ),
);

it.effect(
  "refuses unknown fields, wrong drivers, existing ids, and missing ids without consuming a ref",
  () =>
    withHarness(
      { refs: { [SecretRef.make("secret-ref:cccccccccccccccccccccccccccccccc")]: REF_KEY } },
      (harness) =>
        Effect.gen(function* () {
          const ref = SecretRef.make("secret-ref:cccccccccccccccccccccccccccccccc");
          const base = {
            action: "create" as const,
            instanceId: "bad",
            driver: "openaiCompatibleApi",
            apiKey: { secretRef: ref },
          };
          const unknown = yield* harness.call(UPDATE, {
            ...base,
            config: { notASetting: "x" },
          });
          expect(unknown).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("notASetting"),
          });
          expect(harness.consumedRefs).toEqual([]);

          for (const config of [
            { baseUrl: "https://x.test" },
            { apiKey: API_KEY },
            { customModels: ["m"] },
            { enabled: false },
            { apiMode: "responses" },
          ]) {
            const refused = yield* harness.call(UPDATE, { ...base, config });
            expect(refused).toMatchObject({
              code: "invalid_request",
              message: expect.stringMatching(/baseUrl|apiKey|models|enabled|apiFormat/),
            });
          }
          expect(harness.consumedRefs).toEqual([]);

          expect(
            yield* harness.call(UPDATE, {
              ...base,
              instanceId: "codex",
            }),
          ).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("already exists"),
          });
          expect(harness.consumedRefs).toEqual([]);

          yield* harness.call(UPDATE, {
            action: "create",
            instanceId: "existing",
            driver: "openaiCompatibleApi",
            baseUrl: "https://api.example.test/v1",
          });
          expect(
            yield* harness.call(UPDATE, {
              action: "update",
              instanceId: "existing",
              driver: "anthropicCompatibleApi",
            }),
          ).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("driver"),
          });
          expect(
            yield* harness.call(UPDATE, { action: "update", instanceId: "missing" }),
          ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("missing") });
          expect(
            yield* harness.call(UPDATE, { action: "remove", instanceId: "missing" }),
          ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("missing") });

          expect(
            yield* harness.call(UPDATE, {
              ...base,
              instanceId: "bad-url",
              baseUrl: "https://user:pass@api.test/v1",
            }),
          ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("baseUrl") });
          expect(harness.errorText(unknown)).not.toContain(REF_KEY);
          expect(harness.consumedRefs).toEqual([]);
        }),
    ),
);

it.effect("maps managed policy refusals to capability_denied with the displayed reason", () =>
  withHarness(
    {
      refs: { [SecretRef.make("secret-ref:13131313131313131313131313131313")]: REF_KEY },
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: {
          providers: {
            allowedDrivers: [ProviderDriverKind.make("codex")],
            instances: {
              [ProviderDriverKind.make("codex")]: {
                locked: true,
                binaryPath: "/opt/codex",
              },
            },
          },
        },
      },
    },
    (harness) =>
      Effect.gen(function* () {
        const disallowed = yield* harness.call(UPDATE, {
          action: "create",
          instanceId: "custom",
          driver: "openaiCompatibleApi",
          baseUrl: "https://api.example.test/v1",
        });
        expect(disallowed).toMatchObject({
          _tag: "OrchestratorMcpFailure",
          code: "capability_denied",
          message: "Example Corp's policy does not allow the OpenAI Compatible provider.",
        });
        const ref = SecretRef.make("secret-ref:13131313131313131313131313131313");
        const disallowedWithRef = yield* harness.call(UPDATE, {
          action: "create",
          instanceId: "custom-ref",
          driver: "openaiCompatibleApi",
          baseUrl: "https://api.example.test/v1",
          apiKey: { secretRef: ref },
        });
        expect(disallowedWithRef).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("Ask the user for the key again"),
        });
        expect(harness.consumedRefs).toEqual([{ ref, projectId: MAESTRO_PROJECT_ID }]);
        const locked = yield* harness.call(UPDATE, {
          action: "update",
          instanceId: "codex",
          config: { binaryPath: "/tmp/other-codex" },
        });
        expect(locked).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("managed by Example Corp"),
        });
        expect(locked).toMatchObject({
          message: expect.stringContaining("providerInstances.codex.config.binaryPath"),
        });
      }),
  ),
);

it.effect("reads provider details, a capped model list, and the driver catalog", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const models = Array.from({ length: 55 }, (_, index) => `model-${index}`);
      yield* harness.call(UPDATE, {
        action: "create",
        instanceId: "many",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1?token=hidden",
        models,
        apiKey: API_KEY,
        environment: { DEBUG: "1", API_TOKEN: "hidden-token" },
      });
      const read = yield* harness.call(READ, { instanceId: "many", catalog: true });
      expect(read).toMatchObject({
        providers: [
          {
            instanceId: "many",
            baseUrl: "https://api.example.test/v1",
            apiFormat: "chat_completions",
            hasApiKey: true,
            environment: { DEBUG: "1", API_TOKEN: { stored: true } },
            config: {},
            modelCount: 55,
          },
        ],
      });
      const provider = (read as unknown as { providers: ReadonlyArray<{ models: unknown[] }> })
        .providers[0];
      expect(provider?.models).toHaveLength(50);
      const drivers = (
        read as unknown as {
          drivers: ReadonlyArray<{
            driver: string;
            presets: unknown[];
            fields: ReadonlyArray<{ name: string }>;
          }>;
        }
      ).drivers;
      const openai = drivers.find(({ driver }) => driver === "openaiCompatibleApi");
      expect(openai).toMatchObject({
        label: "OpenAI Compatible",
        presets: [{ id: "fireworks-nexus", label: "Fireworks Nexus" }],
        fields: expect.arrayContaining([
          expect.objectContaining({ name: "baseUrl" }),
          expect.objectContaining({ name: "apiKey" }),
          expect.objectContaining({ name: "apiFormat" }),
        ]),
      });
      expect(yield* harness.call(READ, { refresh: true })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("instanceId"),
      });
      const refreshed = yield* harness.call(READ, { instanceId: "many", refresh: true });
      expect(refreshed).toMatchObject({ providers: [{ status: "ready" }] });
      expect(harness.refreshCalls).toContain(ProviderInstanceId.make("many"));
    }),
  ),
);

it.effect("skips the check for disabled providers and reports a timed out check as pending", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const disabled = yield* makeHarness();
      yield* disabled.call(UPDATE, {
        action: "create",
        instanceId: "off",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        enabled: false,
      });
      expect(disabled.refreshCalls).not.toContain(ProviderInstanceId.make("off"));
      expect(disabled.refreshUsageCalls).toContain(ProviderInstanceId.make("off"));
      const read = yield* disabled.call(READ, { instanceId: "off", refresh: true });
      expect(read).toMatchObject({ providers: [{ enabled: false, status: "disabled" }] });
      expect(disabled.refreshCalls).not.toContain(ProviderInstanceId.make("off"));

      const refreshStarted = yield* Deferred.make<void>();
      const slow = yield* makeHarness({ neverRefresh: true, onRefresh: refreshStarted });
      const fiber = yield* slow
        .call(UPDATE, {
          action: "create",
          instanceId: "slow",
          driver: "openaiCompatibleApi",
          baseUrl: "https://api.example.test/v1",
          apiKey: API_KEY,
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(refreshStarted);
      yield* TestClock.adjust("20 seconds");
      const finished = yield* Fiber.join(fiber);
      expect(finished).toMatchObject({
        provider: { instanceId: "slow", status: "pending" },
      });
    }),
  ),
);

it.effect("rejects an empty update without touching settings", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const refused = yield* harness.call(UPDATE, {
        action: "update",
        instanceId: "missing",
        config: { authHeader: "bearer" },
      });
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect((yield* harness.settings.getSettings).providerInstances).toEqual({});
    }),
  ),
);

it.effect("hides secret config values and URL credentials in reads", () =>
  withHarness(
    {
      messages: {
        "message-probe":
          "Could not reach https://user:pass@openai.example.test:4096/v1?token=query-secret. Retry.",
      },
    },
    (harness) =>
      Effect.gen(function* () {
        const futureId = ProviderInstanceId.make("future-driver");
        yield* harness.settings.updateProviderInstance({
          operation: "create",
          instanceId: futureId,
          instance: {
            driver: ProviderDriverKind.make("futureDriver"),
            config: {
              endpoint: "https://user:pass@future.example.test/path?token=query-secret",
              futureToken: "future-secret-value",
              mode: "fast",
            },
          },
        });
        yield* harness.settings.updateProviderInstance({
          operation: "create",
          instanceId: ProviderInstanceId.make("message-probe"),
          instance: {
            driver: ProviderDriverKind.make("openaiCompatibleApi"),
            config: {
              baseUrl: "https://api.example.test/v1",
              maxSteps: "12",
              futureAuthorization: "future-auth-secret",
              nested: "https://u:p@nested.example.test/a?x=1",
            },
          },
        });
        yield* harness.call(UPDATE, {
          action: "update",
          instanceId: "message-probe",
          displayName: "Message Probe",
        });
        const read = yield* harness.call(READ, {});
        const providers = (read as { readonly providers: ReadonlyArray<Record<string, unknown>> })
          .providers;
        const future = providers.find((provider) => provider.instanceId === futureId);
        expect(future).toMatchObject({
          config: {
            endpoint: "https://future.example.test/path",
            futureToken: { stored: true },
            mode: "fast",
          },
        });
        expect(harness.errorText(future)).not.toContain("future-secret-value");
        expect(harness.errorText(future)).not.toContain("query-secret");

        const probe = providers.find((provider) => provider.instanceId === "message-probe");
        expect(probe).toMatchObject({
          config: {
            futureAuthorization: { stored: true },
            maxSteps: "12",
            nested: "https://nested.example.test/a",
          },
          message: "Could not reach https://openai.example.test:4096/v1. Retry.",
        });
        expect(harness.errorText(probe)).not.toContain("future-auth-secret");
        expect(harness.errorText(probe)).not.toContain("user:pass");
      }),
  ),
);

it.effect("hides a secret-looking environment variable saved without the sensitive flag", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("plain-env");
      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("openaiCompatibleApi"),
          config: { baseUrl: "https://api.example.test/v1" },
          environment: [
            { name: "PLAIN_TOKEN", value: "hidden-value", sensitive: false },
            { name: "PLAIN_VALUE", value: "visible-value", sensitive: false },
          ],
        },
      });
      const read = yield* harness.call(READ, { instanceId });
      const provider = (
        read as {
          readonly providers: ReadonlyArray<{
            readonly environment?: Record<string, unknown>;
          }>;
        }
      ).providers[0];
      expect(provider?.environment).toEqual({
        PLAIN_TOKEN: { stored: true },
        PLAIN_VALUE: "visible-value",
      });
      expect(harness.errorText(read)).not.toContain("hidden-value");
    }),
  ),
);

it.effect("saves both of two concurrent provider updates", () =>
  withHarness({ client: linkedClient("maestro") }, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("concurrent");
      yield* harness.call(UPDATE, {
        action: "create",
        instanceId,
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
      });
      yield* Effect.all(
        [
          harness.call(UPDATE, { action: "update", instanceId, displayName: "Renamed" }),
          harness.call(UPDATE, { action: "update", instanceId, models: ["model-new"] }),
        ],
        { concurrency: "unbounded" },
      );
      const saved = (yield* harness.settings.getSettings).providerInstances[instanceId];
      expect(saved?.displayName).toBe("Renamed");
      expect(saved?.config).toMatchObject({ customModels: ["model-new"] });
    }),
  ),
);

it.effect("reconciles a machine-disabled provider that a project enables", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("project-on");
      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("openaiCompatibleApi"),
          enabled: false,
          config: { baseUrl: "https://api.example.test/v1" },
        },
      });
      const projectId = ProjectId.make("project:provider-override");
      yield* harness.settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
        },
      });
      yield* harness.call(UPDATE, { action: "update", instanceId, displayName: "Still on" });
      expect(harness.reconcileCalls.at(-1)?.[instanceId]).toMatchObject({ enabled: true });
    }),
  ),
);

it.effect("refuses remove with any other field before using a secret or file", () =>
  withHarness(
    {
      refs: { [SecretRef.make("secret-ref:15151515151515151515151515151515")]: REF_KEY },
      files: { "/tmp/kcode-remove-file": FILE_KEY },
    },
    (harness) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("keep-me");
        yield* harness.settings.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: { driver: ProviderDriverKind.make("openaiCompatibleApi") },
        });
        const ref = SecretRef.make("secret-ref:15151515151515151515151515151515");
        const extras = [
          { apiKey: { secretRef: ref } },
          { apiKey: { file: "/tmp/kcode-remove-file" } },
          { config: { maxSteps: "5" } },
          { driver: "openaiCompatibleApi" },
        ];
        for (const extra of extras) {
          const refused = yield* harness.call(UPDATE, { action: "remove", instanceId, ...extra });
          expect(refused).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining(Object.keys(extra)[0]!),
          });
        }
        expect(harness.consumedRefs).toEqual([]);
        expect(harness.fileReads).toEqual([]);
        expect(harness.removedFiles).toEqual([]);
        expect((yield* harness.settings.getSettings).providerInstances[instanceId]).toBeDefined();
      }),
  ),
);
