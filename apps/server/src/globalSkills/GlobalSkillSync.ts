/**
 * Keeps Global Skills the same on every linked environment: one call per peer hands over this
 * machine's state and holds until something changes there, so there is no home machine and a
 * one-way link is enough. Two links to each other both run, and merges make that harmless. A
 * failure is retried, never fatal.
 */
import {
  type EnvironmentId,
  type GlobalSkillError,
  OrchestratorMcpFailure,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  GlobalSkillSyncToolkit,
  type GlobalSkillSyncInput,
  type GlobalSkillSyncResult,
} from "../mcp/toolkits/globalSkillSync/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as GlobalSkillService from "./GlobalSkillService.ts";

/**
 * How long a call holds while nothing changes there, so a change arrives in seconds. It stays well
 * below the ~100 s idle drop of a KCode Connect relay, which would cut the hold.
 */
const HOLD_MS = 55_000;

/** The longest a caller may ask a call to hold, matching the tool's own bound. */
const MAX_WAIT_MS = 120_000;

const RETRY_AFTER = Duration.seconds(30);

/**
 * How long a peer that keeps failing is left alone. An older build without this tool fails every
 * call, so it is asked once per 10 minutes rather than once per 30 seconds.
 */
const SLOW_RETRY_AFTER = Duration.minutes(10);

const FAILURES_BEFORE_SLOW_RETRY = 3;

/** Links are re-read this often, so a new or forgotten link starts or stops its loop. */
const RECONCILE_EVERY = Duration.minutes(5);

export class GlobalSkillSync extends Context.Service<
  GlobalSkillSync,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("kcode/globalSkills/GlobalSkillSync") {}

/**
 * The callee: merge what it is given, then answer at once when the caller is behind, and otherwise
 * hold the call until something changes here. Subscribing before the read means a change made
 * between the read and the hold is never missed.
 */
export const answerSync = Effect.fn("GlobalSkillSync.answerSync")(function* (
  input: GlobalSkillSyncInput,
): Effect.fn.Return<
  GlobalSkillSyncResult,
  GlobalSkillError,
  GlobalSkillService.GlobalSkillService
> {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const skills = yield* GlobalSkillService.GlobalSkillService;
      const signals = yield* Queue.sliding<void>(1);
      yield* skills.changes.pipe(
        Stream.runForEach(() => Queue.offer(signals, undefined)),
        Effect.forkScoped,
      );

      if (input.skills !== undefined || input.usage !== undefined) {
        yield* skills.merge({ skills: input.skills ?? [], usage: input.usage ?? [] });
      }
      const first = yield* skills.snapshot();
      if (first.stamp !== input.stamp) {
        return { stamp: first.stamp, skills: first.skills, usage: first.usage };
      }
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, input.waitMs ?? 0));
      if (waitMs === 0) return { stamp: first.stamp };

      yield* Effect.raceFirst(Queue.take(signals), Effect.sleep(Duration.millis(waitMs)));
      const after = yield* skills.snapshot();
      return after.stamp === input.stamp
        ? { stamp: after.stamp }
        : { stamp: after.stamp, skills: after.skills, usage: after.usage };
    }),
  );
});

