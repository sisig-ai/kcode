/**
 * Drives each linked environment's copy of a Suite's artifacts: one loop per (active Suite, linked
 * environment with members) pushes it and holds the call open, and stores what changed there. A
 * failure is retried, never fatal.
 */
import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type Suite,
  type SuiteId,
  type SuitesSnapshot,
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
import { SuiteSyncToolkit } from "../mcp/toolkits/suiteSync/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SuiteMirror from "./SuiteMirror.ts";
import * as SuiteService from "./SuiteService.ts";

/**
 * How long a call may hold while nothing changes there, so a change there arrives in seconds. It
 * stays well below the ~100 s idle drop of a KCode Connect relay, which would cut the hold.
 */
const SYNC_WAIT_MS = 60_000;

/** A call pushes at most this much artifact text, and the rest comes with the next one. */
const CONTENT_PUSH_BUDGET = 1_000_000;

const RETRY_AFTER = Duration.seconds(30);

/** How long the last call to a machine that lost its members may take before the loop is cut. */
const FINAL_SYNC_WAIT = Duration.seconds(10);

const CONFLICT_SUFFIX = " (conflict)";

/** How many names beside an artifact a lost edit may take before the last one is reused. */
const CONFLICT_COPY_LIMIT = 9;

type Signal = "changed" | "final";

type Push = {
  readonly acks: ReadonlyArray<SuiteMirror.SuiteSyncAck>;
  readonly contents: ReadonlyArray<SuiteMirror.SuiteSyncContent>;
};

const EMPTY_PUSH: Push = { acks: [], contents: [] };

/** What the other machine handed back, so an iteration that changes nothing can be told apart. */
const signatureOf = (changed: ReadonlyArray<SuiteMirror.SuiteSyncChanged>) =>
  changed.length === 0 ? "" : JSON.stringify(changed.map(({ name, localSeq }) => [name, localSeq]));

type Exchange =
  | { readonly kind: "signal"; readonly signal: Signal }
  | { readonly kind: "pushed"; readonly push: Push; readonly signature: string };

type PairRun =
  | { readonly outcome: "done"; readonly signature: string }
  | { readonly outcome: "again"; readonly signature: string };

interface PairEntry {
  readonly suite: Suite;
  readonly target: EnvironmentId;
  readonly fingerprint: string;
  readonly signals: Queue.Queue<Signal>;
  readonly fiber: Fiber.Fiber<void>;
}

export class SuiteRemoteSync extends Context.Service<
  SuiteRemoteSync,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("kcode/suite/SuiteRemoteSync") {}

const pairKey = (suiteId: SuiteId, target: EnvironmentId) => `${suiteId}:${target}`;

/** What a loop pushes, so an unchanged Suite does not wake one up. */
const fingerprintOf = (suite: Suite, target: EnvironmentId) =>
  JSON.stringify([
    suite.title,
    suite.members
      .filter((member) => member.environmentId === target)
      .map(({ threadId }) => threadId),
    suite.artifacts.map((artifact) => [artifact.name, artifact.revision]),
  ]);

/**
 * A conflict copy keeps the name beside the artifact it lost the race with, within the name limit.
 * `copy` numbers the copies of one artifact, so a real artifact that already has that name is not
 * overwritten.
 */
const conflictNameOf = (name: string, copy = 0) => {
  const suffix = copy === 0 ? CONFLICT_SUFFIX : `${CONFLICT_SUFFIX} ${copy + 1}`;
  const room = SUITE_ARTIFACT_NAME_MAX_LENGTH - suffix.length;
  const base = name.slice(0, room).trim();
  if (base.length === 0) return copy === 0 ? "conflict" : `conflict ${copy + 1}`;
  return `${base}${suffix}`;
};

const failureReason = (error: SuiteService.SuiteStoreError | OrchestratorMcpFailure) =>
  error._tag === "SuiteStoreError" ? `the Suite store failed to ${error.operation}` : error.message;

