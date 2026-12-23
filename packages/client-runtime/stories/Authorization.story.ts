import {
  ORCHESTRATION_V2_WS_METHODS,
  PeerLinkError,
  WS_METHODS,
  OrchestrationV2ShellStreamItem,
  SuitesSnapshot,
  type EnvironmentId,
} from "@kcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { subscribe } from "../src/rpc/client.ts";
import type { ClientStoryState, HostRef, StoryStep } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Shell } = Story;

const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));
const encodeSuitesSnapshot = Schema.encodeSync(Schema.toCodecJson(SuitesSnapshot));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const linkedHosts = () => {
  const primary = Story.Host.define("env-linked-primary", {
    label: "Primary Browser Server",
    httpBaseUrl: "http://127.0.0.1:3773",
    capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
  });
  const linked = Story.Host.define("env-linked-peer", {
    label: "Linked Workstation",
    httpBaseUrl: "http://127.0.0.1:3774",
    capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
  });
  return { primary, linked };
};

const browserConnection = { adoptLinkedEnvironments: { origin: "http://127.0.0.1:3773" } };

const setPeerLinks = (primary: HostRef, links: ReadonlyArray<HostRef>): StoryStep =>
  Story.Host.configure(primary, "set linked environments", (host) => {
    host.setPeerLinks(
      links.map((link) => ({
        environmentId: link.environmentId,
        label: link.options.label ?? link.environmentId,
      })),
    );
  });

const expectPairClientCalls = (primary: HostRef, expected: ReadonlyArray<HostRef>): StoryStep =>
  Story.do(`verify pairClient calls on ${primary.environmentId}`, (state) =>
    Effect.sync(() => {
      expect(state.host(primary).pairClientCalls).toEqual(expected.map((ref) => ref.environmentId));
    }),
  );

