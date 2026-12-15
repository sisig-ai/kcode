/**
 * Drives each linked environment's copy of a Suite's artifacts, goal, memory and wiki: one loop per
 * (active Suite, linked environment with members) pushes it and holds the call open, and stores what
 * changed there. A failure is retried, never fatal.
 */
import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type Suite,
  type SuiteId,
  type SuiteMemoryEntry,
  type SuitesSnapshot,
  suiteScopeId,
} from "@kcode/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest of the memory already in hand.
import * as NodeCrypto from "node:crypto";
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
import * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as SuiteKanban from "../kanban/SuiteKanban.ts";
import * as KanbanRemote from "../kanban/kanbanRemote.ts";
import type { KanbanSyncAck, KanbanSyncOp, KanbanSyncSnapshot } from "../kanban/kanbanSync.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";
import { SuiteSyncToolkit } from "../mcp/toolkits/suiteSync/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SuiteWiki from "../wiki/SuiteWiki.ts";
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

/**
 * Whether a linked machine has shown it understands the goal and memory arguments. An older build
 * rejects them outright, so they are only sent once its answer carried a memory stamp.
 */
type MemorySharing = "unknown" | "yes" | "no";

interface PeerState {
  sharesMemory: MemorySharing;
  /** Whether that machine has answered with a wiki stamp, so it takes the wiki argument. */
  sharesWiki: MemorySharing;
  /** Whether that machine's build reads a refused memory acknowledgement. */
  readsRefusals: boolean;
  /** Whether that machine's build reads a memory entry's origin; an older one is sent none. */
  readsOrigins: boolean;
  /** Whether that machine has answered with a Kanban revision, so it takes the kanban argument. */
  sharesKanban: MemorySharing;
}

type Push = {
  readonly acks: ReadonlyArray<SuiteMirror.SuiteSyncAck>;
  readonly contents: ReadonlyArray<SuiteMirror.SuiteSyncContent>;
  readonly memory?: {
    /** The stamp of these entries as they are sent, so a write made since they were read is not masked. */
    readonly stamp: string;
    readonly entries: ReadonlyArray<SuiteMemoryEntry>;
    readonly acks: ReadonlyArray<SuiteMirror.SuiteSyncMemoryAck>;
  };
  readonly wiki?: {
    readonly stamp: string;
    readonly snapshot: SuiteMirror.SuiteSyncWikiSnapshot;
  };
  readonly kanban?: {
    readonly revision: number;
    readonly prefix: string;
    readonly snapshot?: KanbanSyncSnapshot;
    readonly acks: ReadonlyArray<KanbanSyncAck>;
  };
};

const EMPTY_PUSH: Push = { acks: [], contents: [] };

/** A Suite with its wiki off sends no pages, only the flag that says so. */
const emptyWikiSnapshot = (): SuiteMirror.SuiteSyncWikiSnapshot => ({
  enabled: false,
  compiledThrough: null,
  pendingClaims: 0,
  openConflicts: 0,
  categories: [],
  pages: [],
  omittedPages: 0,
});

/** The same idea as the memory signature, for the wiki stamp a peer answered with. */
const wikiSignatureOf = (answered: string | null | undefined, current: string) =>
  JSON.stringify([answered ?? null, current]);

/** The Kanban signature: the revision the peer holds, the revision here, and the ops it offered. */
const kanbanSignatureOf = (
  answered: number | null | undefined,
  current: number,
  offered: ReadonlyArray<KanbanSyncOp>,
) => JSON.stringify([answered ?? null, current, offered.map((op) => op.opId)]);

const jsonLengthOf = (value: unknown): number => JSON.stringify(value).length;

/** What the other machine handed back, so an iteration that changes nothing can be told apart. */
const signatureOf = (changed: ReadonlyArray<SuiteMirror.SuiteSyncChanged>) =>
  changed.length === 0 ? "" : JSON.stringify(changed.map(({ name, localSeq }) => [name, localSeq]));

/** The same, for the memory the other machine handed back. */
const memorySignatureOf = (
  stamp: string | null,
  changed: ReadonlyArray<SuiteMirror.SuiteSyncMemoryChanged>,
) => JSON.stringify([stamp, changed.map(({ key, localSeq }) => [key, localSeq])]);

