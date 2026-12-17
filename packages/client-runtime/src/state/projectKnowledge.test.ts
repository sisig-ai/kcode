import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ProjectKnowledgeError,
  WS_METHODS,
  type ProjectKnowledgeSummary,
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
import { createProjectKnowledgeEnvironmentAtoms } from "./projectKnowledge.ts";

const environmentId = EnvironmentId.make("environment-project-knowledge");
const projectId = ProjectId.make("project-one");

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

const CATALOG = Atom.make<EnvironmentCatalogState>({
  isReady: true,
  entries: new Map([
    [
      environmentId,
      {
        target: TARGET,
        profile: Option.none(),
        enabled: true,
      },
    ],
  ]),
});

const summary = (revision: number, memoryCount = 0): ProjectKnowledgeSummary => ({
  projectId,
  memoryCount,
  artifacts: [],
  wikiEnabled: false,
  wikiSchedule: "off",
  revision,
});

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

function projectKnowledgeAtoms(
  client: WsRpcProtocolClient,
  connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>,
  catalogValueAtom: Atom.Atom<EnvironmentCatalogState> = CATALOG,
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
    return createProjectKnowledgeEnvironmentAtoms(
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

describe("project knowledge summary atom", () => {
  it.effect("emits the summary stream and keeps the last one through a disconnect", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ProjectKnowledgeSummary>();
      const client = {
        [WS_METHODS.projectKnowledgeSubscribe]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* projectKnowledgeAtoms(client, connectionPhaseAtom);
      const registry = yield* makeRegistry();
      const target = { environmentId, projectId };
      const summaryAtom = atoms.summaryAtom(target);
      const received = atoms.summaryReceivedAtom(target);

      const values = yield* Queue.unbounded<ProjectKnowledgeSummary>();
      const unmount = registry.subscribe(summaryAtom, (value) => Queue.offerUnsafe(values, value), {
        immediate: true,
      });
      expect(yield* Queue.take(values)).toEqual(summary(0));
      expect(registry.get(received)).toBe(false);

      const first = summary(1, 1);
      yield* Queue.offer(events, first);
      expect(yield* Queue.take(values)).toEqual(first);
      expect(registry.get(received)).toBe(true);

      registry.set(connectionPhaseAtom(environmentId), "offline");
      expect(registry.get(summaryAtom)).toEqual(first);
      expect(registry.get(received)).toBe(true);
      registry.set(connectionPhaseAtom(environmentId), "connected");

      const second = summary(2, 2);
      yield* Queue.offer(events, second);
      expect(yield* Queue.take(values)).toEqual(second);
      expect(registry.get(summaryAtom)).toEqual(second);
      unmount();
    }),
  );

  it.effect("reads a server that cannot subscribe as an empty summary", () =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<null>();
      const client = {
        [WS_METHODS.projectKnowledgeSubscribe]: () => {
          Queue.offerUnsafe(attempts, null);
          return Stream.fail(
            new ProjectKnowledgeError({ message: "Unknown method projectKnowledge.subscribe" }),
          );
        },
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* projectKnowledgeAtoms(client, connectionPhaseAtom);
      const registry = yield* makeRegistry();
      const summaryAtom = atoms.summaryAtom({ environmentId, projectId });
      const received = atoms.summaryReceivedAtom({ environmentId, projectId });

      const unmount = registry.subscribe(summaryAtom, () => {});
      yield* Queue.take(attempts);

      expect(registry.get(summaryAtom)).toEqual(summary(0));
      expect(registry.get(received)).toBe(true);
      unmount();
    }),
  );

  it.effect("protects every project knowledge mutation with the operate scope", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ProjectKnowledgeSummary>();
      const client = {
        [WS_METHODS.projectKnowledgeSubscribe]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
        Atom.make<EnvironmentConnectionPhase | undefined>("connected"),
      );
      const atoms = yield* projectKnowledgeAtoms(client, connectionPhaseAtom);
      for (const name of [
        "writeProjectMemory",
        "forgetProjectMemory",
        "undoProjectMemory",
        "writeProjectArtifact",
        "deleteProjectArtifact",
        "importProjectSnapshot",
        "wikiSetEnabled",
        "wikiSetSchedule",
        "wikiSynthesize",
        "wikiLint",
        "wikiApplyRun",
        "wikiRejectRun",
        "wikiUndoRun",
      ] as const) {
        expect(atoms.commands[name].requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
      }
      for (const name of [
        "exportProjectSnapshot",
        "inspectProjectSnapshot",
        "wikiIndex",
        "wikiReadPage",
        "wikiSearch",
        "wikiListRuns",
        "wikiReadRun",
      ] as const) {
        expect(atoms.commands[name].requiredScopes()).toEqual([]);
      }
    }),
  );
});
