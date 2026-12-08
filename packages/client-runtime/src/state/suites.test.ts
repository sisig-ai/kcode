import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  SuiteId,
  SuiteError,
  ThreadId,
  WS_METHODS,
  type Suite,
  type SuiteThread,
  type SuitesSnapshot,
} from "@kcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createSuiteEnvironmentAtoms,
  listScopedSuites,
  orderSuiteMembers,
  suiteMemberThreadKeys,
  suiteOfThreadKey,
  visibleSuites,
} from "./suites.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";

const environmentId = EnvironmentId.make("environment-suites");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-suites");

const TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

function makeCatalog(enabled: Readonly<Record<string, boolean>> = {}): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(
      [environmentId, remoteEnvironmentId].map((id) => [
        id,
        { target: TARGET, profile: Option.none(), enabled: enabled[id] ?? true },
      ]),
    ),
  };
}

const CONNECTED_CATALOG_ATOM = Atom.make(makeCatalog({}));

function member(
  owner: EnvironmentId,
  threadId: string,
  addedAt = "2026-01-01T00:00:00.000Z",
  settled = false,
): SuiteThread {
  return {
    environmentId: owner,
    threadId: ThreadId.make(threadId),
    title: threadId,
    source: "launched",
    addedAt,
    ...(settled ? { settled: true } : {}),
  };
}

type SuiteMemberShell = Pick<
  EnvironmentThreadShell,
  "settledOverride" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

function shell(input: {
  readonly settledOverride?: SuiteMemberShell["settledOverride"];
  readonly latestUserMessageAt?: string | null;
  readonly updatedAt?: string;
}): SuiteMemberShell {
  return {
    settledOverride: input.settledOverride ?? null,
    latestUserMessageAt: input.latestUserMessageAt ?? null,
    latestRun: null,
    updatedAt: input.updatedAt ?? "2026-01-01T00:00:00.000Z",
  };
}

function memberShellMap(
  entries: ReadonlyArray<readonly [SuiteThread, SuiteMemberShell]>,
): ReadonlyMap<string, SuiteMemberShell> {
  return new Map(
    entries.map(([entry, threadShell]) => [
      scopedThreadKey(scopeThreadRef(entry.environmentId, entry.threadId)),
      threadShell,
    ]),
  );
}

function makeSuite(input: {
  readonly id: string;
  readonly title: string;
  readonly createdAt?: string;
  readonly archivedAt?: string | null;
  readonly members?: ReadonlyArray<SuiteThread>;
}): Suite {
  return {
    id: SuiteId.make(input.id),
    title: input.title,
    slug: input.id,
    goal: "",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make(`${input.id}-coordinator`),
    createdAt: input.createdAt ?? "2026-01-01T00:00:00.000Z",
    archivedAt: input.archivedAt ?? null,
    members: input.members ?? [],
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
  };
}

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

function suiteAtoms(
  client: WsRpcProtocolClient,
  connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>,
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState> = CONNECTED_CATALOG_ATOM,
) {
  return Effect.gen(function* () {
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(Option.some(session(client))),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      followStream: (_environmentId, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    return createSuiteEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry)),
      { connectionPhaseAtom, catalogValueAtom },
    );
  });
}

function makeRegistry() {
  return Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
}

