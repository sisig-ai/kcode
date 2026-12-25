import { ProviderDriverKind } from "@kcode/contracts";
import * as HostProcess from "@kcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@kcode/provider-core/server/driver";
import { ProviderDriverError } from "@kcode/provider-core/server/errors";
import { withInstanceIdentity } from "@kcode/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@kcode/provider-core/server/instanceEnvironment";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@kcode/provider-core/server/lazyAdapter";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@kcode/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@kcode/provider-core/server/managedProvider";
import { turnScopedSelectionTransition } from "@kcode/provider-core/server/selectionTransition";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@kcode/provider-core/server/snapshotSettings";

import { AnthropicCompatibleSettings, OpenAICompatibleSettings } from "../settings.ts";
import { DirectApiProviderCapabilities } from "./capabilities.ts";
import {
  parseDirectApiMaxOutputTokens,
  parseDirectApiMaxSteps,
  resolveDirectApiConnection,
  type DirectApiSettingsShape,
} from "./connection.ts";
import {
  buildInitialDirectApiProviderSnapshot,
  checkDirectApiProviderStatus,
  resolveContextWindow,
} from "./status.ts";
import type { DirectApiProtocol } from "./types.ts";
import { makeToolRuntime } from "./tools/runtime.ts";
import { ANTHROPIC_DEFAULT_MAX_TOKENS } from "./wire/anthropic.ts";
import { makeDirectApiClient } from "./wire/client.ts";
import { makeRedactor } from "./wire/redact.ts";

export type DirectApiDriverEnv =
  | IdAllocator.IdAllocatorV2
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ProviderEventLoggers.ProviderEventLoggers;

interface DirectApiDriverOptions<Config extends DirectApiSettingsShape> {
  readonly kind: ProviderDriverKind;
  readonly protocol: DirectApiProtocol;
  readonly label: string;
  readonly schema: Schema.Codec<Config, unknown>;
}

const makeDirectApiDriver = <Config extends DirectApiSettingsShape>(
  input: DirectApiDriverOptions<Config>,
): ProviderDriver<Config, DirectApiDriverEnv> => {
  const decodeConfig = Schema.decodeSync(input.schema);
  const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
    provider: input.kind,
    packageName: null,
  });
  return {
    driverKind: input.kind,
    metadata: {
      displayName: input.label,
      supportsMultipleInstances: true,
      hasDefaultInstance: false,
    },
    configSchema: input.schema,
    defaultConfig: (): Config => decodeConfig({}),
    create: Effect.fn(`${input.kind}Driver.create`)(function* ({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }) {
      const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const processEnv = yield* mergeProviderInstanceEnvironment(
        environment,
        yield* HostProcess.Environment,
      );
      const settings: DirectApiSettingsShape = { ...config, enabled };
      const connection = resolveDirectApiConnection(input.protocol, settings, displayName);
      const redact = makeRedactor([Redacted.value(connection.apiKey)]);
      const client = yield* makeDirectApiClient(connection, { redact });
      const tools = yield* makeToolRuntime;
      const maxSteps = parseDirectApiMaxSteps(settings.maxSteps);
      const configuredMaxOutputTokens = parseDirectApiMaxOutputTokens(settings.maxOutputTokens);
      const maxOutputTokens =
        configuredMaxOutputTokens ??
        (input.protocol === "anthropic" ? ANTHROPIC_DEFAULT_MAX_TOKENS : undefined);
      const contextWindows = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: input.kind,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: input.kind,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
      const snapshot = yield* makeManagedServerProvider<
        ProviderSnapshotSettings<DirectApiSettingsShape>
      >({
        resolveMaintenance: () => Effect.succeed(maintenance),
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (currentSettings) =>
          buildInitialDirectApiProviderSnapshot({
            settings: currentSettings.provider,
            providerLabel: input.label,
          }).pipe(Effect.map(stampIdentity)),
        checkProvider: checkDirectApiProviderStatus({
          settings,
          client,
          providerLabel: input.label,
          contextWindows,
        }).pipe(Effect.map(stampIdentity)),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: input.kind,
              instanceId,
              detail: `Failed to build ${input.label} snapshot.`,
              cause,
            }),
        ),
      );
      const orchestrationAdapter = yield* makeLazyProviderAdapter({
        instanceId,
        driver: input.kind,
        getCapabilities: () => Effect.succeed(DirectApiProviderCapabilities),
        planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
        loadModule: () => import("./adapter.ts"),
        create: ({ makeDirectApiAdapter }) =>
          makeDirectApiAdapter({
            driver: input.kind,
            instanceId,
            providerLabel: input.label,
            client,
            tools,
            redact,
            maxSteps,
            maxOutputTokens,
            environment: processEnv,
            contextWindow: (model: string) =>
              resolveContextWindow({
                settings,
                contextWindows: Ref.getUnsafe(contextWindows),
                model,
              }),
            ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
          }),
      });
      const textGeneration = yield* makeLazyProviderTextGeneration({
        driver: input.kind,
        load: Effect.promise(() => import("./textGeneration.ts")).pipe(
          Effect.map(({ makeDirectApiTextGeneration }) =>
            makeDirectApiTextGeneration({ client, providerLabel: input.label }),
          ),
        ),
      });
      return {
        instanceId,
        driverKind: input.kind,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        orchestrationAdapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
  };
};

export const OpenAICompatibleDriver = makeDirectApiDriver({
  kind: ProviderDriverKind.make("openaiCompatibleApi"),
  protocol: "openai",
  label: "OpenAI Compatible",
  schema: OpenAICompatibleSettings,
});

export const AnthropicCompatibleDriver = makeDirectApiDriver({
  kind: ProviderDriverKind.make("anthropicCompatibleApi"),
  protocol: "anthropic",
  label: "Anthropic Compatible",
  schema: AnthropicCompatibleSettings,
});
