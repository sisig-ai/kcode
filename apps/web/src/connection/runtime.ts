import * as ClientState from "@kcode/client-runtime/state/client-state";
import { Connection, type ConnectionTarget } from "@kcode/client-runtime/connection";
import { ClientCapabilities } from "@kcode/client-runtime/platform";
import type { ServerConfigSubscriptionOptions } from "@kcode/client-runtime/state/server";
import { ShellSnapshotLoader } from "@kcode/client-runtime/state/shell";
import {
  BoundedThreadSnapshotLoader,
  ThreadHistoryController,
} from "@kcode/client-runtime/state/threads";
import { PullRequestDiffLoader } from "@kcode/client-runtime/state/pull-requests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";

import { isGuestPage } from "../guestPage";
import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";

import * as Runtime from "../lib/runtime";
import * as BackgroundActivityReporter from "../lib/backgroundActivityReporter";
import * as ConnectionPlatform from "./platform";

/** Only the local machine's environment feeds theme palettes; skip remote theme streams unless local is off and host lookup runs asynchronously. */
export function shouldSubscribeEnvironmentThemes(target: ConnectionTarget): boolean {
  return target._tag === "PrimaryConnectionTarget" || isLocalEnvironmentDisabled();
}

export const WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS = {
  keybindingsOverridesOnly: true,
  sparseSettings: true,
  environmentThemes: shouldSubscribeEnvironmentThemes,
  usageLimitSources: true,
  hostPressure: true,
  desktopViewSettings: !isElectron,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} satisfies ServerConfigSubscriptionOptions;

const layerProvidedConnectionPlatform = ConnectionPlatform.layer.pipe(Layer.provide(Runtime.layer));

const layerSnapshotLoader = Layer.mergeAll(
  BoundedThreadSnapshotLoader.layer,
  ShellSnapshotLoader.layer,
  ThreadHistoryController.layer,
  PullRequestDiffLoader.layer,
  Layer.succeed(ClientCapabilities.TimelineHistoryGaps, true),
);

const layerClientState = ClientState.layer();

const linkedEnvironmentAdoption =
  !isElectron && !isHostedStaticApp() && typeof window !== "undefined"
    ? { adoptLinkedEnvironments: { origin: window.location.origin } }
    : {};
const desktopEnvironmentSharing = isElectron ? { shareSavedEnvironments: true as const } : {};

type ConnectionLayerSource =
  | typeof layerClientState
  | typeof Connection.layer
  | typeof layerSnapshotLoader
  | typeof Runtime.layer
  | typeof ConnectionPlatform.layer
  | typeof BackgroundActivityReporter.layerObserver
  | typeof BackgroundActivityReporter.layer;

const layerProvidedClientConnection = layerClientState.pipe(
  Layer.provideMerge(layerSnapshotLoader),
  Layer.provideMerge(
    Connection.layerWithOptions({
      ...WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
      pingInterval: "10 seconds",
      ...linkedEnvironmentAdoption,
      ...desktopEnvironmentSharing,
    }),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      Runtime.layer,
      layerProvidedConnectionPlatform,
      BackgroundActivityReporter.layerObserver,
    ),
  ),
);

const layerConnection = BackgroundActivityReporter.layer.pipe(
  Layer.provideMerge(layerProvidedClientConnection),
);

/**
 * A guest has no session here. Building the connection would open the page origin's environment
 * with whatever cookie this browser holds, plus every environment saved in it, so on the guest
 * page the runtime fails to build and every atom on it keeps its empty value.
 */
const layerForPage = Layer.unwrap(
  Effect.suspend((): Effect.Effect<typeof layerConnection> =>
    isGuestPage()
      ? Effect.die(new Error("The guest page has no environment connection."))
      : Effect.succeed(layerConnection),
  ),
);

export const connectionAtomRuntime: Atom.AtomRuntime<
  Layer.Success<ConnectionLayerSource>,
  Layer.Error<ConnectionLayerSource>
> = Atom.runtime(layerForPage);