describe("suite list helpers", () => {
  it("tags suites with their environment and sorts by title, then createdAt", () => {
    const suites = listScopedSuites(
      new Map<EnvironmentId, SuitesSnapshot>([
        [
          environmentId,
          {
            suites: [
              makeSuite({ id: "beta", title: "beta", createdAt: "2026-01-02T00:00:00.000Z" }),
              makeSuite({ id: "alpha", title: "Alpha", createdAt: "2026-01-03T00:00:00.000Z" }),
            ],
          },
        ],
        [
          remoteEnvironmentId,
          {
            suites: [
              makeSuite({ id: "remote", title: "alpha", createdAt: "2026-01-01T00:00:00.000Z" }),
            ],
          },
        ],
      ]),
    );

    expect(suites.map((suite) => [suite.environmentId, suite.id])).toEqual([
      [remoteEnvironmentId, SuiteId.make("remote")],
      [environmentId, SuiteId.make("alpha")],
      [environmentId, SuiteId.make("beta")],
    ]);
  });

  it("lists active suites first and archived ones only when asked for", () => {
    const suites = listScopedSuites(
      new Map<EnvironmentId, SuitesSnapshot>([
        [
          environmentId,
          {
            suites: [
              makeSuite({
                id: "archived",
                title: "Archived",
                archivedAt: "2026-02-01T00:00:00.000Z",
              }),
              makeSuite({ id: "active", title: "Active" }),
            ],
          },
        ],
      ]),
    );

    expect(visibleSuites(suites, { showArchived: false }).map((suite) => suite.id)).toEqual([
      SuiteId.make("active"),
    ]);
    expect(visibleSuites(suites, { showArchived: true }).map((suite) => suite.id)).toEqual([
      SuiteId.make("active"),
      SuiteId.make("archived"),
    ]);
  });

  it("keys every member of every suite, remote environments and archived suites included", () => {
    const suites = listScopedSuites(
      new Map<EnvironmentId, SuitesSnapshot>([
        [
          environmentId,
          {
            suites: [
              makeSuite({
                id: "active",
                title: "Active",
                members: [
                  member(environmentId, "local-thread"),
                  member(remoteEnvironmentId, "remote-thread"),
                ],
              }),
              makeSuite({
                id: "archived",
                title: "Archived",
                archivedAt: "2026-02-01T00:00:00.000Z",
                members: [member(environmentId, "archived-member")],
              }),
            ],
          },
        ],
      ]),
    );

    expect([...suiteMemberThreadKeys(suites)].sort()).toEqual([
      "environment-suites:archived-member",
      "environment-suites:local-thread",
      "remote-environment-suites:remote-thread",
    ]);
  });

  it("finds the suite a thread is a member of, and only members", () => {
    const suite = makeSuite({
      id: "suite",
      title: "Suite",
      members: [
        member(environmentId, "local-thread"),
        member(remoteEnvironmentId, "remote-thread"),
      ],
    });
    const suites = listScopedSuites(
      new Map<EnvironmentId, SuitesSnapshot>([[environmentId, { suites: [suite] }]]),
    );

    expect(suiteOfThreadKey(suites, "environment-suites:local-thread")?.id).toBe(suite.id);
    expect(suiteOfThreadKey(suites, "remote-environment-suites:remote-thread")?.environmentId).toBe(
      environmentId,
    );
    expect(suiteOfThreadKey(suites, "environment-suites:not-a-member")).toBeUndefined();
    expect(
      suiteOfThreadKey(suites, `${environmentId}:${suite.coordinatorThreadId}`),
    ).toBeUndefined();
  });
});

