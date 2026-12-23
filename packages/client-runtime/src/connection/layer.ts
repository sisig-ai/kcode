import * as KeyedLock from "@kcode/shared/KeyedLock";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  WS_METHODS,
  peerLinkProxyPath,
  sessionGrantsScope,
} from "@kcode/contracts";
import type { RelayEnvironmentStatusResponse } from "@kcode/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type ConnectionCatalogEntry, RelayConnectionRegistration } from "./catalog.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { RelayConnectionTarget } from "./model.ts";

import { offersLinkedEnvironments } from "../linkRequest.ts";
import * as Persistence from "../platform/persistence.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import { shareSavedEnvironments } from "./shareEnvironments.ts";
import {
  connectionRoutes,
  hasRelayRoute,
  isLearned,
  isPeerLinkProxyUrl,
  isRelayLearnedRoute,
  routeHttpBaseUrl,
} from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { requestAuthorizedElsewhere } from "../rpc/client.ts";
import * as RpcSession from "../rpc/session.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";

const watchDiscoveredCompatibility = Effect.fn("connection.watchDiscoveredCompatibility")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    const seenChecks = new Map<string, RelayEnvironmentStatusResponse>();
    yield* Stream.merge(
      SubscriptionRef.changes(discovery.state),
      SubscriptionRef.changes(registry.entries),
    ).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(discovery.state);
          if (!current.refreshing) {
            for (const environmentId of seenChecks.keys()) {
              if (!current.environments.has(environmentId)) seenChecks.delete(environmentId);
            }
          }
          const registered = yield* SubscriptionRef.get(registry.entries);
          for (const entry of current.environments.values()) {
            const status = Option.getOrNull(entry.status);
            const descriptor = status?.descriptor;
            if (status === null || descriptor === undefined) continue;
            const environmentId = entry.environment.environmentId;
            // A route learned through KCode Connect is another address for the relay host.
            // An independently saved route can reach a different server with the same
            // environment id, such as a preview app that shares the home directory.
            const saved = registered.get(environmentId);
            if (saved === undefined || !hasRelayRoute(saved)) continue;
            const independentRoutes = connectionRoutes(saved).filter(
              (route) => !isRelayLearnedRoute(route),
            );
            if (independentRoutes.length !== 1) continue;
            const previous = seenChecks.get(environmentId);
            const fresh =
              previous?.checkedAt !== status.checkedAt ||
              (previous.descriptor?.orchestrationProtocolVersion ?? 1) !==
                (descriptor.orchestrationProtocolVersion ?? 1) ||
              previous.descriptor?.serverVersion !== descriptor.serverVersion;
            const error = orchestrationProtocolCompatibilityError(descriptor);
            // A replayed health result must not clear a newer socket rejection.
            if (error !== null || fresh) yield* registry.setCompatibility(environmentId, error);
            seenChecks.set(environmentId, status);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not apply discovered environment compatibility.", { error }),
          ),
        ),
      ),
    );
  },
);

/**
 * Cuts a KCode Connect environment's retry backoff short once a fresh discovery health check
 * confirms the host is online again, such as when the user refocuses the app.
 */
const wakeBackedOffDiscoveredEnvironments = Effect.fn(
  "connection.wakeBackedOffDiscoveredEnvironments",
)(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
  const seenOnlineChecks = new Map<string, string>();
  yield* SubscriptionRef.changes(discovery.state).pipe(
    Stream.runForEach((current) =>
      Effect.gen(function* () {
        if (!current.refreshing) {
          for (const environmentId of seenOnlineChecks.keys()) {
            if (!current.environments.has(environmentId)) seenOnlineChecks.delete(environmentId);
          }
        }
        const registered = yield* SubscriptionRef.get(registry.entries);
        for (const entry of current.environments.values()) {
          const environmentId = entry.environment.environmentId;
          const status = Option.getOrNull(entry.status);
          if (entry.availability !== "online" || status === null) continue;
          if (seenOnlineChecks.get(environmentId) === status.checkedAt) continue;
          seenOnlineChecks.set(environmentId, status.checkedAt);
          const saved = registered.get(environmentId);
          if (saved === undefined || !saved.enabled || !hasRelayRoute(saved)) continue;
          if (
            status.descriptor !== undefined &&
            orchestrationProtocolCompatibilityError(status.descriptor) !== null
          ) {
            continue;
          }
          const connectionState = yield* registry.state(environmentId).pipe(
            Effect.catchTags({
              EnvironmentNotRegisteredError: () => Effect.undefined,
            }),
          );
          if (connectionState?.phase === "backoff") {
            yield* registry.retryNow(environmentId);
          }
        }
      }),
    ),
  );
});