describe("Spec: Linked Environment Adoption", () => {
  it.effect(
    "adopts a linked environment, connects through the proxy, and reads its suites and threads",
    () => {
      const { primary, linked } = linkedHosts();
      return Story.make({
        name: "linked-environment-adoption-and-readable-data",
        connection: browserConnection,
        hosts: [primary, linked],
      })(
        setPeerLinks(primary, [linked]),
        Story.do("serve suites and shell on the linked environment", (state) =>
          Effect.sync(() => {
            const host = state.host(linked);
            host.setRpcHandler(WS_METHODS.suitesSubscribe, ({ socket, request }) => {
              socket.sendChunk(request.id, [encodeSuitesSnapshot({ suites: [] })]);
              return Effect.never;
            });
            host.setRpcHandler(
              ORCHESTRATION_V2_WS_METHODS.subscribeShell,
              ({ socket, request }) => {
                socket.sendChunk(request.id, [encodeShellStreamItem(Shell.snapshot(3))]);
                return Effect.never;
              },
            );
          }),
        ),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        Connection.expectEntry(linked, {
          targetTag: "BearerConnectionTarget",
          profileHttpBaseUrl: `http://127.0.0.1:3773/api/links/proxy/${linked.environmentId}/`,
        }),
        expectPairClientCalls(primary, [linked]),
        Story.do("read suites and shell through the adopted connection", (state) =>
          Effect.gen(function* () {
            const registry = state.registry();
            const suites = yield* registry.run(
              linked.environmentId,
              subscribe(WS_METHODS.suitesSubscribe, {}).pipe(Stream.take(1), Stream.runCollect),
            );
            expect(Array.from(suites)).toEqual([{ suites: [] }]);
            const shellItems = yield* registry.run(
              linked.environmentId,
              subscribe(ORCHESTRATION_V2_WS_METHODS.subscribeShell, {}).pipe(
                Stream.take(1),
                Stream.runCollect,
              ),
            );
            expect(Array.from(shellItems)).toHaveLength(1);
            expect(Array.from(shellItems)[0]).toMatchObject({ kind: "snapshot" });
          }),
        ),
      );
    },
  );

  it.effect(
    "uses a learned direct route when it answers and keeps the proxy route as fallback",
    () => {
      const primary = Story.Host.define("env-linked-primary", {
        label: "Primary Browser Server",
        httpBaseUrl: "http://127.0.0.1:3773",
        capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
      });
      const linked = Story.Host.define("env-linked-peer", {
        label: "Linked Workstation",
        httpBaseUrl: "http://127.0.0.1:3774",
        aliasOrigins: ["http://192.168.1.50:3773"],
        capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
        serverConfig: {
          directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.50:3773/" }],
        },
      });
      return Story.make({
        name: "linked-environment-learned-direct-route",
        connection: browserConnection,
        hosts: [primary, linked],
      })(
        setPeerLinks(primary, [linked]),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        Story.settle(20),
        Connection.stepUntil(linked, {
          step: "1 second",
          maxSteps: 10,
          preparedUrl: "http://192.168.1.50:3773/",
        }),
        Connection.expectEntry(linked, {
          profileHttpBaseUrl: "http://192.168.1.50:3773/",
          hasLearnedBearerRoute: true,
          alternateRouteCount: 1,
        }),
        Connection.expectState(linked, {
          phase: "connected",
          prepared: { httpBaseUrl: "http://192.168.1.50:3773/" },
        }),
      );
    },
  );

  it.effect("keeps a linked environment the user removed removed", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-removed-stays-removed",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      Story.Client.remove(linked),
      Story.Network.wakeup("application-active"),
      Story.settle(12),
      Connection.expectEntry(linked, { present: false }),
      Auth.expectRegistryState({ absent: [linked], removedTombstones: [linked] }),
      expectPairClientCalls(primary, [linked]),
    );
  });

  it.effect("leaves a linked environment that is already saved untouched", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-already-saved-untouched",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Client.registerBearer(linked, {
        bearerToken: "manual-token",
        httpBaseUrl: linked.options.httpBaseUrl,
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      Connection.expectEntry(linked, { profileHttpBaseUrl: linked.options.httpBaseUrl }),
      expectPairClientCalls(primary, []),
    );
  });

  it.effect("retries an unreachable linked environment on the next wakeup", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-unreachable-retried-on-wakeup",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Host.configure(linked, "unreachable", (host) => {
        host.endpointBehavior(host.httpBaseUrl).httpNetworkError = true;
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await first pairing attempt", (state) =>
        state.host(primary).awaitPairClientCalls(1),
      ),
      Story.settle(20),
      Connection.expectEntry(linked, { present: false }),
      Story.Host.configure(linked, "reachable", (host) => {
        host.endpointBehavior(host.httpBaseUrl).httpNetworkError = false;
      }),
      Story.Network.wakeup("application-active"),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      expectPairClientCalls(primary, [linked, linked]),
    );
  });

  it.effect(
    "removes a link's entry without a tombstone and adopts it again when the link returns",
    () => {
      const { primary, linked } = linkedHosts();
      return Story.make({
        name: "linked-environment-link-removal-and-return",
        connection: browserConnection,
        hosts: [primary, linked],
      })(
        setPeerLinks(primary, [linked]),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        setPeerLinks(primary, []),
        Story.Network.wakeup("application-active"),
        Connection.awaitAbsent(linked),
        Auth.expectRegistryState({ absent: [linked], removedTombstonesEmpty: true }),
        setPeerLinks(primary, [linked]),
        Story.Network.wakeup("application-active"),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        Connection.expectEntry(linked, {
          profileHttpBaseUrl: `http://127.0.0.1:3773/api/links/proxy/${linked.environmentId}/`,
        }),
        expectPairClientCalls(primary, [linked, linked]),
      );
    },
  );

  it.effect(
    "keeps owned data when a link disappears automatically and clears it on user removal",
    () => {
      const { primary, linked } = linkedHosts();
      return Story.make({
        name: "linked-environment-owned-data-kept-on-automatic-removal",
        connection: browserConnection,
        hosts: [primary, linked],
      })(
        setPeerLinks(primary, [linked]),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        setPeerLinks(primary, []),
        Story.Network.wakeup("application-active"),
        Connection.awaitAbsent(linked),
        Story.do("verify automatic removal kept owned data", (state) =>
          Effect.sync(() => {
            expect(state.storage.ownedDataCleared).not.toContain(linked.environmentId);
          }),
        ),
        setPeerLinks(primary, [linked]),
        Story.Network.wakeup("application-active"),
        Story.Client.awaitConnected(linked, { minGeneration: 1 }),
        Story.Client.remove(linked),
        Story.do("verify user removal cleared owned data", (state) =>
          Effect.sync(() => {
            expect(state.storage.ownedDataCleared).toContain(linked.environmentId);
          }),
        ),
      );
    },
  );

  it.effect("renews an expired linked session once per page load", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-expired-session-renewed-once",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      expectPairClientCalls(primary, [linked]),
      Story.Host.configure(linked, "expire session", (host) => {
        host.setWebSocketTicketFault({
          status: 401,
          credentialFailureReason: "session_expired",
          once: true,
        });
      }),
      Story.Host.dropSockets(linked),
      Story.Client.awaitPhase(linked, "backoff"),
      Story.Client.retryNow(linked),
      Story.Client.awaitPhase(linked, "blocked"),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      expectPairClientCalls(primary, [linked, linked]),
      Story.Host.configure(linked, "expire session again", (host) => {
        host.setWebSocketTicketFault({
          status: 401,
          credentialFailureReason: "session_expired",
          once: true,
        });
      }),
      Story.Host.dropSockets(linked),
      Story.Client.awaitPhase(linked, "backoff"),
      Story.Client.retryNow(linked),
      Story.Client.awaitPhase(linked, "blocked"),
      Story.settle(12),
      expectPairClientCalls(primary, [linked, linked]),
      Story.Client.expectPhase(linked, "blocked"),
    );
  });

  it.effect("renews again on the next trigger after a failed renewal", () => {
    const { primary, linked } = linkedHosts();
    let pairAttempts = 0;
    return Story.make({
      name: "linked-environment-renewal-retries-after-failure",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      expectPairClientCalls(primary, [linked]),
      Story.Host.configure(primary, "fail the first renewal pairing", (host) => {
        host.setPairClient((input) => {
          pairAttempts += 1;
          if (pairAttempts === 1) {
            return Effect.fail(
              new PeerLinkError({ reason: "unreachable", message: "pairing busy" }),
            );
          }
          return {
            type: "credential" as const,
            environmentId: input.environmentId,
            label: input.label,
            urls: [],
            credential: "peer-client-credential-recovered",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          };
        });
      }),
      Story.Host.configure(linked, "expire session", (host) => {
        host.setWebSocketTicketFault({
          status: 401,
          credentialFailureReason: "session_expired",
          once: true,
        });
      }),
      Story.Host.dropSockets(linked),
      Story.Client.awaitPhase(linked, "backoff"),
      Story.Client.retryNow(linked),
      Story.Client.awaitPhase(linked, "blocked"),
      Story.do("await the failed renewal pairing", (state) =>
        state.host(primary).awaitPairClientCalls(2),
      ),
      Story.settle(20),
      Story.do("verify the failed renewal was not retried immediately", (state) =>
        Effect.sync(() => {
          expect(state.host(primary).pairClientCalls).toHaveLength(2);
        }),
      ),
      Story.Client.expectPhase(linked, "blocked"),
      Story.Client.reconnect(primary, { minGeneration: 2 }),
      Story.Client.awaitConnected(linked, { minGeneration: 1 }),
      expectPairClientCalls(primary, [linked, linked, linked]),
    );
  });

  it.effect("does not pair when the primary session lacks the access scope", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-missing-pair-scope",
      connection: browserConnection,
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Host.configure(primary, "read-only session", (host) => {
        host.setGrantedScopes(["orchestration:read"]);
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.settle(20),
      Connection.expectEntry(linked, { present: false }),
      expectPairClientCalls(primary, []),
    );
  });

  it.effect("registers nothing when linked environment adoption is off", () => {
    const { primary, linked } = linkedHosts();
    return Story.make({
      name: "linked-environment-adoption-off",
      hosts: [primary, linked],
    })(
      setPeerLinks(primary, [linked]),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.Network.wakeup("application-active"),
      Story.settle(12),
      Connection.expectEntry(linked, { present: false }),
      Connection.expectStorage(linked, { hasTargets: false }),
      expectPairClientCalls(primary, []),
    );
  });
});