/**
 * A short stable stamp of the Suite's whole memory, so both sides can tell whether the copy holds
 * what the Suite holds without sending the text when nothing changed. An entry's origin is part of
 * it, so a change of origin alone is a change; a peer that reads no origins stamps without them, so
 * the stamp it echoes is the one home keeps for it.
 */
const memoryStampOf = (entries: ReadonlyArray<SuiteMemoryEntry>, withOrigins = true) => {
  const sorted = [...entries].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  const text = JSON.stringify(
    sorted.map((entry) => [
      entry.key,
      entry.text,
      entry.kind,
      entry.updatedAt,
      entry.updatedByThreadId ?? null,
      ...(withOrigins ? [entry.origin ?? "coordinator"] : []),
    ]),
  );
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
};

/** An entry in the form a peer takes it: one whose build reads no origin is sent it without. */
const forPeer = (entry: SuiteMemoryEntry, withOrigins: boolean): SuiteMemoryEntry => {
  if (withOrigins) return entry;
  const { origin: _origin, ...rest } = entry;
  return rest;
};

/**
 * A short stable stamp of only the user's decisions. Owner entries are picked before any origin
 * is stripped for a peer, so a decision of any kind still counts for a peer that reads no origin.
 */
const ownerStampOf = (entries: ReadonlyArray<SuiteMemoryEntry>, withOrigins = true) =>
  memoryStampOf(
    entries.filter(isOwnerEntry).map((entry) => forPeer(entry, withOrigins)),
    withOrigins,
  );

/** The wiki stamp: the Suite's own wiki stamp, plus the stamp of the owner entries it renders. */
const wikiStampOf = (suite: Suite, ownerStamp: string) =>
  `${suite.wiki?.stamp ?? ""}:${ownerStamp}`;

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
  readonly peer: PeerState;
}

export class SuiteRemoteSync extends Context.Service<
  SuiteRemoteSync,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("kcode/suite/SuiteRemoteSync") {}

const pairKey = (suiteId: SuiteId, target: EnvironmentId) => `${suiteId}:${target}`;

/**
 * What a loop pushes, so an unchanged Suite does not wake one up. The goal and the memory go only
 * to a machine that has said it shares memory, so until it says so they cannot wake the loop.
 * The wiki stamp rides the same gate for the wiki, and folds the owner-memory stamp in because the
 * generated standing-orders page is rendered from owner memories, which no wiki table records.
 */
