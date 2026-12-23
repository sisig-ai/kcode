import {
  AuthAccessWriteScope,
  type EnvironmentId,
  WS_METHODS,
  sessionGrantsScope,
} from "@kcode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { requestAuthorizedElsewhere } from "../rpc/client.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { mintClientConnectionPairingCode } from "../state/peerPairingCode.ts";
import type { ConnectionRoute } from "./catalog.ts";
import type { PreparedConnection } from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import {
  connectionRouteId,
  connectionRoutes,
  isPeerLinkProxyUrl,
  isRelayLearnedRoute,
  routeHttpBaseUrl,
} from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

const SESSION_CHECK_TIMEOUT_MS = 6_000;
const SHARE_FRESHNESS_MS = 15 * 24 * 60 * 60 * 1000;

const routeUsesConnect = (route: ConnectionRoute) => {
  if (route.target._tag === "RelayConnectionTarget" || isRelayLearnedRoute(route)) return true;
  const profile = Option.getOrNull(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.authorization === "kcode-connect";
};

const directRouteUrl = (route: ConnectionRoute): string | null => {
  if (
    route.target._tag === "RelayConnectionTarget" ||
    route.target._tag === "SshConnectionTarget" ||
    routeUsesConnect(route)
  ) {
    return null;
  }
  const url = routeHttpBaseUrl(route);
  return url === null || isPeerLinkProxyUrl(url) ? null : url;
};

const directUrlsFor = (
  entry: Parameters<typeof connectionRoutes>[0],
  prepared: PreparedConnection,
): readonly [string, ...string[]] | null => {
  const routes = connectionRoutes(entry);
  const urls: Array<string> = [];
  const seen = new Set<string>();
  const add = (url: string | null) => {
    if (url === null || isPeerLinkProxyUrl(url)) return;
    try {
      const key = new URL(url).toString();
      if (seen.has(key)) return;
      seen.add(key);
    } catch {
      return;
    }
    urls.push(url);
  };
  const active = routes.find(
    (route) => connectionRouteId(route.target) === connectionRouteId(prepared.target),
  );
  if (
    (prepared.target._tag === "BearerConnectionTarget" ||
      prepared.target._tag === "SshConnectionTarget") &&
    (active === undefined || !routeUsesConnect(active))
  ) {
    add(prepared.httpBaseUrl);
  }
  for (const route of routes) add(directRouteUrl(route));
  const [first, ...rest] = urls;
  return first === undefined ? null : [first, ...rest];
};

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const sameOrigins = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
  const leftOrigins = new Set(
    left.flatMap((url) => {
      const origin = originOf(url);
      return origin === null ? [] : [origin];
    }),
  );
  const rightOrigins = new Set(
    right.flatMap((url) => {
      const origin = originOf(url);
      return origin === null ? [] : [origin];
    }),
  );
  return (
    leftOrigins.size === rightOrigins.size &&
    [...leftOrigins].every((origin) => rightOrigins.has(origin))
  );
};

const DESKTOP_LOCAL_CONNECTION_ID_PREFIX = "local:";