/**
 * Saves every compatible environment the KCode Connect account lists, so a signed-in client
 * connects to all of them. A listing saves only in the relay generation it started in, so a
 * listing still in memory does not undo the sign-out cleanup.
 */
const adoptDiscoveredEnvironments = Effect.fn("connection.adoptDiscoveredEnvironments")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    // Unset until a listing starts here: what discovery already holds may predate a sign-out.
    let listingGeneration: number | undefined;
    let asked = false;
    const scope = yield* Effect.scope;
    yield* SubscriptionRef.changes(discovery.state).pipe(
      // Stamped ahead of the buffer, so a listing that waits behind a slow save keeps the
      // generation it started in and a sign-out cleanup in between still rejects it.
      Stream.mapEffect(
        Effect.fnUntraced(function* (current) {
          if (!asked) {
            // The first state replays what discovery holds. Discovery lists only on request, and
            // nothing else asks before a settings page opens, so ask once this subscription is live.
            asked = true;
            yield* discovery.refresh.pipe(Effect.forkIn(scope));
          } else if (!current.listed && current.refreshing) {
            // Only a refresh that starts. A reset or an offline update is not a new listing.
            listingGeneration = yield* registry.relayGeneration;
          }
          return { current, generation: listingGeneration };
        }),
      ),
      Stream.buffer({ capacity: "unbounded" }),
      Stream.runForEach(
        Effect.fnUntraced(function* ({ current, generation }) {
          if (!current.listed || generation === undefined) return;
          const saved = yield* SubscriptionRef.get(registry.entries);
          for (const { environment, availability, status } of current.environments.values()) {
            const environmentId = environment.environmentId;
            // A machine saved over another route gets no KCode Connect route. An incompatible host
            // is saved when a later health check accepts it.
            const descriptor = Option.getOrUndefined(status)?.descriptor;
            if (
              saved.has(environmentId) ||
              availability === "checking" ||
              (descriptor !== undefined &&
                orchestrationProtocolCompatibilityError(descriptor) !== null)
            ) {
              continue;
            }
            yield* registry
              .register(
                new RelayConnectionRegistration({
                  target: new RelayConnectionTarget({ environmentId, label: environment.label }),
                }),
                { adopt: generation },
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not save a discovered KCode Connect environment.", {
                    environmentId,
                    error,
                  }),
                ),
              );
          }
        }),
      ),
    );
  },
);

const LINKED_ADOPTION_CONCURRENCY = 4;
const LINKED_SESSION_CHECK_TIMEOUT_MS = 6_000;

const proxyUrlsFor = (origin: string, environmentId: EnvironmentId) => {
  const path = peerLinkProxyPath(environmentId);
  const http = new URL(`${path}/`, origin);
  const ws = new URL(`${path}/ws`, origin);
  ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
  return { proxyHttpBaseUrl: http.toString(), proxyWsUrl: ws.toString() };
};

const isLinkedProxyEntry = (entry: ConnectionCatalogEntry): boolean => {
  const routes = connectionRoutes(entry).filter((route) => !isLearned(route));
  return (
    routes.length > 0 &&
    routes.every((route) => {
      const httpBaseUrl = routeHttpBaseUrl(route);
      return httpBaseUrl !== null && isPeerLinkProxyUrl(httpBaseUrl);
    })
  );
};

const sameEnvironmentIds = (
  left: ReadonlyArray<EnvironmentId>,
  right: ReadonlyArray<EnvironmentId>,
): boolean =>
  left.length === right.length &&
  left.every((environmentId, index) => right[index] === environmentId);

/**
 * Saves and connects every environment the primary environment links to, through the primary's
 * proxy paths, so a browser reaches the same machines as a client with saved connections.
 */