const fingerprintOf = (
  suite: Suite,
  target: EnvironmentId,
  memoryStamp: string,
  sharesMemory: MemorySharing,
  wikiStamp: string,
  sharesWiki: MemorySharing,
  sharesKanban: MemorySharing,
) =>
  JSON.stringify([
    suite.title,
    suite.members
      .filter((member) => member.environmentId === target)
      .map(({ threadId }) => threadId),
    suite.artifacts.map((artifact) => [artifact.name, artifact.revision]),
    sharesMemory === "yes" ? [suite.goal, memoryStamp] : null,
    sharesWiki === "yes" ? wikiStamp : null,
    sharesKanban === "yes" ? (suite.kanban?.stamp ?? "") : null,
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
  const wiki = yield* SuiteWiki.SuiteWiki;
  const sql = yield* SqlClient.SqlClient;
  const kanban = yield* SuiteKanban.SuiteKanban;
  // The same link the MCP tools use, read from the context rather than required: without links
  // wired here there is nothing to sync, and nothing should fail.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const loops = yield* Ref.make(new Map<string, PairEntry>());

  const readKanbanNow = (suiteId: SuiteId) =>
    KanbanRemote.readKanbanRevision(suiteId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(SuiteKanban.SuiteKanban, kanban),
      Effect.provideService(SuiteService.SuiteService, suites),
    );

  const buildKanbanNow = (suiteId: SuiteId, budget: number) =>
    KanbanRemote.buildKanbanSnapshot(suiteId, budget).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(SuiteKanban.SuiteKanban, kanban),
      Effect.provideService(SuiteService.SuiteService, suites),
    );

  const applyKanbanOps = (
    suiteId: SuiteId,
    target: EnvironmentId,
    ops: ReadonlyArray<KanbanSyncOp>,
  ) =>
    KanbanRemote.applyRemoteOps({ suiteId, sourceEnvironmentId: target, ops }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(SuiteKanban.SuiteKanban, kanban),
      Effect.provideService(SuiteService.SuiteService, suites),
      Effect.provideService(ControlPlane.ControlPlane, controlPlane),
    );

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
    stamp: string,
    includeMemory: boolean,
    wikiStamp: string,
    includeWiki: boolean,
    kanbanNow: { readonly prefix: string; readonly revision: number },
    includeKanban: boolean,
  ): SuiteMirror.SuiteSyncInput => ({
    homeEnvironmentId: environmentId,
    suiteId: suite.id,
    suiteTitle: suite.title,
    threadIds: suite.members
      .filter((member) => member.environmentId === target)
      .map(({ threadId }) => threadId),
    artifacts: suite.artifacts.map(({ name, revision }) => ({ name, revision })),
    // An older linked machine rejects these arguments, so they only go to one that understands them.
    ...(includeMemory
      ? {
          suiteGoal: suite.goal,
          memory:
            push.memory === undefined
              ? { stamp }
              : {
                  stamp: push.memory.stamp,
                  entries: [...push.memory.entries],
                  acks: [...push.memory.acks],
                },
        }
      : {}),
    // The wiki argument is gated on that machine's own answer, like the memory above.
    ...(includeWiki
      ? {
          wiki:
            push.wiki === undefined
              ? { stamp: wikiStamp }
              : { stamp: push.wiki.stamp, snapshot: push.wiki.snapshot },
        }
      : {}),
    // The kanban argument is gated on that machine's own answer, like the memory above.
    ...(includeKanban
      ? {
          kanban:
            push.kanban === undefined
              ? { revision: kanbanNow.revision, prefix: kanbanNow.prefix }
              : {
                  revision: push.kanban.revision,
                  prefix: push.kanban.prefix,
                  ...(push.kanban.snapshot === undefined ? {} : { snapshot: push.kanban.snapshot }),
                  ...(push.kanban.acks.length === 0 ? {} : { acks: [...push.kanban.acks] }),
                },
        }
      : {}),
    waitMs,
    ...(push.contents.length === 0 ? {} : { contents: [...push.contents] }),
    ...(push.acks.length === 0 ? {} : { acks: [...push.acks] }),
  });

  /** A Suite that is gone has no memory to hand over, so it reads as an empty one here. */
  const readMemoriesOrEmpty = (suiteId: SuiteId) =>
    suites
      .readMemories({ suiteId })
      .pipe(Effect.orElseSucceed((): ReadonlyArray<SuiteMemoryEntry> => []));

  /** Both memory stamps from one read: the whole memory's, and the owner entries' for the wiki. */
  const memoryStampsFor = Effect.fnUntraced(function* (suiteId: SuiteId, withOrigins: boolean) {
    const entries = yield* readMemoriesOrEmpty(suiteId);
    return {
      entries,
      stamp: memoryStampOf(
        entries.map((entry) => forPeer(entry, withOrigins)),
        withOrigins,
      ),
      ownerStamp: ownerStampOf(entries, withOrigins),
    };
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

  /**
   * Stores what a member thread there changed in the Suite's memory, as a member's whatever thread
   * id it carried. A change stored, or one that lost to a newer write, is acknowledged. A refused
   * one is acknowledged with its reason, so that machine stops offering it and takes home's entry
   * back. A store failure is not acknowledged, so it offers the change again on a later call.
   */
  const applyMemoryChanged = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    changed: ReadonlyArray<SuiteMirror.SuiteSyncMemoryChanged>,
    readsRefusals: boolean,
  ) {
    const acks: Array<SuiteMirror.SuiteSyncMemoryAck> = [];
    if (changed.length === 0) return acks;
    const current = yield* readMemoriesOrEmpty(suiteId);
    const here = new Map(current.map((entry) => [entry.key, entry]));
    const origin = "member" as const;
    for (const change of changed) {
      const existing = here.get(change.key);
      const threadId =
        change.updatedByThreadId === null ? {} : { threadId: change.updatedByThreadId };
      const apply = change.deleted
        ? existing !== undefined && existing.updatedAt <= change.updatedAt
          ? suites
              .forgetMemory({ suiteId, key: change.key, ...threadId, origin })
              .pipe(Effect.asVoid)
          : Effect.void
        : existing === undefined || existing.updatedAt < change.updatedAt
          ? suites
              .writeMemory({
                suiteId,
                key: change.key,
                text: change.text,
                kind: change.kind,
                ...threadId,
                origin,
                updatedAt: change.updatedAt,
              })
              .pipe(Effect.asVoid)
          : Effect.void;
      const outcome = yield* apply.pipe(
        Effect.as({ _tag: "accepted" } as const),
        Effect.catchTags({
          SuiteInputError: (error) =>
            Effect.succeed({ _tag: "refused", reason: error.reason } as const),
          SuiteNotFoundError: () =>
            Effect.succeed({ _tag: "refused", reason: "That Suite no longer exists." } as const),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("storing a Suite memory from a linked environment failed", {
            suiteId,
            key: change.key,
            cause,
          }).pipe(Effect.as({ _tag: "retry" } as const)),
        ),
      );
      if (outcome._tag === "retry") continue;
      if (outcome._tag === "refused") {
        yield* Effect.logInfo("refused a Suite memory change from a linked environment", {
          suiteId,
          key: change.key,
          reason: outcome.reason,
        });
      }
      acks.push({
        key: change.key,
        localSeq: change.localSeq,
        ...(outcome._tag === "refused" && readsRefusals ? { refused: outcome.reason } : {}),
      });
    }
    return acks;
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
   * The wiki snapshot for one call, newest pages first within the content budget. The generated
   * standing-orders page always rides, and the pages left out are counted, not silently dropped.
   */
  const boundedWikiSnapshot = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const snapshot = yield* wiki.agentSnapshot(suiteId).pipe(
      Effect.catchTags({
        SuiteWikiError: () =>
          Effect.logWarning("reading the Suite wiki for a linked environment failed", {
            suiteId,
          }).pipe(Effect.as(emptyWikiSnapshot())),
      }),
    );
    if (!snapshot.enabled) return emptyWikiSnapshot();
    const standing = snapshot.pages.find((page) => page.generated);
    const ordered = snapshot.pages
      .filter((page) => !page.generated)
      .sort(
        (left, right) =>
          right.updatedAt.localeCompare(left.updatedAt) || left.slug.localeCompare(right.slug),
      );
    let budget = CONTENT_PUSH_BUDGET;
    const kept: Array<(typeof ordered)[number]> = [];
    for (const page of ordered) {
      const cost = jsonLengthOf(page);
      if (kept.length > 0 && cost > budget) break;
      budget -= cost;
      kept.push(page);
    }
    return {
      enabled: true,
      compiledThrough: snapshot.compiledThrough,
      pendingClaims: snapshot.pendingClaims,
      openConflicts: snapshot.openConflicts,
      categories: snapshot.categories.map((entry) => ({ ...entry })),
      pages: [...(standing === undefined ? [] : [standing]), ...kept],
      omittedPages: ordered.length - kept.length,
    } satisfies SuiteMirror.SuiteSyncWikiSnapshot;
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
    peer: PeerState,
  ): Effect.fn.Return<Exchange, SuiteService.SuiteStoreError | OrchestratorMcpFailure> {
    const {
      entries: memoryEntries,
      stamp,
      ownerStamp,
    } = yield* memoryStampsFor(suite.id, peer.readsOrigins);
    const shares = peer.sharesMemory;
    const sharesWikiBefore = peer.sharesWiki;
    const sharesKanbanBefore = peer.sharesKanban;
    // A Kanban read failure sends no kanban argument on this call; artifacts, memory and wiki go on.
    const kanbanNow = yield* readKanbanNow(suite.id).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("reading the Kanban revision for a linked environment failed", {
          suiteId: suite.id,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    );
    const readsOriginsBefore = peer.readsOrigins;
    // The wiki stamp folds the owner-memory stamp in: the standing-orders page is owner memory
    // rendered, and no wiki table moves when that memory changes.
    const wikiStamp = wikiStampOf(suite, ownerStamp);
    // A peer that has not said whether it shares memory is asked at once, without the arguments an
    // older build rejects, so the answer says which build it is. The wiki is asked the same way.
    const holding =
      hold &&
      shares !== "unknown" &&
      sharesWikiBefore !== "unknown" &&
      sharesKanbanBefore !== "unknown" &&
      kanbanNow !== undefined;
    // A Suite change between exchanges can move the wiki stamp while a snapshot from the previous
    // one is waiting to go; send the snapshot for the current state instead of the stale one.
    const pushForCall =
      push.wiki !== undefined && push.wiki.stamp !== wikiStamp
        ? { ...push, wiki: { stamp: wikiStamp, snapshot: yield* boundedWikiSnapshot(suite.id) } }
        : push;
    const call = () =>
      callPeer(
        suite.id,
        target,
        inputFor(
          suite,
          target,
          pushForCall,
          holding ? SYNC_WAIT_MS : 0,
          stamp,
          shares === "yes",
          wikiStamp,
          sharesWikiBefore === "yes",
          kanbanNow ?? { prefix: "", revision: 0 },
          sharesKanbanBefore === "yes" && kanbanNow !== undefined,
        ),
      );
    // Only a hold is worth interrupting. A follow-up call answers at once, and cancelling it would
    // drop the acknowledgements and the contents it carries, which then never reach the copy there.
    const answered = holding
      ? yield* Effect.raceFirst(
          call().pipe(Effect.map((result) => ({ _tag: "result", result }) as const)),
          Queue.take(signals).pipe(Effect.map((signal) => ({ _tag: "signal", signal }) as const)),
        )
      : yield* call().pipe(Effect.map((result) => ({ _tag: "result", result }) as const));
    if (answered._tag === "signal") return { kind: "signal", signal: answered.signal };
    const result = answered.result;
    // Only a build that knows the memory arguments answers with a stamp, null or a string.
    if (shares === "unknown") {
      peer.sharesMemory = result.memoryStamp === undefined ? "no" : "yes";
    }
    // Only a build that knows the wiki argument answers with a wiki stamp, null or a string.
    if (sharesWikiBefore === "unknown") {
      peer.sharesWiki = result.wikiStamp === undefined ? "no" : "yes";
    }
    // Only a build that knows the kanban argument answers with a kanban revision, null or a number.
    if (sharesKanbanBefore === "unknown") {
      peer.sharesKanban = result.kanbanRevision === undefined ? "no" : "yes";
    }
    peer.readsRefusals = result.memoryRefusals === true;
    peer.readsOrigins = result.memoryOrigins === true;
    if (result.settledThreadIds !== undefined) {
      yield* suites.setRemoteSettledMembers({
        suiteId: suite.id,
        environmentId: target,
        threadIds: result.settledThreadIds,
      });
    }
    const appliesMemory = peer.sharesMemory === "yes";
    const appliesWiki = peer.sharesWiki === "yes";
    // An answer without a Kanban revision while already "yes" (that machine's Kanban failed)
    // applies no ops and sends no snapshot on this step, without flipping the peer to "no".
    const appliesKanban = peer.sharesKanban === "yes" && result.kanbanRevision !== undefined;
    // A peer that just said it shares memory must be offered the goal and stamp at once, not on a
    // hold that would only end after a change it has never been able to report.
    const probed = shares === "unknown" && appliesMemory;
    const probedWiki = sharesWikiBefore === "unknown" && appliesWiki;
    const probedKanban = sharesKanbanBefore === "unknown" && appliesKanban;
    // The stamp as this answer left the peer's variant of it, so the one sent is the one it echoes.
    // Both variants come from the memory read above, so a peer that changed variant needs no reread.
    const wikiStampNow = wikiStampOf(
      suite,
      peer.readsOrigins === readsOriginsBefore
        ? ownerStamp
        : ownerStampOf(memoryEntries, peer.readsOrigins),
    );
    const applied = yield* applyChanged(suite.id, result.changed);
    // Kanban ops run after the artifacts, so a link to an artifact written in this same call works.
    // Any Kanban step failing here only drops Kanban from this exchange: it is logged, no kanban
    // argument is pushed, and the other parts of the sync still send their acknowledgements.
    const offeredKanbanOps = appliesKanban ? (result.kanbanOps ?? []) : [];
    let kanbanStepFailed = kanbanNow === undefined;
    let kanbanAcks: ReadonlyArray<KanbanSyncAck> = [];
    if (appliesKanban && !kanbanStepFailed) {
      const appliedOps = yield* applyKanbanOps(suite.id, target, offeredKanbanOps).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("applying Kanban changes from a linked environment failed", {
            suiteId: suite.id,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (appliedOps === undefined) kanbanStepFailed = true;
      else kanbanAcks = appliedOps;
    }
    let kanbanAfter: { readonly prefix: string; readonly revision: number } | undefined = undefined;
    if (appliesKanban && !kanbanStepFailed) {
      kanbanAfter = yield* readKanbanNow(suite.id).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reading the Kanban revision for a linked environment failed", {
            suiteId: suite.id,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (kanbanAfter === undefined) {
        kanbanStepFailed = true;
        kanbanAcks = [];
      }
    }
    let pushKanban =
      appliesKanban &&
      !kanbanStepFailed &&
      kanbanAfter !== undefined &&
      (probedKanban || result.kanbanRevision !== kanbanAfter.revision || kanbanAcks.length > 0);
    let builtKanban:
      | {
          readonly prefix: string;
          readonly revision: number;
          readonly snapshot: KanbanSyncSnapshot;
        }
      | undefined = undefined;
    if (pushKanban && kanbanAfter !== undefined && result.kanbanRevision !== kanbanAfter.revision) {
      builtKanban = yield* buildKanbanNow(suite.id, CONTENT_PUSH_BUDGET).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("building a Kanban snapshot for a linked environment failed", {
            suiteId: suite.id,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (builtKanban === undefined) {
        kanbanStepFailed = true;
        kanbanAcks = [];
      }
    }
    pushKanban = pushKanban && !kanbanStepFailed;
    const kanbanSignature =
      offeredKanbanOps.length > 0 || pushKanban
        ? kanbanSignatureOf(
            result.kanbanRevision,
            kanbanAfter?.revision ?? kanbanNow?.revision ?? 0,
            offeredKanbanOps,
          )
        : "";
    const memoryAcks = appliesMemory
      ? yield* applyMemoryChanged(suite.id, result.memoryChanged ?? [], peer.readsRefusals)
      : [];
    const contents = yield* contentsFor(suite.id, [...result.need, ...applied.push]);
    // An older linked machine is never answered with a stamp, so it is never sent the memory.
    const memoryStamp = result.memoryStamp;
    const pushMemory =
      appliesMemory &&
      (probed ||
        memoryStamp === undefined ||
        memoryStamp === null ||
        memoryStamp !== stamp ||
        memoryAcks.length > 0);
    const memorySignature = pushMemory
      ? memorySignatureOf(memoryStamp ?? null, result.memoryChanged ?? [])
      : "";
    const artifactSignature = signatureOf(result.changed);
    // A peer whose build reads no origin is sent the entries without one, so nothing it decodes has
    // a field it does not know.
    const entries = pushMemory
      ? (yield* readMemoriesOrEmpty(suite.id)).map((entry) => forPeer(entry, peer.readsOrigins))
      : [];
    // A peer that answered with no wiki stamp, or an older one, is sent the snapshot on the next
    // call; one already holding this stamp is sent the stamp alone.
    const pushWiki =
      appliesWiki &&
      (probedWiki || result.wikiStamp === undefined || result.wikiStamp !== wikiStampNow);
    const wikiSnapshot = pushWiki ? yield* boundedWikiSnapshot(suite.id) : undefined;
    const wikiSignature = pushWiki ? wikiSignatureOf(result.wikiStamp, wikiStampNow) : "";
    return {
      kind: "pushed",
      push: {
        acks: applied.acks,
        contents,
        ...(pushMemory
          ? {
              memory: {
                stamp: memoryStampOf(entries, peer.readsOrigins),
                entries,
                acks: memoryAcks,
              },
            }
          : {}),
        ...(wikiSnapshot === undefined
          ? {}
          : { wiki: { stamp: wikiStampNow, snapshot: wikiSnapshot } }),
        ...(pushKanban
          ? {
              kanban: {
                revision: builtKanban?.revision ?? kanbanAfter?.revision ?? 0,
                prefix: builtKanban?.prefix ?? kanbanAfter?.prefix ?? "",
                ...(builtKanban === undefined ? {} : { snapshot: builtKanban.snapshot }),
                acks: kanbanAcks,
              },
            }
          : {}),
      },
      signature:
        artifactSignature === "" &&
        memorySignature === "" &&
        wikiSignature === "" &&
        kanbanSignature === ""
          ? ""
          : `${artifactSignature}|${memorySignature}|${wikiSignature}|${kanbanSignature}`,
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
    peer: PeerState,
  ): Effect.fn.Return<PairRun, SuiteService.SuiteStoreError | OrchestratorMcpFailure> {
    const suite = yield* suites
      .get(suiteId)
      .pipe(Effect.catchTags({ SuiteNotFoundError: () => Effect.succeed(null) }));
    if (suite === null) return { outcome: "done", signature: "" } as const;

    let push = EMPTY_PUSH;
    let hold = true;
    let previous = "";
    while (true) {
      const step = yield* exchange(suite, target, push, hold, signals, peer);
      if (step.kind === "signal") {
        if (step.signal === "changed") return { outcome: "again", signature: previous } as const;
        const finalStamps = yield* memoryStampsFor(suite.id, peer.readsOrigins);
        const finalKanban = yield* readKanbanNow(suite.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reading the Kanban revision for a final linked call failed", {
              suiteId: suite.id,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
        yield* callPeer(suite.id, target, {
          ...inputFor(
            suite,
            target,
            EMPTY_PUSH,
            0,
            finalStamps.stamp,
            peer.sharesMemory === "yes",
            wikiStampOf(suite, finalStamps.ownerStamp),
            peer.sharesWiki === "yes",
            finalKanban ?? { prefix: "", revision: 0 },
            peer.sharesKanban === "yes" && finalKanban !== undefined,
          ),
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
      if (
        step.push.acks.length === 0 &&
        step.push.contents.length === 0 &&
        step.push.memory === undefined &&
        step.push.wiki === undefined &&
        step.push.kanban === undefined
      ) {
        return { outcome: "again", signature: step.signature } as const;
      }
      push = step.push;
    }
  });

  const runPair = Effect.fn("SuiteRemoteSync.runPair")(function* (
    suiteId: SuiteId,
    target: EnvironmentId,
    signals: Queue.Queue<Signal>,
    peer: PeerState,
  ) {
    let warned = false;
    // An iteration that ends where the last one did is not retried at once: it would spin.
    let previous: string | null = null;
    while (true) {
      const step = yield* syncPair(suiteId, target, signals, peer).pipe(Effect.result);
      if (step._tag === "Failure") {
        if (!warned) {
          warned = true;
          yield* Effect.logWarning(
            "syncing a Suite with a linked environment failed; retrying in a moment",
            { suiteId, environmentId: target, reason: failureReason(step.failure) },
          );
        }
        // It may have been updated or downgraded, so the next call asks again what it understands.
        peer.sharesMemory = "unknown";
        peer.sharesWiki = "unknown";
        peer.sharesKanban = "unknown";
        peer.readsOrigins = false;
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
    const desired = new Map<
      string,
      {
        readonly suite: Suite;
        readonly target: EnvironmentId;
        readonly memoryStamp: string;
        readonly wikiStamp: string;
      }
    >();
    for (const suite of snapshot.suites) {
      if (suite.archivedAt !== null) continue;
      // A machine that only holds a standby copy has nothing to push to the Suite's members.
      if (!(yield* controlPlane.isOwnedHere(suiteScopeId(suite.id)))) continue;
      const targets = new Set(
        suite.members
          .filter((member) => member.environmentId !== environmentId)
          .map((member) => member.environmentId),
      );
      if (targets.size === 0) continue;
      // The snapshot carries no memory text, so the stamps are read here to wake a loop on a change.
      const memoryEntries = yield* suites
        .readMemories({ suiteId: suite.id })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<SuiteMemoryEntry> => []));
      const memoryStamp = memoryStampOf(memoryEntries);
      // The Suite snapshot's wiki stamp already moves on a wiki write, an enable toggle and a
      // claim change; folding the owner-memory stamp in moves it on an owner memory change too.
      const wikiStamp = wikiStampOf(suite, ownerStampOf(memoryEntries));
      for (const target of targets) {
        desired.set(pairKey(suite.id, target), { suite, target, memoryStamp, wikiStamp });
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
    for (const [key, { suite, target, memoryStamp, wikiStamp }] of desired) {
      const entry = current.get(key);
      const peer: PeerState = entry?.peer ?? {
        // Which build that machine runs, kept for the life of this pair and asked again after a failure.
        sharesMemory: "unknown",
        sharesWiki: "unknown",
        sharesKanban: "unknown",
        readsRefusals: false,
        readsOrigins: false,
      };
      const fingerprint = fingerprintOf(
        suite,
        target,
        memoryStamp,
        peer.sharesMemory,
        wikiStamp,
        peer.sharesWiki,
        peer.sharesKanban,
      );
      if (entry === undefined) {
        const signals = yield* Queue.sliding<Signal>(1);
        const fiber = yield* runPair(suite.id, target, signals, peer).pipe(Effect.forkScoped);
        next.set(key, { suite, target, fingerprint, signals, fiber, peer });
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