describe("orderSuiteMembers", () => {
  it("sorts by most recent activity", () => {
    const older = member(environmentId, "older", "2026-01-01T00:00:00.000Z");
    const newer = member(environmentId, "newer", "2026-01-02T00:00:00.000Z");
    const activityFirst = member(environmentId, "activity-first", "2026-01-01T00:00:00.000Z");

    expect(
      orderSuiteMembers(
        [newer, older, activityFirst],
        memberShellMap([
          [older, shell({ latestUserMessageAt: "2026-01-03T00:00:00.000Z" })],
          [newer, shell({ latestUserMessageAt: "2026-01-04T00:00:00.000Z" })],
          [activityFirst, shell({ latestUserMessageAt: "2026-01-05T00:00:00.000Z" })],
        ]),
        { showSettled: false },
      ).map((entry) => entry.threadId),
    ).toEqual([ThreadId.make("activity-first"), ThreadId.make("newer"), ThreadId.make("older")]);
  });

  it("falls back to addedAt for a member this client cannot read", () => {
    const loaded = member(environmentId, "loaded", "2026-01-01T00:00:00.000Z");
    const unloaded = member(remoteEnvironmentId, "unloaded", "2026-01-02T00:00:00.000Z");

    expect(
      orderSuiteMembers(
        [loaded, unloaded],
        memberShellMap([[loaded, shell({ latestUserMessageAt: "2026-01-01T00:00:00.000Z" })]]),
        { showSettled: false },
      ).map((entry) => entry.threadId),
    ).toEqual([ThreadId.make("unloaded"), ThreadId.make("loaded")]);
  });

  it("breaks ties by addedAt, then member key", () => {
    const sameTime = "2026-01-03T00:00:00.000Z";
    const later = member(environmentId, "later", "2026-01-02T00:00:00.000Z");
    const bravo = member(environmentId, "bravo", "2026-01-01T00:00:00.000Z");
    const alpha = member(environmentId, "alpha", "2026-01-01T00:00:00.000Z");

    expect(
      orderSuiteMembers(
        [alpha, later, bravo],
        memberShellMap([
          [alpha, shell({ latestUserMessageAt: sameTime })],
          [bravo, shell({ latestUserMessageAt: sameTime })],
          [later, shell({ latestUserMessageAt: sameTime })],
        ]),
        { showSettled: false },
      ).map((entry) => entry.threadId),
    ).toEqual([ThreadId.make("later"), ThreadId.make("alpha"), ThreadId.make("bravo")]);
  });

  it("hides settled members unless asked for them", () => {
    const active = member(environmentId, "active");
    const settled = member(environmentId, "settled");
    const memberShells = memberShellMap([
      [active, shell({})],
      [settled, shell({ settledOverride: "settled" })],
    ]);

    expect(
      orderSuiteMembers([active, settled], memberShells, { showSettled: false }).map(
        (entry) => entry.threadId,
      ),
    ).toEqual([ThreadId.make("active")]);
    expect(
      orderSuiteMembers([active, settled], memberShells, { showSettled: true }).map(
        (entry) => entry.threadId,
      ),
    ).toEqual([ThreadId.make("active"), ThreadId.make("settled")]);
  });

  it("keeps a member with no loaded shell", () => {
    const unloaded = member(remoteEnvironmentId, "unloaded");

    expect(orderSuiteMembers([unloaded], new Map(), { showSettled: false })).toEqual([unloaded]);
  });

  it("uses the member's settled flag when its shell has not loaded", () => {
    const settled = member(remoteEnvironmentId, "settled", undefined, true);

    expect(orderSuiteMembers([settled], new Map(), { showSettled: false })).toEqual([]);
    expect(orderSuiteMembers([settled], new Map(), { showSettled: true })).toEqual([settled]);
  });

  it("lets a loaded shell override a stale settled flag on the member", () => {
    const reopened = member(environmentId, "reopened", undefined, true);
    const memberShells = memberShellMap([[reopened, shell({ settledOverride: "active" })]]);

    expect(orderSuiteMembers([reopened], memberShells, { showSettled: false })).toEqual([reopened]);
  });
});