export const adoptLinkedEnvironments = Effect.fn("connection.adoptLinkedEnvironments")(
  function* (options: { readonly origin: string }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const onboarding = yield* ConnectionOnboarding.ConnectionOnboarding;
    const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
    const storage = yield* Persistence.ConnectionTargetStore;
    const environmentLocks = yield* KeyedLock.make<EnvironmentId>();
    const concurrency = yield* Semaphore.make(LINKED_ADOPTION_CONCURRENCY);
    const renewed = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());

    const findPrimaryId = Effect.fn("connection.adoptLinkedEnvironments.findPrimaryId")(
      function* () {
        const entries = yield* SubscriptionRef.get(registry.entries);
        for (const entry of entries.values()) {
          if (entry.target._tag === "PrimaryConnectionTarget") {
            return entry.target.environmentId;
          }
        }
        return undefined;
      },
    );

    const connectedPrimary = Effect.gen(function* () {
      const primaryId = yield* findPrimaryId();
      if (primaryId === undefined) return undefined;
      const state = yield* registry.state(primaryId).pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () => Effect.undefined,
        }),
      );
      if (state?.phase !== "connected") return undefined;
      const config = yield* registry
        .run(
          primaryId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const session = yield* SubscriptionRef.get(supervisor.session);
            if (Option.isNone(session)) return null;
            return yield* session.value.initialConfig.pipe(Effect.orElseSucceed(() => null));
          }),
        )
        .pipe(Effect.orElseSucceed(() => null));
      if (config === null || config.managedPolicy?.limits?.linkedEnvironments === false) {
        return undefined;
      }
      const clientConnections = config.environment.capabilities.clientConnections === true;
      if (!clientConnections && !offersLinkedEnvironments(config)) return undefined;
      return { environmentId: primaryId, clientConnections };
    });

    const hasPairScope = (primaryId: EnvironmentId) =>
      registry
        .run(
          primaryId,
          executeConnectedEnvironmentHttpRequest({
            group: "auth",
            method: "GET",
            url: (urls) => urls.session(),
            timeoutMs: LINKED_SESSION_CHECK_TIMEOUT_MS,
            request: ({ client, headers }) => client.session({ headers }),
          }),
        )
        .pipe(
          Effect.map((state) => sessionGrantsScope(state, AuthAccessWriteScope)),
          Effect.orElseSucceed(() => false),
        );

    const pairClient = (
      primary: { readonly environmentId: EnvironmentId; readonly clientConnections: boolean },
      environmentId: EnvironmentId,
    ) =>
      registry.run(
        primary.environmentId,
        primary.clientConnections
          ? requestAuthorizedElsewhere(WS_METHODS.clientConnectionsPair, { environmentId })
          : requestAuthorizedElsewhere(WS_METHODS.peerLinksPairClient, { environmentId }),
      );

    const pairAndRegister = (
      primary: { readonly environmentId: EnvironmentId; readonly clientConnections: boolean },
      environmentId: EnvironmentId,
      replace: boolean,
    ) =>
      pairClient(primary, environmentId).pipe(
        Effect.flatMap((result) => {
          if (result.type === "unsupported") {
            return Effect.logDebug("A linked environment does not pair clients.", {
              environmentId,
              reason: result.reason,
            });
          }
          if (result.environmentId !== environmentId) return Effect.void;
          return onboarding.registerLinked({
            environmentId,
            ...proxyUrlsFor(options.origin, environmentId),
            credential: result.credential,
            ...(replace ? { replace: true } : {}),
          });
        }),
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logDebug("Could not connect to a linked environment.", { environmentId, error }),
        ),
      );

    const adoptOne = (
      primary: { readonly environmentId: EnvironmentId; readonly clientConnections: boolean },
      environmentId: EnvironmentId,
    ) =>
      environmentLocks.withLock(
        environmentId,
        concurrency.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* findPrimaryId()) === environmentId) return;
            if ((yield* SubscriptionRef.get(registry.entries)).has(environmentId)) return;
            const removed = yield* storage.listRemoved.pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<EnvironmentId>),
            );
            if (removed.includes(environmentId)) return;
            yield* pairAndRegister(primary, environmentId, false);
          }),
        ),
      );

    const removeMissingLinks = Effect.fn("connection.adoptLinkedEnvironments.removeMissingLinks")(
      function* (primaryId: EnvironmentId, linkedIds: ReadonlySet<EnvironmentId>) {
        const entries = [...(yield* SubscriptionRef.get(registry.entries)).values()];
        for (const entry of entries) {
          const environmentId = entry.target.environmentId;
          if (
            environmentId === primaryId ||
            linkedIds.has(environmentId) ||
            !isLinkedProxyEntry(entry)
          ) {
            continue;
          }
          yield* registry.remove(environmentId, { recordRemoval: false }).pipe(
            Effect.catch((error) =>
              Effect.logDebug("Could not remove a stale linked environment.", {
                environmentId,
                error,
              }),
            ),
          );
        }
      },
    );

    const renewEnvironment = (environmentId: EnvironmentId) =>
      environmentLocks.withLock(
        environmentId,
        Effect.gen(function* () {
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
          if (entry === undefined || !isLinkedProxyEntry(entry)) return;
          const state = yield* registry.state(environmentId).pipe(
            Effect.catchTags({
              EnvironmentNotRegisteredError: () => Effect.undefined,
            }),
          );
          if (
            state?.phase !== "blocked" ||
            state.lastFailure?._tag !== "ConnectionBlockedError" ||
            state.lastFailure.reason !== "authentication"
          ) {
            return;
          }
          if ((yield* Ref.get(renewed)).has(environmentId)) return;
          const primary = yield* connectedPrimary;
          if (primary === undefined || primary.environmentId === environmentId) return;
          if (!(yield* hasPairScope(primary.environmentId))) return;
          if (
            yield* Ref.modify(renewed, (current) => {
              if (current.has(environmentId)) return [true, current] as const;
              const next = new Set(current);
              next.add(environmentId);
              return [false, next] as const;
            })
          ) {
            return;
          }
          yield* pairAndRegister(primary, environmentId, true);
        }),
      );

    const refresh = Effect.gen(function* () {
      const primary = yield* connectedPrimary;
      if (primary === undefined) return;
      const linkedResult = yield* (
        primary.clientConnections
          ? registry
              .run(
                primary.environmentId,
                requestAuthorizedElsewhere(WS_METHODS.clientConnectionsList, {}),
              )
              .pipe(
                Effect.map((result) =>
                  result.connections.map((connection) => connection.environmentId),
                ),
              )
          : registry
              .run(primary.environmentId, requestAuthorizedElsewhere(WS_METHODS.peerLinksNames, {}))
              .pipe(Effect.map((result) => result.links.map((link) => link.environmentId)))
      ).pipe(Effect.result);
      if (Result.isFailure(linkedResult)) {
        yield* Effect.logDebug("Could not read linked environments.", {
          cause: linkedResult.failure,
        });
        return;
      }
      const linkedIds = new Set(linkedResult.success);
      yield* removeMissingLinks(primary.environmentId, linkedIds);
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const entry of entries.values()) {
        if (isLinkedProxyEntry(entry)) {
          yield* renewEnvironment(entry.target.environmentId);
        }
      }
      const removed = new Set(
        yield* storage.listRemoved.pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<EnvironmentId>),
        ),
      );
      const candidates = [...linkedIds].filter(
        (environmentId) =>
          environmentId !== primary.environmentId &&
          !entries.has(environmentId) &&
          !removed.has(environmentId),
      );
      if (candidates.length === 0) return;
      if (!(yield* hasPairScope(primary.environmentId))) return;
      yield* Effect.forEach(candidates, (environmentId) => adoptOne(primary, environmentId), {
        concurrency: "unbounded",
        discard: true,
      });
    });

    const connectedTriggers = Stream.fromEffect(SubscriptionRef.get(registry.entries)).pipe(
      Stream.concat(SubscriptionRef.changes(registry.entries)),
      Stream.map((entries) => {
        for (const entry of entries.values()) {
          if (entry.target._tag === "PrimaryConnectionTarget") return entry.target.environmentId;
        }
        return undefined;
      }),
      Stream.changesWith((left, right) => left === right),
      Stream.switchMap((primaryId) =>
        primaryId === undefined
          ? Stream.empty
          : registry.stateChanges(primaryId).pipe(
              Stream.filter((state) => state.phase === "connected"),
              Stream.map((state) => state.generation),
              Stream.changesWith((left, right) => left === right),
              Stream.map(() => "connected" as const),
            ),
      ),
    );

    const triggerStream = Stream.merge(
      connectedTriggers,
      wakeups.changes.pipe(
        Stream.filter(ConnectionWakeups.shouldRelistAccountAfterWakeup),
        Stream.map(() => "wakeup" as const),
      ),
    );

    const proxyEntryIds = Stream.fromEffect(SubscriptionRef.get(registry.entries)).pipe(
      Stream.concat(SubscriptionRef.changes(registry.entries)),
      Stream.map((entries) =>
        [...entries.values()].filter(isLinkedProxyEntry).map((entry) => entry.target.environmentId),
      ),
      Stream.changesWith(sameEnvironmentIds),
    );

    const authBlocked = proxyEntryIds.pipe(
      Stream.switchMap((environmentIds) =>
        environmentIds.length === 0
          ? Stream.empty
          : Stream.mergeAll(
              environmentIds.map((environmentId) =>
                registry.stateChanges(environmentId).pipe(
                  Stream.filter(
                    (state) =>
                      state.phase === "blocked" &&
                      state.lastFailure?._tag === "ConnectionBlockedError" &&
                      state.lastFailure.reason === "authentication",
                  ),
                  Stream.map(() => environmentId),
                ),
              ),
              { concurrency: environmentIds.length },
            ),
      ),
    );

    yield* Effect.all(
      [
        triggerStream.pipe(Stream.runForEach(() => refresh)),
        authBlocked.pipe(Stream.runForEach((environmentId) => renewEnvironment(environmentId))),
      ],
      { concurrency: "unbounded", discard: true },
    );
  },
);