const make = Effect.gen(function* () {
  const suites = yield* SuiteService.SuiteService;
  // The same link the MCP tools use, read from the context rather than required: without links
  // wired here there is nothing to sync, and nothing should fail.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const loops = yield* Ref.make(new Map<string, PairEntry>());

  // No calling thread here: the Suite's own environment drives the sync for itself.
  const scopeFor = (
    suiteId: SuiteId,
    target: EnvironmentId,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId,
    requestNamespace: `suite-sync:${suiteId}:${target}`,
    thread: undefined,
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const callPeer = (
    suiteId: SuiteId,
    target: EnvironmentId,
    input: SuiteMirror.SuiteSyncInput,
  ): Effect.Effect<
    SuiteMirror.SuiteSyncResult,
    SuiteService.SuiteStoreError | OrchestratorMcpFailure
  > =>
    Option.isNone(forwarding)
      ? Effect.fail<SuiteService.SuiteStoreError | OrchestratorMcpFailure>(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This machine cannot reach linked environments.",
          }),
        )
      : forwarding.value.call(
          scopeFor(suiteId, target),
          SuiteSyncToolkit.tools.kcode_suite_sync,
          target,
          input,
        );

  const inputFor = (
    suite: Suite,
    target: EnvironmentId,
    push: Push,
    waitMs: number,
  ): SuiteMirror.SuiteSyncInput => ({
    homeEnvironmentId: environmentId,
    suiteId: suite.id,
    suiteTitle: suite.title,
    threadIds: suite.members
      .filter((member) => member.environmentId === target)
      .map(({ threadId }) => threadId),
    artifacts: suite.artifacts.map(({ name, revision }) => ({ name, revision })),
    waitMs,
    ...(push.contents.length === 0 ? {} : { contents: [...push.contents] }),
    ...(push.acks.length === 0 ? {} : { acks: [...push.acks] }),
  });

  /**
   * Stores what a member thread there changed. Home keeps its own text on a conflict and saves the
   * other edit beside it, then acknowledges the original so that machine takes home's text back.
   */
  const applyChanged = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    changed: ReadonlyArray<SuiteMirror.SuiteSyncChanged>,
  ) {
    const acks: Array<SuiteMirror.SuiteSyncAck> = [];
    // Names home's text must win back on this call, because the other copy was kept beside it.
    const push: Array<string> = [];
    for (const artifact of changed) {
      if (artifact.deleted) {
        // A delete from a stale copy must not remove a newer edit home made after that copy.
        const current = yield* suites
          .readArtifact({ suiteId, name: artifact.name })
          .pipe(Effect.option);
        if (Option.isSome(current) && current.value.revision !== artifact.baseRevision) {
          acks.push({
            name: artifact.name,
            revision: current.value.revision,
            localSeq: artifact.localSeq,
          });
          push.push(artifact.name);
          continue;
        }
        yield* suites
          .deleteArtifact({ suiteId, name: artifact.name })
          .pipe(Effect.orElseSucceed(() => ({ removed: false })));
        acks.push({ name: artifact.name, revision: null, localSeq: artifact.localSeq });
        continue;
      }
      const written = yield* suites
        .writeArtifact({
          suiteId,
          name: artifact.name,
          content: artifact.content,
          expectedRevision: artifact.baseRevision,
          ...(artifact.updatedByThreadId === null ? {} : { threadId: artifact.updatedByThreadId }),
        })
        .pipe(Effect.result);
      if (written._tag === "Success") {
        acks.push({
          name: artifact.name,
          revision: written.success.revision,
          localSeq: artifact.localSeq,
        });
        continue;
      }
      if (written.failure._tag === "SuiteNotFoundError") {
        // The Suite is gone here, so the copy there is stale whatever it holds.
        acks.push({ name: artifact.name, revision: null, localSeq: artifact.localSeq });
        continue;
      }
      if (written.failure._tag === "SuiteArtifactConflictError") {
        const current = yield* suites
          .readArtifact({ suiteId, name: artifact.name })
          .pipe(Effect.option);
        // The text won the race after all: the change is already home's, so it needs no copy beside
        // it and no new revision.
        if (Option.isSome(current) && current.value.content === artifact.content) {
          acks.push({
            name: artifact.name,
            revision: current.value.revision,
            localSeq: artifact.localSeq,
          });
          continue;
        }
        // A copy that already holds this text stays where it is: another revision would only make
        // every client fetch the same text again.
        const copy = yield* conflictTarget(suiteId, artifact.name, artifact.content);
        if (copy !== null) {
          yield* suites.writeArtifact({ suiteId, name: copy, content: artifact.content }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("saving a conflicting artifact from a linked environment failed", {
                suiteId,
                name: artifact.name,
                cause,
              }),
            ),
          );
        }
        acks.push({
          name: artifact.name,
          revision: written.failure.currentRevision,
          localSeq: artifact.localSeq,
        });
        push.push(artifact.name);
        continue;
      }
      // Refused here: acknowledge anyway, or that machine offers the same change forever.
      yield* Effect.logWarning("storing an artifact from a linked environment failed", {
        suiteId,
        name: artifact.name,
        reason: written.failure._tag === "SuiteInputError" ? written.failure.reason : "unknown",
      });
      const current = yield* suites
        .readArtifact({ suiteId, name: artifact.name })
        .pipe(Effect.option);
      acks.push({
        name: artifact.name,
        revision: Option.isSome(current) ? current.value.revision : null,
        localSeq: artifact.localSeq,
      });
    }
    return { acks, push };
  });

  const contentsFor = Effect.fnUntraced(function* (suiteId: SuiteId, need: ReadonlyArray<string>) {
    const contents: Array<SuiteMirror.SuiteSyncContent> = [];
    let budget = CONTENT_PUSH_BUDGET;
    for (const name of need) {
      const artifact = yield* suites.readArtifact({ suiteId, name }).pipe(Effect.option);
      if (Option.isNone(artifact)) continue;
      const cost = artifact.value.content.length;
      // The names left out are still in `need` there, so the next call carries them.
      if (contents.length > 0 && cost > budget) break;
      budget -= cost;
      contents.push({
        name: artifact.value.name,
        revision: artifact.value.revision,
        content: artifact.value.content,
        updatedAt: artifact.value.updatedAt,
      });
    }
    return contents;
  });

  /**
   * Where a losing edit is kept beside its artifact, or null when that text is already there. A name
   * a person used for their own artifact is stepped over, and the last one is reused at the bound.
   */
  const conflictTarget = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    name: string,
    content: string,
  ) {
    let last = conflictNameOf(name);
    for (let copy = 0; copy <= CONFLICT_COPY_LIMIT; copy += 1) {
      last = conflictNameOf(name, copy);
      const existing = yield* suites.readArtifact({ suiteId, name: last }).pipe(Effect.option);
      if (Option.isNone(existing)) return last;
      if (existing.value.content === content) return null;
    }
    return last;
  });

  /** One call there, applied here, and what to push with the next one. */
  const exchange = Effect.fnUntraced(function* (
    suite: Suite,
    target: EnvironmentId,
    push: Push,
    hold: boolean,
    signals: Queue.Queue<Signal>,
  ): Effect.fn.Return<Exchange, SuiteService.SuiteStoreError | OrchestratorMcpFailure> {
    const call = () =>
      callPeer(suite.id, target, inputFor(suite, target, push, hold ? SYNC_WAIT_MS : 0));
    // Only a hold is worth interrupting. A follow-up call answers at once, and cancelling it would
    // drop the acknowledgements and the contents it carries, which then never reach the copy there.
    const answered = hold
      ? yield* Effect.raceFirst(
          call().pipe(Effect.map((result) => ({ _tag: "result", result }) as const)),
          Queue.take(signals).pipe(Effect.map((signal) => ({ _tag: "signal", signal }) as const)),
        )
      : yield* call().pipe(Effect.map((result) => ({ _tag: "result", result }) as const));
    if (answered._tag === "signal") return { kind: "signal", signal: answered.signal };
    const applied = yield* applyChanged(suite.id, answered.result.changed);
    const contents = yield* contentsFor(suite.id, [...answered.result.need, ...applied.push]);
    return {
      kind: "pushed",
      push: { acks: applied.acks, contents },
      signature: signatureOf(answered.result.changed),
    };
  });

  /**
   * One pair until it must be restarted: push, hold, and follow up at once while either side still
   * has something to hand over. A Suite that is archived or has no members here gets one last call
   * with no members, so that machine drops them.
   */
  const syncPair = Effect.fn("SuiteRemoteSync.syncPair")(function* (
    suiteId: SuiteId,
    target: EnvironmentId,
    signals: Queue.Queue<Signal>,
  ): Effect.fn.Return<PairRun, SuiteService.SuiteStoreError | OrchestratorMcpFailure> {
    const suite = yield* suites
      .get(suiteId)
      .pipe(Effect.catchTags({ SuiteNotFoundError: () => Effect.succeed(null) }));
    if (suite === null) return { outcome: "done", signature: "" } as const;

    let push = EMPTY_PUSH;
    let hold = true;
    let previous = "";
    while (true) {
      const step = yield* exchange(suite, target, push, hold, signals);
      if (step.kind === "signal") {
        if (step.signal === "changed") return { outcome: "again", signature: previous } as const;
        yield* callPeer(suite.id, target, {
          ...inputFor(suite, target, EMPTY_PUSH, 0),
          threadIds: [],
        }).pipe(Effect.ignore);
        return { outcome: "done", signature: previous } as const;
      }
      // It hands back the change it was just given: nothing was taken there, so stop here rather
      // than apply the same change again.
      if (step.signature !== "" && step.signature === previous) {
        return { outcome: "again", signature: step.signature } as const;
      }
      previous = step.signature;
      hold = false;
      if (step.push.acks.length === 0 && step.push.contents.length === 0) {
        return { outcome: "again", signature: step.signature } as const;
      }
      push = step.push;
    }
  });

  const runPair = Effect.fn("SuiteRemoteSync.runPair")(function* (
    suiteId: SuiteId,
    target: EnvironmentId,
    signals: Queue.Queue<Signal>,
  ) {
    let warned = false;
    // An iteration that ends where the last one did is not retried at once: it would spin.
    let previous: string | null = null;
    while (true) {
      const step = yield* syncPair(suiteId, target, signals).pipe(Effect.result);
      if (step._tag === "Failure") {
        if (!warned) {
          warned = true;
          yield* Effect.logWarning(
            "syncing a Suite with a linked environment failed; retrying in a moment",
            { suiteId, environmentId: target, reason: failureReason(step.failure) },
          );
        }
        previous = null;
        yield* Effect.sleep(RETRY_AFTER);
        continue;
      }
      warned = false;
      if (step.success.outcome === "done") return;
      const stalled = step.success.signature !== "" && step.success.signature === previous;
      previous = step.success.signature;
      if (stalled) yield* Effect.sleep(RETRY_AFTER);
    }
  });

  const reconcile = Effect.fn("SuiteRemoteSync.reconcile")(function* (snapshot: SuitesSnapshot) {
    const current = yield* Ref.get(loops);
    const desired = new Map<string, { readonly suite: Suite; readonly target: EnvironmentId }>();
    for (const suite of snapshot.suites) {
      if (suite.archivedAt !== null) continue;
      for (const member of suite.members) {
        if (member.environmentId === environmentId) continue;
        desired.set(pairKey(suite.id, member.environmentId), {
          suite,
          target: member.environmentId,
        });
      }
    }

    for (const [key, entry] of current) {
      if (desired.has(key)) continue;
      // The final call names no members, so that machine drops the Suite's threads before we stop.
      yield* Queue.offer(entry.signals, "final");
      yield* Fiber.await(entry.fiber).pipe(Effect.timeoutOption(FINAL_SYNC_WAIT));
      yield* Fiber.interrupt(entry.fiber);
    }

    const next = new Map<string, PairEntry>();
    for (const [key, { suite, target }] of desired) {
      const fingerprint = fingerprintOf(suite, target);
      const entry = current.get(key);
      if (entry === undefined) {
        const signals = yield* Queue.sliding<Signal>(1);
        const fiber = yield* runPair(suite.id, target, signals).pipe(Effect.forkScoped);
        next.set(key, { suite, target, fingerprint, signals, fiber });
        continue;
      }
      next.set(key, { ...entry, suite, fingerprint });
      if (entry.fingerprint !== fingerprint) yield* Queue.offer(entry.signals, "changed");
    }
    yield* Ref.set(loops, next);
  });

  const start: SuiteRemoteSync["Service"]["start"] = Effect.fn("SuiteRemoteSync.start")(
    function* () {
      yield* suites.changes.pipe(
        Stream.runForEach(reconcile),
        Effect.catchCause((cause) =>
          Effect.logWarning("stopped watching Suites for linked environments to sync", { cause }),
        ),
        Effect.forkScoped,
      );
    },
  );

  return SuiteRemoteSync.of({ start });
});

export const layer = Layer.effect(SuiteRemoteSync, make);