describe("Spec: Shared Desktop Connections", () => {
  const sharingHosts = () => {
    const primary = Story.Host.define("env-share-primary", {
      label: "Sharing Desktop",
      httpBaseUrl: "http://127.0.0.1:3783",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    const target = Story.Host.define("env-share-target", {
      label: "Saved Workstation",
      httpBaseUrl: "http://127.0.0.1:3784",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    return { primary, target };
  };

  const browserConnectionFor = (primary: HostRef) => ({
    adoptLinkedEnvironments: { origin: primary.options.httpBaseUrl },
  });

  const clearSavedEnvironment = (environmentId: EnvironmentId): StoryStep =>
    Story.do(`clear saved environment ${environmentId} from desktop storage`, (state) =>
      Effect.sync(() => {
        state.storage.targetsByEnv.delete(environmentId);
        state.storage.disabledEnvs.delete(environmentId);
        state.storage.removedEnvs.delete(environmentId);
        state.storage.lastConnectedRoutes.delete(environmentId);
        state.storage.serverConfigCache.delete(environmentId);
        for (const key of state.storage.profiles.keys()) {
          if (key.includes(environmentId)) state.storage.profiles.delete(key);
        }
        for (const key of state.storage.credentials.keys()) {
          if (key.includes(environmentId)) state.storage.credentials.delete(key);
        }
      }),
    );

  it.effect(
    "shares a saved environment from the desktop and a browser of the same primary adopts it through the proxy",
    () => {
      const { primary, target } = sharingHosts();
      return Story.make({
        name: "share-saved-environment-and-browser-adopts",
        connection: { shareSavedEnvironments: true },
        hosts: [primary, target],
      })(
        Story.Client.registerBearer(target),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(target, { minGeneration: 1 }),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.do("await sharing the saved environment", (state) =>
          state.host(primary).awaitClientConnectionShareCalls(1),
        ),
        Story.do("verify the share request", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            expect(host.clientConnectionShareCalls).toHaveLength(1);
            const call = host.clientConnectionShareCalls[0]!;
            expect(call.environmentId).toBe(target.environmentId);
            expect(call.label).toBe(target.options.label);
            expect(call.urls).toEqual([target.options.httpBaseUrl]);
            expect(call.credential).toMatch(/^pairing-cred-/);
            expect(host.clientConnections).toEqual([
              expect.objectContaining({
                environmentId: target.environmentId,
                label: target.options.label,
                source: "shared",
              }),
            ]);
            const minted = state
              .host(target)
              .httpRequests.filter((request) => request.pathname === "/api/auth/pairing-token");
            expect(minted).toHaveLength(1);
            expect(decodeJson(minted[0]!.body ?? "{}")).toEqual({
              label: target.options.label,
            });
          }),
        ),
        clearSavedEnvironment(target.environmentId),
        Story.do("restart as a browser client", (state) =>
          state.restart(browserConnectionFor(primary)),
        ),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.do("await browser pairing with the shared environment", (state) =>
          state.host(primary).awaitClientConnectionPairCalls(1),
        ),
        Story.Client.awaitConnected(target, { minGeneration: 1 }),
        Connection.expectEntry(target, {
          profileHttpBaseUrl: `http://127.0.0.1:3783/api/links/proxy/${target.environmentId}/`,
        }),
        Story.do("verify the browser used client connections", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            expect(host.clientConnectionPairCalls).toEqual([target.environmentId]);
            expect(host.pairClientCalls).toEqual([]);
          }),
        ),
        Story.Host.configure(primary, "remove the shared connection", (host) => {
          host.setClientConnections([]);
        }),
        Story.Network.wakeup("application-active"),
        Connection.awaitAbsent(target),
      );
    },
  );

  it.effect("does not share an environment that already has a full-access link", () => {
    const { primary, target } = sharingHosts();
    return Story.make({
      name: "share-skips-full-access-link",
      connection: { shareSavedEnvironments: true },
      hosts: [primary, target],
    })(
      Story.Client.registerBearer(target),
      Story.Client.awaitConnected(target, { minGeneration: 1 }),
      Story.Host.configure(primary, "add a full-access link", (host) => {
        host.setClientConnections([
          {
            environmentId: target.environmentId,
            label: target.options.label ?? target.environmentId,
            source: "link",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          },
        ]);
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await reading client connections", (state) =>
        state.host(primary).awaitClientConnectionListCalls(1),
      ),
      Story.settle(20),
      Story.do("verify no share was requested", (state) =>
        Effect.sync(() => {
          expect(state.host(primary).clientConnectionShareCalls).toEqual([]);
          expect(
            state
              .host(target)
              .httpRequests.filter((request) => request.pathname === "/api/auth/pairing-token"),
          ).toHaveLength(0);
        }),
      ),
    );
  });

  it.effect("does not repeat an existing unexpired share after a reconnect", () => {
    const { primary, target } = sharingHosts();
    const direct = Story.Host.define("env-share-direct-target", {
      label: "Direct Workstation",
      httpBaseUrl: "http://192.168.1.50:3784",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    let listCallsBeforeReconnect = 0;
    let listCallsAfterRetry = 0;
    let attemptsAfterFailure = 0;
    const pairingTokens = (state: ClientStoryState, host: HostRef) =>
      state
        .host(host)
        .httpRequests.filter((request) => request.pathname === "/api/auth/pairing-token");
    return Story.make({
      name: "share-not-repeated-after-reconnect",
      connection: { shareSavedEnvironments: true },
      hosts: [primary, target, direct],
    })(
      Story.Client.registerBearer(target),
      Story.Client.registerBearer(direct),
      Story.Client.awaitConnected(target, { minGeneration: 1 }),
      Story.Client.awaitConnected(direct, { minGeneration: 1 }),
      Story.Host.configure(primary, "add existing unexpired shares and fail sharing", (host) => {
        host.setClientConnections([
          {
            environmentId: target.environmentId,
            label: target.options.label ?? target.environmentId,
            source: "shared",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            urls: ["http://127.0.0.1:3999"],
          },
          {
            environmentId: direct.environmentId,
            label: direct.options.label ?? direct.environmentId,
            source: "shared",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
          },
        ]);
        host.setClientConnectionShareFault({});
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await reading client connections", (state) =>
        state.host(primary).awaitClientConnectionListCalls(1),
      ),
      Story.do(
        "await a failed re-share for the environment whose stored urls miss the current address",
        (state) => state.host(primary).awaitClientConnectionShareCalls(1),
      ),
      Story.settle(20),
      Story.do("remember list calls after the failed share", (state) =>
        Effect.sync(() => {
          const host = state.host(primary);
          listCallsBeforeReconnect = host.clientConnectionListCalls;
          attemptsAfterFailure = host.clientConnectionShareCalls.length;
          expect(attemptsAfterFailure).toBeGreaterThanOrEqual(1);
          expect(
            host.clientConnectionShareCalls.every(
              (call) => call.environmentId === target.environmentId,
            ),
          ).toBe(true);
          expect(host.clientConnections[0]?.urls).toEqual(["http://127.0.0.1:3999"]);
          expect(pairingTokens(state, target)).toHaveLength(attemptsAfterFailure);
          expect(pairingTokens(state, direct)).toHaveLength(0);
        }),
      ),
      Story.Host.configure(primary, "let sharing succeed", (host) => {
        host.setClientConnectionShareFault(null);
      }),
      Story.Client.reconnect(primary, { minGeneration: 2 }),
      Story.do("await reading client connections after reconnect", (state) =>
        state.host(primary).awaitClientConnectionListCalls(listCallsBeforeReconnect + 1),
      ),
      Story.do("await the retried re-share", (state) =>
        state.host(primary).awaitClientConnectionShareCalls(attemptsAfterFailure + 1),
      ),
      Story.settle(20),
      Story.do("remember list calls after the successful retry", (state) =>
        Effect.sync(() => {
          const host = state.host(primary);
          listCallsAfterRetry = host.clientConnectionListCalls;
          expect(host.clientConnectionShareCalls).toHaveLength(attemptsAfterFailure + 1);
          expect(
            host.clientConnectionShareCalls.every(
              (call) => call.environmentId === target.environmentId,
            ),
          ).toBe(true);
          expect(pairingTokens(state, target)).toHaveLength(attemptsAfterFailure + 1);
          expect(pairingTokens(state, direct)).toHaveLength(0);
        }),
      ),
      Story.Client.reconnect(primary, { minGeneration: 3 }),
      Story.do("await reading client connections after the second reconnect", (state) =>
        state.host(primary).awaitClientConnectionListCalls(listCallsAfterRetry + 1),
      ),
      Story.settle(20),
      Story.do("verify the share was not repeated", (state) =>
        Effect.sync(() => {
          const host = state.host(primary);
          expect(host.clientConnectionShareCalls).toHaveLength(attemptsAfterFailure + 1);
          expect(pairingTokens(state, target)).toHaveLength(attemptsAfterFailure + 1);
          expect(pairingTokens(state, direct)).toHaveLength(0);
        }),
      ),
    );
  });

  it.effect(
    "shares an expiring listed share again on the next trigger after a failed attempt",
    () => {
      const { primary, target } = sharingHosts();
      const expiredAt = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
      const pairingTokens = (state: ClientStoryState, host: HostRef) =>
        state
          .host(host)
          .httpRequests.filter((request) => request.pathname === "/api/auth/pairing-token");
      let attemptsAfterFailure = 0;
      return Story.make({
        name: "share-expiring-retried-after-failure",
        connection: { shareSavedEnvironments: true },
        hosts: [primary, target],
      })(
        Story.Client.registerBearer(target),
        Story.Client.awaitConnected(target, { minGeneration: 1 }),
        Story.Host.configure(primary, "add an expiring share and fail sharing", (host) => {
          host.setClientConnections([
            {
              environmentId: target.environmentId,
              label: target.options.label ?? target.environmentId,
              source: "shared",
              expiresAt: expiredAt,
              urls: [target.options.httpBaseUrl],
            },
          ]);
          host.setClientConnectionShareFault({});
        }),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.do("await a failed share attempt", (state) =>
          state.host(primary).awaitClientConnectionShareCalls(1),
        ),
        Story.settle(20),
        Story.do("verify the failed share left the expiring share in place", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            attemptsAfterFailure = host.clientConnectionShareCalls.length;
            expect(attemptsAfterFailure).toBeGreaterThanOrEqual(1);
            expect(host.clientConnections[0]?.expiresAt).toEqual(expiredAt);
          }),
        ),
        Story.Host.configure(primary, "let sharing succeed", (host) => {
          host.setClientConnectionShareFault(null);
        }),
        Story.Client.reconnect(primary, { minGeneration: 2 }),
        Story.do("await the retried share attempt", (state) =>
          state.host(primary).awaitClientConnectionShareCalls(attemptsAfterFailure + 1),
        ),
        Story.settle(20),
        Story.do("verify the share was shared again", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            expect(host.clientConnectionShareCalls.length).toBeGreaterThan(attemptsAfterFailure);
            expect(
              host.clientConnectionShareCalls.every(
                (call) => call.environmentId === target.environmentId,
              ),
            ).toBe(true);
            expect(pairingTokens(state, target)).toHaveLength(
              host.clientConnectionShareCalls.length,
            );
            expect(host.clientConnections).toEqual([
              expect.objectContaining({
                environmentId: target.environmentId,
                source: "shared",
              }),
            ]);
            expect(host.clientConnections[0]?.expiresAt).not.toEqual(expiredAt);
          }),
        ),
      );
    },
  );

  it.effect("unshares removed and switched-off environments", () => {
    const primary = sharingHosts().primary;
    const removed = Story.Host.define("env-share-removed", {
      label: "Removed Workstation",
      httpBaseUrl: "http://127.0.0.1:3785",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    const disabled = Story.Host.define("env-share-disabled", {
      label: "Switched Off Workstation",
      httpBaseUrl: "http://127.0.0.1:3786",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    return Story.make({
      name: "share-unshares-removed-and-switched-off-environments",
      connection: { shareSavedEnvironments: true },
      hosts: [primary, removed, disabled],
    })(
      Story.Client.registerBearer(removed),
      Story.Client.registerBearer(disabled),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(removed, { minGeneration: 1 }),
      Story.Client.awaitConnected(disabled, { minGeneration: 1 }),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await sharing both environments", (state) =>
        state.host(primary).awaitClientConnectionShareCalls(2),
      ),
      Story.do("verify both environments are shared", (state) =>
        Effect.sync(() => {
          expect(
            state.host(primary).clientConnections.map(({ environmentId, source }) => ({
              environmentId,
              source,
            })),
          ).toEqual(
            expect.arrayContaining([
              { environmentId: removed.environmentId, source: "shared" },
              { environmentId: disabled.environmentId, source: "shared" },
            ]),
          );
        }),
      ),
      Story.Client.remove(removed),
      Story.Client.setEnabled(disabled, false),
      Story.do("await unsharing both environments", (state) =>
        state.host(primary).awaitClientConnectionUnshareCalls(2),
      ),
      Story.do("verify both environments are unshared", (state) =>
        Effect.sync(() => {
          expect([...state.host(primary).clientConnectionUnshareCalls].sort()).toEqual(
            [removed.environmentId, disabled.environmentId].sort(),
          );
          expect(state.host(primary).clientConnections).toEqual([]);
        }),
      ),
    );
  });

  it.effect("does not unshare a desktop-local backend that has not registered yet", () => {
    const primary = sharingHosts().primary;
    const localBackend = Story.Host.define("env-share-local-backend", {
      label: "WSL Backend",
      httpBaseUrl: "http://127.0.0.1:3790",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    const removedWhileDown = Story.Host.define("env-share-removed-down", {
      label: "Removed While Down",
      httpBaseUrl: "http://127.0.0.1:3791",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    return Story.make({
      name: "share-keeps-slow-desktop-local-backend",
      connection: { shareSavedEnvironments: true },
      hosts: [primary, localBackend, removedWhileDown],
    })(
      Story.Host.configure(primary, "list existing shared connections", (host) => {
        host.setClientConnections([
          {
            environmentId: localBackend.environmentId,
            label: localBackend.options.label ?? localBackend.environmentId,
            source: "shared",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            urls: [localBackend.options.httpBaseUrl],
            desktopLocal: true,
          },
          {
            environmentId: removedWhileDown.environmentId,
            label: removedWhileDown.options.label ?? removedWhileDown.environmentId,
            source: "shared",
            expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            urls: [removedWhileDown.options.httpBaseUrl],
          },
        ]);
      }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await reading client connections", (state) =>
        state.host(primary).awaitClientConnectionListCalls(1),
      ),
      Story.do("await unsharing the removed environment", (state) =>
        state.host(primary).awaitClientConnectionUnshareCalls(1),
      ),
      Story.settle(20),
      Story.do("verify only the removed environment was unshared", (state) =>
        Effect.sync(() => {
          const host = state.host(primary);
          expect(host.clientConnectionUnshareCalls).toEqual([removedWhileDown.environmentId]);
          expect(host.clientConnections).toEqual([
            expect.objectContaining({
              environmentId: localBackend.environmentId,
              source: "shared",
            }),
          ]);
        }),
      ),
    );
  });

  it.effect("does not share a relay-only environment", () => {
    const primary = Story.Host.define("env-share-relay-primary", {
      label: "Sharing Desktop",
      httpBaseUrl: "http://127.0.0.1:3787",
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        peerLinks: true,
        clientConnections: true,
      },
    });
    const relayed = Story.Host.define("env-share-relay-target", {
      label: "Relay Workstation",
      httpBaseUrl: "https://share-relay.example.test",
      dpopEnabled: true,
      capabilities: { repositoryIdentity: true, connectionProbe: true },
    });
    return Story.make({
      name: "share-skips-relay-only-environment",
      connection: { shareSavedEnvironments: true },
      initialCloudAccount: { accountId: "account-1" },
      hosts: [primary, relayed],
    })(
      Story.Relay.linkHost(relayed),
      Story.Client.registerRelay(relayed),
      Story.Client.awaitConnected(relayed, { minGeneration: 1 }),
      Story.Client.setPlatformPrimary(primary),
      Story.Client.awaitConnected(primary, { minGeneration: 1 }),
      Story.do("await reading client connections", (state) =>
        state.host(primary).awaitClientConnectionListCalls(1),
      ),
      Story.settle(20),
      Story.do("verify the relay environment was not shared", (state) =>
        Effect.sync(() => {
          expect(state.host(primary).clientConnectionShareCalls).toEqual([]);
          expect(state.host(primary).clientConnections).toEqual([]);
          expect(
            state
              .host(relayed)
              .httpRequests.filter((request) => request.pathname === "/api/auth/pairing-token"),
          ).toHaveLength(0);
        }),
      ),
    );
  });

  it.effect(
    "makes no client connection calls without the capability and the browser still uses peerLinks",
    () => {
      const primary = Story.Host.define("env-share-old-primary", {
        label: "Old Desktop",
        httpBaseUrl: "http://127.0.0.1:3788",
        capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
      });
      const target = Story.Host.define("env-share-old-target", {
        label: "Old Target",
        httpBaseUrl: "http://127.0.0.1:3789",
        capabilities: { repositoryIdentity: true, connectionProbe: true, peerLinks: true },
      });
      return Story.make({
        name: "share-without-capability-and-browser-uses-peerlinks",
        connection: { shareSavedEnvironments: true },
        hosts: [primary, target],
      })(
        Story.Client.registerBearer(target),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.awaitConnected(target, { minGeneration: 1 }),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.settle(20),
        Story.do("verify no client connection calls were made", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            expect(host.clientConnectionListCalls).toBe(0);
            expect(host.clientConnectionShareCalls).toEqual([]);
            expect(host.clientConnectionUnshareCalls).toEqual([]);
            expect(host.clientConnectionPairCalls).toEqual([]);
          }),
        ),
        setPeerLinks(primary, [target]),
        clearSavedEnvironment(target.environmentId),
        Story.do("restart as a browser client", (state) =>
          state.restart(browserConnectionFor(primary)),
        ),
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitConnected(target, { minGeneration: 1 }),
        Story.do("verify the browser paired through peerLinks", (state) =>
          Effect.sync(() => {
            const host = state.host(primary);
            expect(host.pairClientCalls).toEqual([target.environmentId]);
            expect(host.clientConnectionListCalls).toBe(0);
            expect(host.clientConnectionPairCalls).toEqual([]);
          }),
        ),
        Connection.expectEntry(target, {
          profileHttpBaseUrl: `http://127.0.0.1:3788/api/links/proxy/${target.environmentId}/`,
        }),
      );
    },
  );
});

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect("enforces address-class authorization timeouts (3s LAN vs 10s tailnet and SSH)", () => {
    const lan = Story.Host.define("env-auth-lan", {
      label: "LAN Auth Box",
      httpBaseUrl: "http://192.168.1.90:3773",
    });
    const tailnet = Story.Host.define("env-auth-tail", {
      label: "Tailnet Auth Box",
      httpBaseUrl: "http://100.101.102.90:3773",
    });
    const sshLoopback = Story.Host.define("env-ssh-loopback", {
      label: "SSH Loopback",
      httpBaseUrl: "http://127.0.0.1:4010",
    });

    return Story.make({
      name: "address-class-auth-timeouts",
      hosts: [lan, tailnet, sshLoopback],
    })(
      Story.Host.setHttpSilent(lan, true),
      Story.Host.setHttpSilent(tailnet, true),
      Story.Host.setHttpSilent(sshLoopback, true),
      Auth.startAttempt(lan, { as: "lan", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(sshLoopback, { as: "ssh", kind: "bearer", connectionMethod: "ssh" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("lan", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Auth.expectAttempt("ssh", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
      Auth.expectAttempt("ssh", { failed: {} }),
    );
  });

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [lan] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.authorize(lan, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(lan, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [lan] })(
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(lan, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(lan, { mode: "direct-dpop" }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = Story.Host.define("env-dpop-lan", {
        label: "LAN DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["http://192.168.1.77:3773"],
        dpopEnabled: true,
      });
      const lanEndpoint = {
        httpBaseUrl: "http://192.168.1.77:3773",
        wsBaseUrl: "ws://192.168.1.77:3773",
      };

      return Story.make({
        name: "learned-lan-dpop-reuse-and-pinning",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: lanEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // 503 triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry and retries after 5s on 503",
    () => {
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );
});