describe("suite snapshot atom", () => {
  it.effect("keeps the last snapshot through a disconnect and replaces it on the next one", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<SuitesSnapshot>();
      const client = {
        [WS_METHODS.suitesSubscribe]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* suiteAtoms(client, connectionPhaseAtom);
      const registry = yield* makeRegistry();
      const snapshot = atoms.snapshotAtom(environmentId);
      const received = atoms.snapshotReceivedAtom(environmentId);

      const values = yield* Queue.unbounded<SuitesSnapshot>();
      const unmount = registry.subscribe(snapshot, (value) => Queue.offerUnsafe(values, value), {
        immediate: true,
      });
      expect(yield* Queue.take(values)).toEqual({ suites: [] });
      expect(registry.get(received)).toBe(false);

      const first: SuitesSnapshot = { suites: [makeSuite({ id: "first", title: "First" })] };
      yield* Queue.offer(events, first);
      expect(yield* Queue.take(values)).toEqual(first);
      expect(registry.get(received)).toBe(true);

      const second: SuitesSnapshot = {
        suites: [
          makeSuite({ id: "first", title: "Renamed" }),
          makeSuite({ id: "new", title: "New" }),
        ],
      };
      yield* Queue.offer(events, second);
      expect(yield* Queue.take(values)).toEqual(second);

      // A blip keeps the rows and the Suite view's chat: members stay under their Suite.
      registry.set(connectionPhaseAtom(environmentId), "offline");
      expect(registry.get(snapshot)).toEqual(second);
      expect(registry.get(received)).toBe(true);
      registry.set(connectionPhaseAtom(environmentId), "reconnecting");
      expect(registry.get(snapshot)).toEqual(second);
      expect(registry.get(received)).toBe(true);

      registry.set(connectionPhaseAtom(environmentId), "connected");
      expect(registry.get(snapshot)).toEqual(second);

      const third: SuitesSnapshot = { suites: [makeSuite({ id: "third", title: "Third" })] };
      yield* Queue.offer(events, third);
      expect(yield* Queue.take(values)).toEqual(third);
      expect(registry.get(snapshot)).toEqual(third);
      unmount();
    }),
  );

  it.effect("reads an environment with no presentation as no suites", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<SuitesSnapshot>();
      const client = {
        [WS_METHODS.suitesSubscribe]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* suiteAtoms(client, connectionPhaseAtom);
      const registry = yield* makeRegistry();
      const snapshot = atoms.snapshotAtom(environmentId);
      const received = atoms.snapshotReceivedAtom(environmentId);

      const values = yield* Queue.unbounded<SuitesSnapshot>();
      const unmount = registry.subscribe(snapshot, (value) => Queue.offerUnsafe(values, value), {
        immediate: true,
      });
      yield* Queue.take(values);
      yield* Queue.offer(events, { suites: [makeSuite({ id: "live", title: "Live" })] });
      yield* Queue.take(values);

      // A removed environment is gone, not merely away.
      registry.set(connectionPhaseAtom(environmentId), undefined);
      expect(registry.get(snapshot)).toEqual({ suites: [] });
      expect(registry.get(received)).toBe(false);
      unmount();
    }),
  );

  it.effect("reads a disabled environment as no suites, even after it answered", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<SuitesSnapshot>();
      const client = {
        [WS_METHODS.suitesSubscribe]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const disabledCatalog = Atom.make(makeCatalog({ [environmentId]: false }));
      const atoms = yield* suiteAtoms(client, connectionPhaseAtom, disabledCatalog);
      const registry = yield* makeRegistry();
      const snapshot = atoms.snapshotAtom(environmentId);
      const received = atoms.snapshotReceivedAtom(environmentId);

      const unmount = registry.subscribe(snapshot, () => {});
      yield* Queue.offer(events, { suites: [makeSuite({ id: "hidden", title: "Hidden" })] });

      expect(registry.get(snapshot)).toEqual({ suites: [] });
      expect(registry.get(received)).toBe(false);
      unmount();
    }),
  );

  it.effect("reads a server that cannot subscribe as no suites", () =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<null>();
      const client = {
        [WS_METHODS.suitesSubscribe]: () => {
          Queue.offerUnsafe(attempts, null);
          return Stream.fail(new SuiteError({ message: "Unknown method suites.subscribe" }));
        },
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* suiteAtoms(client, connectionPhaseAtom);
      const registry = yield* makeRegistry();
      const snapshot = atoms.snapshotAtom(environmentId);

      const unmount = registry.subscribe(snapshot, () => {});
      yield* Queue.take(attempts);

      expect(registry.get(snapshot)).toEqual({ suites: [] });
      unmount();
    }),
  );
});