export const shareSavedEnvironments = Effect.fn("connection.shareSavedEnvironments")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const lastTried = new Map<
    EnvironmentId,
    { readonly urls: ReadonlyArray<string>; readonly succeeded: boolean }
  >();
  const seen = new Set<EnvironmentId>();

  const connectedPrimary = Effect.gen(function* () {
    const entries = yield* SubscriptionRef.get(registry.entries);
    for (const entry of entries.values()) {
      if (entry.target._tag !== "PrimaryConnectionTarget") continue;
      const environmentId = entry.target.environmentId;
      const state = yield* registry.state(environmentId).pipe(
        Effect.catchTags({
          EnvironmentNotRegisteredError: () => Effect.undefined,
        }),
      );
      if (state?.phase !== "connected") return undefined;
      const config = yield* registry
        .run(
          environmentId,
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const session = yield* SubscriptionRef.get(supervisor.session);
            if (Option.isNone(session)) return null;
            return yield* session.value.initialConfig.pipe(Effect.orElseSucceed(() => null));
          }),
        )
        .pipe(Effect.orElseSucceed(() => null));
      if (config === null || config.environment.capabilities.clientConnections !== true) {
        return undefined;
      }
      return environmentId;
    }
    return undefined;
  });

  const hasPairScope = (primaryId: EnvironmentId) =>
    registry
      .run(
        primaryId,
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: SESSION_CHECK_TIMEOUT_MS,
          request: ({ client, headers }) => client.session({ headers }),
        }),
      )
      .pipe(
        Effect.map((state) => sessionGrantsScope(state, AuthAccessWriteScope)),
        Effect.orElseSucceed(() => false),
      );

  const preparedFor = (environmentId: EnvironmentId) =>
    registry
      .run(
        environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          return Option.getOrNull(yield* SubscriptionRef.get(supervisor.prepared));
        }),
      )
      .pipe(Effect.orElseSucceed(() => null));

  const isConnected = (environmentId: EnvironmentId) =>
    registry.state(environmentId).pipe(
      Effect.map((state) => state.phase === "connected"),
      Effect.orElseSucceed(() => false),
    );

  const sync = Effect.gen(function* () {
    const primaryId = yield* connectedPrimary;
    if (primaryId === undefined) return;
    if (!(yield* hasPairScope(primaryId))) return;
    const listed = yield* registry
      .run(primaryId, requestAuthorizedElsewhere(WS_METHODS.clientConnectionsList, {}))
      .pipe(Effect.result);
    if (Result.isFailure(listed)) {
      yield* Effect.logDebug("Could not read shared client connections.", {
        cause: listed.failure,
      });
      return;
    }
    const connections = listed.success.connections;
    const entries = yield* SubscriptionRef.get(registry.entries);
    for (const environmentId of entries.keys()) seen.add(environmentId);
    for (const connection of connections) {
      if (connection.source !== "shared" || connection.environmentId === primaryId) continue;
      const entry = entries.get(connection.environmentId);
      if (entry !== undefined) {
        if (entry.enabled) continue;
      } else if (!seen.has(connection.environmentId) && connection.desktopLocal === true) {
        continue;
      }
      yield* registry
        .run(
          primaryId,
          requestAuthorizedElsewhere(WS_METHODS.clientConnectionsUnshare, {
            environmentId: connection.environmentId,
          }),
        )
        .pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              lastTried.delete(connection.environmentId);
            }),
          ),
          Effect.catch((error) =>
            Effect.logDebug("Could not unshare an environment.", {
              environmentId: connection.environmentId,
              error,
            }),
          ),
        );
    }
    const linkIds = new Set(
      connections
        .filter((connection) => connection.source === "link")
        .map((connection) => connection.environmentId),
    );
    const sharedById = new Map(
      connections
        .filter((connection) => connection.source === "shared")
        .map((connection) => [connection.environmentId, connection] as const),
    );
    const now = yield* Clock.currentTimeMillis;
    const cutoff = DateTime.makeUnsafe(now + SHARE_FRESHNESS_MS);
    for (const entry of entries.values()) {
      const environmentId = entry.target.environmentId;
      if (environmentId === primaryId || !entry.enabled || linkIds.has(environmentId)) continue;
      if (!(yield* isConnected(environmentId))) continue;
      const prepared = yield* preparedFor(environmentId);
      if (prepared === null) continue;
      const urls = directUrlsFor(entry, prepared);
      if (urls === null) continue;
      const existing = sharedById.get(environmentId);
      if (existing !== undefined) {
        const expiringSoon = DateTime.isLessThanOrEqualTo(existing.expiresAt, cutoff);
        if (!expiringSoon) {
          if (existing.urls === undefined) continue;
          const current = originOf(prepared.httpBaseUrl);
          if (current !== null && existing.urls.some((url) => originOf(url) === current)) {
            continue;
          }
        }
        const tried = lastTried.get(environmentId);
        if (tried !== undefined && sameOrigins(tried.urls, urls)) {
          if (!tried.succeeded || !expiringSoon) continue;
        }
      }
      const credential = yield* mintClientConnectionPairingCode(prepared, entry.target.label).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logDebug("Could not mint a pairing code to share an environment.", {
            environmentId,
            error,
          }).pipe(Effect.as(Option.none<string>())),
        ),
      );
      if (Option.isNone(credential)) continue;
      lastTried.set(environmentId, { urls, succeeded: false });
      const desktopLocal =
        entry.target._tag === "BearerConnectionTarget" &&
        entry.target.connectionId.startsWith(DESKTOP_LOCAL_CONNECTION_ID_PREFIX);
      const shared = yield* registry
        .run(
          primaryId,
          requestAuthorizedElsewhere(WS_METHODS.clientConnectionsShare, {
            environmentId,
            label: entry.target.label,
            urls,
            credential: credential.value,
            ...(desktopLocal ? { desktopLocal: true } : {}),
          }),
        )
        .pipe(Effect.result);
      if (Result.isFailure(shared)) {
        yield* Effect.logDebug("Could not share an environment.", {
          environmentId,
          cause: shared.failure,
        });
        continue;
      }
      lastTried.set(environmentId, { urls, succeeded: true });
    }
  });

  const entryChanges = Stream.fromEffect(SubscriptionRef.get(registry.entries)).pipe(
    Stream.concat(SubscriptionRef.changes(registry.entries)),
    Stream.tap((entries) =>
      Effect.sync(() => {
        for (const environmentId of entries.keys()) seen.add(environmentId);
      }),
    ),
  );
  const entriesState = entryChanges.pipe(
    Stream.map((entries) => ({
      entries,
      signature: [...entries.values()]
        .map((entry) => `${entry.target.environmentId}:${entry.enabled}`)
        .join("\n"),
    })),
    Stream.changesWith((left, right) => left.signature === right.signature),
  );
  const entryTriggers = entriesState.pipe(Stream.map(() => "entries" as const));
  const connectedTriggers = entriesState.pipe(
    Stream.switchMap(({ entries }) => {
      const ids = [...entries.keys()];
      return ids.length === 0
        ? Stream.empty
        : Stream.mergeAll(
            ids.map((environmentId) =>
              registry.stateChanges(environmentId).pipe(
                Stream.filter((state) => state.phase === "connected"),
                Stream.map(() => "connected" as const),
                Stream.catch(() => Stream.empty),
              ),
            ),
            { concurrency: ids.length },
          );
    }),
  );
  const wake = yield* Queue.sliding<void>(1);
  const notify = Effect.sync(() => {
    Queue.offerUnsafe(wake, undefined);
  });

  yield* Effect.all(
    [
      Stream.merge(entryTriggers, connectedTriggers).pipe(Stream.runForEach(() => notify)),
      Effect.gen(function* () {
        for (;;) {
          yield* Queue.take(wake);
          yield* sync;
        }
      }),
    ],
    { concurrency: "unbounded", discard: true },
  );
});