const make = Effect.gen(function* () {
  const skills = yield* GlobalSkillService.GlobalSkillService;
  // The link the MCP tools use, read from the context rather than required: without links wired
  // here there is nothing to sync, and nothing should fail.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const loops = yield* Ref.make(new Map<EnvironmentId, Fiber.Fiber<void>>());

  // No calling thread here: this environment drives the sync for itself.
  const scopeFor = (target: EnvironmentId): McpInvocationContext.McpInvocationScope => ({
    environmentId,
    requestNamespace: `global-skill-sync:${target}`,
    thread: undefined,
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const callPeer = (
    target: EnvironmentId,
    input: GlobalSkillSyncInput,
  ): Effect.Effect<GlobalSkillSyncResult, OrchestratorMcpFailure> =>
    Option.isNone(forwarding)
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This machine cannot reach linked environments.",
          }),
        )
      : forwarding.value.call(
          scopeFor(target),
          GlobalSkillSyncToolkit.tools.kcode_global_skill_sync,
          target,
          input,
        );

  /** The whole snapshot goes only while the peer has not agreed with it, so nothing is sent twice. */
  const inputFor = (
    snapshot: GlobalSkillService.GlobalSkillSnapshot,
    peerStamp: string | undefined,
  ): GlobalSkillSyncInput => ({
    stamp: snapshot.stamp,
    // The first call to a peer, and the first after a failure, answers at once instead of holding.
    waitMs: peerStamp === undefined ? 0 : HOLD_MS,
    ...(peerStamp === snapshot.stamp ? {} : { skills: snapshot.skills, usage: snapshot.usage }),
  });

  /** One call there, applied here: what the peer now holds, or nothing when a change cut it short. */
  const exchange = Effect.fnUntraced(function* (
    target: EnvironmentId,
    signals: Queue.Queue<void>,
    peerStamp: string | undefined,
  ): Effect.fn.Return<string | undefined, GlobalSkillError | OrchestratorMcpFailure> {
    // A signal left from an earlier iteration must not drop this call's answer, so it is cleared
    // before the state below is read: one that lands after this point is a real change.
    yield* Queue.clear(signals);
    const snapshot = yield* skills.snapshot();
    const answered = yield* Effect.raceFirst(
      callPeer(target, inputFor(snapshot, peerStamp)).pipe(
        Effect.map((result) => ({ _tag: "result", result }) as const),
      ),
      Queue.take(signals).pipe(Effect.map(() => ({ _tag: "change" }) as const)),
    );
    if (answered._tag === "change") return undefined;
    const result = answered.result;
    if (result.skills !== undefined || result.usage !== undefined) {
      yield* skills.merge({ skills: result.skills ?? [], usage: result.usage ?? [] });
    }
    return result.stamp;
  });

  const runLoop = (target: EnvironmentId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* Queue.sliding<void>(1);
        // A change here ends a held call at once, so a local edit goes out without waiting it out.
        yield* skills.changes.pipe(
          Stream.runForEach(() => Queue.offer(signals, undefined)),
          Effect.forkScoped,
        );
        let peerStamp: string | undefined;
        let failures = 0;
        let warned = false;
        while (true) {
          const step = yield* exchange(target, signals, peerStamp).pipe(Effect.result);
          if (step._tag === "Failure") {
            failures += 1;
            peerStamp = undefined;
            if (!warned) {
              warned = true;
              yield* Effect.logWarning(
                "syncing Global Skills with a linked environment failed; retrying",
                { environmentId: target, reason: step.failure.message },
              );
            }
            yield* Effect.sleep(
              failures >= FAILURES_BEFORE_SLOW_RETRY ? SLOW_RETRY_AFTER : RETRY_AFTER,
            );
            continue;
          }
          failures = 0;
          warned = false;
          // A change here cut the call short: the next one carries the new state.
          if (step.success !== undefined) peerStamp = step.success;
        }
      }),
    );

  const peers = Effect.fnUntraced(function* () {
    if (Option.isNone(links)) return [] as ReadonlyArray<EnvironmentId>;
    const enabled = yield* links.value.enabled.pipe(Effect.orElseSucceed(() => false));
    if (!enabled) return [] as ReadonlyArray<EnvironmentId>;
    const listed = yield* links.value.list.pipe(Effect.orElseSucceed(() => []));
    return listed.filter((link) => link.status !== "expired").map((link) => link.environmentId);
  });

  const reconcile = Effect.fn("GlobalSkillSync.reconcile")(function* () {
    const desired = new Set(yield* peers());
    const current = yield* Ref.get(loops);
    for (const [target, fiber] of current) {
      if (desired.has(target)) continue;
      yield* Fiber.interrupt(fiber);
    }
    const next = new Map<EnvironmentId, Fiber.Fiber<void>>();
    for (const target of desired) {
      const existing = current.get(target);
      next.set(target, existing ?? (yield* runLoop(target).pipe(Effect.forkScoped)));
    }
    yield* Ref.set(loops, next);
  });

  const start: GlobalSkillSync["Service"]["start"] = Effect.fn("GlobalSkillSync.start")(
    function* () {
      yield* Effect.gen(function* () {
        while (true) {
          yield* reconcile().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("watching linked environments for Global Skills to sync failed", {
                cause,
              }),
            ),
          );
          yield* Effect.sleep(RECONCILE_EVERY);
        }
      }).pipe(Effect.forkScoped);
    },
  );

  return GlobalSkillSync.of({ start });
});

export const layer = Layer.effect(GlobalSkillSync, make);
