import {
  AgentRole,
  type AuthMcpClientAccess,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingRule,
  resolveProviderInstanceEnabled,
  SUITES_PROJECT_ID,
  ThreadId,
  type RuntimeMode,
  type ServerSettings,
} from "@kcode/contracts";
import { compileResolvedKeybindingRule } from "@kcode/shared/keybindings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as Settings from "../../../serverSettings.ts";
import { SECRET_REDACTED } from "../../../settingsSecrets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as MaestroSettingsHandlers from "./handlers.ts";
import { MaestroSettingsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:maestro-settings");
const callerThreadId = ThreadId.make("thread:maestro-settings");
const providerInstanceId = ProviderInstanceId.make("codex");
const linkedEnvironmentId = EnvironmentId.make("environment:linked");

interface HarnessOptions {
  readonly projectId?: ProjectId;
  readonly client?: McpInvocationContext.McpClientCaller;
  readonly runtimeMode?: RuntimeMode;
}

const scopeOf = (options: HarnessOptions): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `provider-session:${callerThreadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread:
    options.client === undefined
      ? { threadId: callerThreadId, providerSessionId: "provider-session", providerInstanceId }
      : undefined,
  client: options.client,
});

const linkedClient = (
  agentRole?: AgentRole,
  access: AuthMcpClientAccess = "full-access",
): McpInvocationContext.McpClientCaller => ({
  sessionId: "session:linked",
  label: "KCode · Laptop",
  access,
  linked: true,
  senderThread: {
    environmentId: linkedEnvironmentId,
    threadId: ThreadId.make("thread:linked-maestro"),
    title: "Maestro",
    ...(agentRole === undefined ? {} : { agentRole }),
  },
});

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const instructions = { content: "", replaceGlobal: false };
    const rules: ResolvedKeybindingRule[] = [];
    const shell = {
      ...liveThreadShell(callerThreadId, { runtimeMode: options.runtimeMode ?? "full-access" }),
      projectId: options.projectId ?? MAESTRO_PROJECT_ID,
    };
    const state = () => ({ keybindings: [...rules], issues: [] });
    const layer = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, scopeOf(options)),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => Effect.succeed(threadId === callerThreadId ? shell : null),
      }),
      ThreadCommandExecutor.layer,
      Layer.mock(GlobalSkillService.GlobalSkillService)({
        agentInstructions: () => Effect.succeed({ ...instructions, updatedAt: null }),
        updateAgentInstructions: (input) =>
          Effect.sync(() => {
            instructions.content = input.content;
            instructions.replaceGlobal = input.replaceGlobal;
            return { ...instructions, updatedAt: "2026-01-01T00:00:00.000Z" };
          }),
      }),
      Layer.mock(Keybindings.Keybindings)({
        getSnapshot: Effect.sync(state),
        upsertKeybindingRule: (input) =>
          Effect.sync(() => {
            const resolved = compileResolvedKeybindingRule(input);
            if (resolved === null) throw new Error("the tool validated this rule first");
            rules.push(resolved);
            return state();
          }),
        removeKeybindingRule: (input) =>
          Effect.sync(() => {
            const index = rules.findIndex((rule) => rule.command === input.command);
            if (index >= 0) rules.splice(index, 1);
            return state();
          }),
      }),
      Settings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "kcode-maestro-settings-mcp-",
          }),
        ),
      ),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    const context = yield* Layer.build(layer);
    const toolkit = yield* MaestroSettingsToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(MaestroSettingsHandlers.layer).pipe(
          Layer.provide(Layer.succeedContext(context)),
        ),
      ),
    );
    const call = <Name extends keyof typeof MaestroSettingsToolkit.tools>(
      name: Name,
      params: Schema.Json,
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((chunks) => chunks.at(-1)?.result),
        Effect.provide(Layer.succeedContext(context)),
      );
    const config = Context.get(context, ServerConfig.ServerConfig);
    const fs = Context.get(context, FileSystem.FileSystem);
    return {
      settings: Context.get(context, Settings.ServerSettingsService),
      call,
      settingsOf: (result: unknown) =>
        (result as { readonly settings: Record<string, unknown> }).settings,
      file: () => fs.readFileString(config.settingsPath),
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

it.effect("reads every category Maestro asks for", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const result = yield* harness.call("maestro_settings_read", {
        keys: [
          "defaultRuntimeMode",
          "providers",
          "agentInstructions",
          "keybindings",
          "clientSettings",
        ],
      });
      const settings = harness.settingsOf(result);
      expect(settings.defaultRuntimeMode).toBe(DEFAULT_RUNTIME_MODE);
      expect(settings.providers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instanceId: "pi", enabled: false }),
          expect.objectContaining({ instanceId: "codex", enabled: true }),
        ]),
      );
      expect(settings.agentInstructions).toEqual({ content: "", replaceGlobal: false });
      expect(settings.keybindings).toEqual({ rules: [], issues: [] });
      expect(settings.clientSettings).toMatchObject({
        pushed: {},
        keys: expect.arrayContaining(["chatWidth"]),
      });
    }),
  ),
);

it.effect("reads every server setting except the linking switch by default", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const settings = harness.settingsOf(yield* harness.call("maestro_settings_read", {}));
      expect(settings.providers).toBeDefined();
      expect(settings.defaultRuntimeMode).toBeDefined();
      expect(settings).not.toHaveProperty("agentInstructions");
      expect(settings).not.toHaveProperty("keybindings");
      expect(settings).not.toHaveProperty("clientSettings");
      expect(settings).not.toHaveProperty("requireConnectDeviceApproval");
      expect(settings).not.toHaveProperty("threadGroupsEnabled");
      expect(settings.wiki).toEqual({
        synthesisModel: { mode: "chat" },
        enableForNewSuites: false,
        callTimeoutSeconds: 240,
        extractBatchMaxChars: 24_000,
        unattendedDailyCallCap: 24,
        unattendedMaxRevisedPages: 40,
        unattendedMaxCreatedPages: 15,
        customInstructions: "",
      });
    }),
  ),
);

it.effect("enables and disables pi, and every client sees the change", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const enableChanges = yield* harness.settings.subscribeChanges;
      expect(
        yield* harness.call("maestro_settings_update", {
          providers: [{ instanceId: "pi", enabled: true }],
        }),
      ).toMatchObject({ environmentId, updated: ["providers"] });
      const enabled = Option.getOrThrow(yield* Stream.runHead(enableChanges));
      expect(
        resolveProviderInstanceEnabled(
          enabled.providerInstances[ProviderInstanceId.make("pi")] ?? {
            driver: ProviderDriverKind.make("pi"),
          },
        ),
      ).toBe(true);

      const disableChanges = yield* harness.settings.subscribeChanges;
      yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId: "pi", enabled: false }],
      });
      const disabled = Option.getOrThrow(yield* Stream.runHead(disableChanges));
      expect(
        resolveProviderInstanceEnabled(
          disabled.providerInstances[ProviderInstanceId.make("pi")] ?? {
            driver: ProviderDriverKind.make("pi"),
          },
        ),
      ).toBe(false);
    }),
  ),
);

it.effect("changes every kind of setting in one call", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId: "codex", config: { reasoningEffort: "high" } }],
      });
      const result = yield* harness.call("maestro_settings_update", {
        patch: {
          defaultRuntimeMode: "auto",
          maestroInstructions: "Ask before merging.",
          suiteModelSelection: { instanceId: "claudeAgent", model: "opus" },
          workflowsEnabled: true,
        },
        providers: [{ instanceId: "codex", config: { personality: "terse" } }],
        agentInstructions: { content: "Prefer small diffs." },
        keybindings: { upsert: [{ key: "mod+k", command: "sidebar.toggle" }] },
        clientSettings: { chatWidth: "wide" },
      });
      expect(result).toMatchObject({
        updated: [
          "defaultRuntimeMode",
          "maestroInstructions",
          "suiteModelSelection",
          "workflowsEnabled",
          "providers",
          "agentInstructions",
          "keybindings",
          "clientSettings",
        ],
      });

      const saved = yield* harness.settings.getSettings;
      expect(saved.defaultRuntimeMode).toBe("auto");
      expect(saved.maestroInstructions).toBe("Ask before merging.");
      expect(saved.suiteModelSelection).toEqual({ instanceId: "claudeAgent", model: "opus" });
      expect(saved.workflowsEnabled).toBe(true);
      // The second config merges into the first.
      expect(saved.providerInstances[ProviderInstanceId.make("codex")]?.config).toMatchObject({
        reasoningEffort: "high",
        personality: "terse",
      });
      expect(saved.pushedClientSettings.chatWidth?.value).toBe("wide");
      expect(saved.pushedClientSettings.chatWidth?.setAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      const read = yield* harness.call("maestro_settings_read", {
        keys: ["agentInstructions", "keybindings", "clientSettings"],
      });
      const settings = harness.settingsOf(read);
      expect(settings.agentInstructions).toEqual({
        content: "Prefer small diffs.",
        replaceGlobal: false,
      });
      expect(settings.keybindings).toMatchObject({
        rules: [expect.objectContaining({ command: "sidebar.toggle" })],
      });
      expect(settings.clientSettings).toMatchObject({
        pushed: { chatWidth: { value: "wide" } },
      });
    }),
  ),
);

it.effect("writes nothing when a value does not decode", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      expect(
        yield* harness.call("maestro_settings_update", { patch: { defaultRuntimeMode: "nope" } }),
      ).toMatchObject({ code: "invalid_request" });
      expect((yield* harness.settings.getSettings).defaultRuntimeMode).toBe(DEFAULT_RUNTIME_MODE);
      expect(
        yield* harness.call("maestro_settings_update", {
          patch: { wiki: { callTimeoutSeconds: 5 } },
        }),
      ).toMatchObject({ code: "invalid_request" });
      expect((yield* harness.settings.getSettings).wiki.callTimeoutSeconds).toBe(240);
    }),
  ),
);

it.effect("reads and updates the wiki settings and a following read returns them", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const updated = yield* harness.call("maestro_settings_update", {
        patch: {
          wiki: {
            synthesisModel: {
              mode: "custom",
              modelSelection: {
                instanceId: "opencode",
                model: "opencode-go/muse-ember-1.1-free",
              },
            },
            callTimeoutSeconds: 300,
          },
        },
      });
      expect(updated).toMatchObject({ updated: ["wiki"] });
      const saved = (yield* harness.settings.getSettings).wiki;
      expect(saved.synthesisModel).toEqual({
        mode: "custom",
        modelSelection: {
          instanceId: "opencode",
          model: "opencode-go/muse-ember-1.1-free",
        },
      });
      expect(saved.callTimeoutSeconds).toBe(300);

      const read = yield* harness.call("maestro_settings_read", { keys: ["wiki"] });
      const settings = harness.settingsOf(read);
      expect(settings.wiki).toMatchObject({
        synthesisModel: {
          mode: "custom",
          modelSelection: {
            instanceId: "opencode",
            model: "opencode-go/muse-ember-1.1-free",
          },
        },
        callTimeoutSeconds: 300,
      });
    }),
  ),
);

it.effect("refuses a theme key and points at kcode_theme_set", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      expect(
        yield* harness.call("maestro_settings_update", { patch: { defaultTheme: "midnight" } }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("kcode_theme_set"),
      });
    }),
  ),
);

it.effect("refuses to change how environments link", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const key = "requireConnectDeviceApproval" as const;
      expect(
        yield* harness.call("maestro_settings_update", { patch: { [key]: true } }),
      ).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Linking environments stays with the user"),
      });
      const saved = yield* harness.settings.getSettings;
      expect(saved.requireConnectDeviceApproval).toBe(false);
      const refusedRead = yield* harness.call("maestro_settings_read", {
        keys: [key],
      });
      expect(refusedRead).toMatchObject({
        module: "Toolkit",
        reason: { _tag: "ToolParameterValidationError" },
      });
    }),
  ),
);

it.effect("refuses to turn on dormant thread groups", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const key = "threadGroupsEnabled" as const;
      expect(
        yield* harness.call("maestro_settings_update", { patch: { [key]: true } }),
      ).toMatchObject({
        code: "capability_denied",
        message: "KCode keeps thread groups off: threadGroupsEnabled cannot be changed.",
      });
      const saved = yield* harness.settings.getSettings;
      expect(saved.threadGroupsEnabled).toBe(false);
      const refusedRead = yield* harness.call("maestro_settings_read", {
        keys: [key],
      });
      expect(refusedRead).toMatchObject({
        module: "Toolkit",
        reason: { _tag: "ToolParameterValidationError" },
      });
    }),
  ),
);

it.effect("never returns a saved secret", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      yield* harness.call("maestro_settings_update", {
        patch: { cloudSpeechCredentials: { openai: "sk-maestro-secret" } },
      });
      const result = yield* harness.call("maestro_settings_read", {
        keys: ["cloudSpeechCredentials"],
      });
      expect(JSON.stringify(result)).not.toContain("sk-maestro-secret");
      expect(
        (harness.settingsOf(result).cloudSpeechCredentials as { readonly openai: string }).openai,
      ).toBe(SECRET_REDACTED);
    }),
  ),
);

it.effect("hides provider instance secrets in providerInstances reads", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("secret-view");
      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("openaiCompatibleApi"),
          config: {
            baseUrl: "https://user:pass@api.example.test/v1?token=query-secret",
            futureAuthorization: "future-auth-secret",
            nested: "https://u:p@nested.example.test/a?x=1",
            maxSteps: "12",
          },
          environment: [
            { name: "PLAIN_TOKEN", value: "hidden-env-secret", sensitive: false },
            { name: "PLAIN_VALUE", value: "visible-value", sensitive: false },
          ],
        },
      });
      const result = yield* harness.call("maestro_settings_read", {
        keys: ["providerInstances"],
      });
      const text = JSON.stringify(result);
      for (const secret of [
        "user:pass",
        "query-secret",
        "future-auth-secret",
        "u:p",
        "hidden-env-secret",
      ]) {
        expect(text).not.toContain(secret);
      }
      expect(harness.settingsOf(result).providerInstances).toMatchObject({
        [instanceId]: {
          config: {
            baseUrl: "https://api.example.test/v1",
            futureAuthorization: { stored: true },
            nested: "https://nested.example.test/a",
            maxSteps: "12",
          },
          environment: {
            PLAIN_TOKEN: { stored: true },
            PLAIN_VALUE: "visible-value",
          },
        },
      });
    }),
  ),
);

it.effect("refuses changed config secrets from providers and patch", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("saved-secret-config");
      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("openaiCompatibleApi"),
          config: {
            baseUrl: "https://api.example.test/v1",
            futureAuthorization: "saved-auth",
          },
        },
      });

      const unchanged = yield* harness.call("maestro_settings_update", {
        providers: [
          {
            instanceId,
            config: { futureAuthorization: "saved-auth", maxSteps: "12" },
          },
        ],
      });
      expect(unchanged).toMatchObject({ updated: ["providers"] });

      const changed = yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId, config: { futureAuthorization: "new-auth" } }],
      });
      expect(changed).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("maestro_provider_update"),
      });

      const unknownDriver = yield* harness.call("maestro_settings_update", {
        providers: [
          {
            instanceId: "future-driver",
            driver: ProviderDriverKind.make("futureDriver"),
            config: { apiKey: "sk-test-future-driver-000000" },
          },
        ],
      });
      expect(unknownDriver).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("maestro_provider_update"),
      });

      const patchUnchanged = yield* harness.call("maestro_settings_update", {
        patch: {
          providerInstances: {
            [instanceId]: {
              driver: "openaiCompatibleApi",
              displayName: "Patched",
              config: {
                baseUrl: "https://api.example.test/v1",
                futureAuthorization: "saved-auth",
                maxSteps: "12",
              },
            },
          },
        },
      });
      expect(patchUnchanged).toMatchObject({ updated: ["providerInstances"] });

      const patchChanged = yield* harness.call("maestro_settings_update", {
        patch: {
          providerInstances: {
            [instanceId]: {
              driver: "openaiCompatibleApi",
              config: {
                baseUrl: "https://api.example.test/v1",
                futureAuthorization: "patched-auth",
              },
            },
          },
        },
      });
      expect(patchChanged).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("maestro_provider_update"),
      });
      expect(
        (yield* harness.settings.getSettings).providerInstances[instanceId]?.config,
      ).toMatchObject({
        futureAuthorization: "saved-auth",
        maxSteps: "12",
      });
    }),
  ),
);

it.effect("refuses an invalid per-device value and leaves the saved one", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      for (const clientSettings of [{ chatWidth: "enormous" }, { notASetting: true }]) {
        expect(yield* harness.call("maestro_settings_update", { clientSettings })).toMatchObject({
          code: "invalid_request",
        });
      }
      expect((yield* harness.settings.getSettings).pushedClientSettings).toEqual({});
    }),
  ),
);

it.effect("refuses an unknown provider instance without its driver", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      expect(
        yield* harness.call("maestro_settings_update", {
          providers: [{ instanceId: "my-custom" }],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("my-custom"),
      });
      expect(
        (yield* harness.settings.getSettings).providerInstances[
          ProviderInstanceId.make("my-custom")
        ],
      ).toBeUndefined();
    }),
  ),
);

it.effect("refuses an ordinary project thread and a Suite agent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      for (const projectId of [ProjectId.make("project:ordinary"), SUITES_PROJECT_ID]) {
        const harness = yield* makeHarness({ projectId });
        for (const [name, params] of [
          ["maestro_settings_read", {}],
          ["maestro_settings_update", { patch: { workflowsEnabled: true } }],
        ] as const) {
          expect(yield* harness.call(name, params)).toMatchObject({
            code: "capability_denied",
            message: expect.stringContaining("Only Maestro"),
          });
        }
        expect((yield* harness.settings.getSettings).workflowsEnabled).toBe(false);
      }
    }),
  ),
);

it.effect("allows a linked Maestro call and refuses other linked senders", () =>
  withHarness({ client: linkedClient("maestro") }, (harness) =>
    Effect.gen(function* () {
      expect(
        yield* harness.call("maestro_settings_read", { keys: ["defaultRuntimeMode"] }),
      ).toMatchObject({
        environmentId,
        settings: { defaultRuntimeMode: DEFAULT_RUNTIME_MODE },
      });
      expect(
        yield* harness.call("maestro_settings_update", {
          providers: [{ instanceId: "pi", enabled: true }],
        }),
      ).toMatchObject({ updated: ["providers"] });
    }),
  ),
);

it.effect("refuses a linked Suite sender and a linked caller with no role", () =>
  Effect.scoped(
    Effect.gen(function* () {
      for (const client of [linkedClient("suite"), linkedClient()]) {
        const harness = yield* makeHarness({ client });
        expect(yield* harness.call("maestro_settings_read", {})).toMatchObject({
          code: "capability_denied",
        });
        expect(
          yield* harness.call("maestro_settings_update", { patch: { workflowsEnabled: true } }),
        ).toMatchObject({ code: "capability_denied" });
      }
    }),
  ),
);

it.effect("keeps a provider key only at the same address and keeps its sensitive environment", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const key = "sk-test-old-settings-0000000000000000";
      const envSecret = "sk-test-old-settings-env-000000000000";
      const instanceId = ProviderInstanceId.make("old-kept");
      const openai = ProviderDriverKind.make("openaiCompatibleApi");
      yield* harness.settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: openai,
          config: {
            baseUrl: "https://api.example.test/v1",
            apiKey: key,
            futureSetting: "keep-me",
          },
          environment: [{ name: "API_TOKEN", value: envSecret, sensitive: true }],
        },
      });
      const keyOf = (settings: ServerSettings) =>
        (settings.providerInstances[instanceId]?.config as Record<string, unknown> | undefined)
          ?.apiKey;
      const envOf = (settings: ServerSettings) =>
        settings.providerInstances[instanceId]?.environment?.[0]?.value;

      yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId, displayName: "Renamed", config: { maxSteps: "40" } }],
      });
      const kept = yield* harness.settings.getSettings;
      expect(keyOf(kept)).toBe(key);
      expect(envOf(kept)).toBe(envSecret);
      expect(kept.providerInstances[instanceId]?.config).toMatchObject({
        futureSetting: "keep-me",
      });

      yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId, config: { baseUrl: "https://other.example.test/v1" } }],
      });
      const moved = yield* harness.settings.getSettings;
      expect(keyOf(moved)).toBe("");
      expect(envOf(moved)).toBe(envSecret);
      expect(JSON.stringify(moved)).toContain(envSecret);
      expect(moved.providerInstances[instanceId]?.config).toMatchObject({
        futureSetting: "keep-me",
      });

      yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId, environment: [] }],
      });
      expect((yield* harness.settings.getSettings).providerInstances[instanceId]?.environment).toBe(
        undefined,
      );

      const refused = yield* harness.call("maestro_settings_update", {
        providers: [{ instanceId, config: { apiKey: key } }],
      });
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("maestro_provider_update"),
      });
      expect(keyOf(yield* harness.settings.getSettings)).toBe("");
    }),
  ),
);

it.effect("reads through a read-only Maestro link but refuses to change anything", () =>
  withHarness({ client: linkedClient("maestro", "read-only") }, (harness) =>
    Effect.gen(function* () {
      expect(
        yield* harness.call("maestro_settings_read", { keys: ["defaultRuntimeMode"] }),
      ).toMatchObject({ environmentId, settings: { defaultRuntimeMode: DEFAULT_RUNTIME_MODE } });
      expect(
        yield* harness.call("maestro_settings_update", { patch: { workflowsEnabled: true } }),
      ).toMatchObject({ code: "capability_denied" });
      expect((yield* harness.settings.getSettings).workflowsEnabled).toBe(false);
    }),
  ),
);

it.effect("saves a secret-looking provider environment variable as sensitive", () =>
  withHarness({}, (harness) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("settings-env");
      const secret = "sk-test-settings-env-000000000000";
      yield* harness.call("maestro_settings_update", {
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("openaiCompatibleApi"),
            config: { baseUrl: "https://api.example.test/v1" },
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: false },
              { name: "DEBUG", value: "1", sensitive: false },
            ],
          },
        ],
      });
      const environment = (yield* harness.settings.getSettings).providerInstances[instanceId]
        ?.environment;
      expect(environment).toMatchObject([
        { name: "API_TOKEN", value: secret, sensitive: true },
        { name: "DEBUG", value: "1", sensitive: false },
      ]);
      const file = yield* harness.file();
      expect(file).not.toContain(secret);
      expect(file).toContain("DEBUG");
    }),
  ),
);