export type ConnectionLayerOptions = RpcSession.RpcSessionOptions &
  RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorizationOptions & {
    readonly routeOrder?: ConnectionDriver.RouteOrder;
    readonly adoptLinkedEnvironments?: { readonly origin: string };
    readonly shareSavedEnvironments?: true;
  };

export function layerWithOptions(options: ConnectionLayerOptions) {
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ConnectionResolver.layer,
        RpcSession.layer(options),
        Layer.succeed(ConnectionDriver.ConnectionRouteOrder, options.routeOrder ?? "responsive"),
      ),
    ),
  );
  const layerRegistry = EnvironmentRegistry.layer.pipe(Layer.provide(layerDriver));
  const layerOnboarding = ConnectionOnboarding.layer.pipe(Layer.provide(layerRegistry));
  const layerConnectionServices = Layer.mergeAll(
    layerRegistry,
    RelayEnvironmentDiscovery.layer,
    layerOnboarding,
    ConnectionResolver.layer,
  );
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const platformSource = yield* PlatformConnectionSource.PlatformConnectionSource;
      yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
      yield* registry.start;
      yield* wakeBackedOffDiscoveredEnvironments().pipe(Effect.forkScoped);
      // Platform environments are applied first, or this machine's own environment, which the
      // account also lists, would be saved as a KCode Connect one. An empty scan is a local backend
      // that has not answered yet. The wait is bounded so a dead one does not block the rest.
      const platformApplied = yield* Deferred.make<void>();
      const markPlatformApplied = Deferred.succeed(platformApplied, undefined);
      yield* platformSource.registrations.pipe(
        Stream.runForEach((registrations) =>
          registry
            .reconcilePlatform(registrations)
            .pipe(Effect.andThen(registrations.length > 0 ? markPlatformApplied : Effect.void)),
        ),
        Effect.ensuring(markPlatformApplied),
        Effect.forkScoped,
      );
      yield* Deferred.await(platformApplied).pipe(
        Effect.timeoutOption("10 seconds"),
        Effect.andThen(adoptDiscoveredEnvironments()),
        Effect.forkScoped,
      );
      if (options.adoptLinkedEnvironments !== undefined) {
        const linkedOptions = options.adoptLinkedEnvironments;
        yield* Deferred.await(platformApplied).pipe(
          Effect.timeoutOption("10 seconds"),
          Effect.andThen(adoptLinkedEnvironments(linkedOptions)),
          Effect.forkScoped,
        );
      }
      if (options.shareSavedEnvironments === true) {
        yield* shareSavedEnvironments().pipe(Effect.forkScoped);
      }
    }).pipe(Effect.withSpan("clientRuntime.connection.application.start")),
  );
  const layerServerConfigSubscription = Layer.succeed(RpcSession.ServerConfigSubscription, options);
  return layerConnectionStartup.pipe(
    Layer.provideMerge(layerConnectionServices),
    Layer.provideMerge(layerServerConfigSubscription),
    Layer.provideMerge(
      RemoteEnvironmentAuthorization.layerWithOptions(
        options.directWebSocketHeaders === true ? { directWebSocketHeaders: true } : {},
      ),
    ),
  );
}

export const layer = layerWithOptions({});
