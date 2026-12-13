/**
 * The copy of a Suite's artifacts, goal and memory a linked environment keeps, so the Suite's
 * member threads there have those tools while the Suite's own environment is asleep. Only the
 * Suite's environment drives the link: one call sends the members, the pushed contents, the memory
 * and the acknowledgements, and carries the changes made here back.
 */
import {
  EnvironmentId,
  isCoordinatorProjectId,
  MaestroMemoryKey,
  MaestroMemoryKind,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type SuiteArtifact,
  SuiteArtifactContent,
  SuiteArtifactName,
  type SuiteArtifactSummary,
  SuiteGoal,
  SuiteId,
  SuiteMemoryEntry,
  ThreadId,
  TrimmedNonEmptyString,
  WikiPage,
  SUITE_MEMORY_MAX_ENTRIES,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { memoryFullReason } from "../maestro/memoryLimit.ts";
import type { AgentWikiSnapshot } from "../wiki/agentView.ts";
import * as KanbanMirror from "../kanban/KanbanMirror.ts";
import { KanbanSyncAck, KanbanSyncOp, KanbanSyncSnapshot } from "../kanban/kanbanSync.ts";
import * as SuiteService from "./SuiteService.ts";

/** A call carries at most this much artifact text back, and the rest comes with the next one. */
const CHANGED_CONTENT_BUDGET = 1_000_000;

const MAX_WAIT_MS = 300_000;

const SUITE_ARTIFACT_NAME_REASON = `An artifact needs a name of 1-${SUITE_ARTIFACT_NAME_MAX_LENGTH} characters.`;
const SUITE_ARTIFACT_CONTENT_REASON = `An artifact can hold at most ${SUITE_ARTIFACT_CONTENT_MAX_LENGTH} characters.`;

/** Where a mirror member's Suite lives, and the peer link whose sync owns the copy. */
export interface SuiteMirrorHome {
  readonly homeEnvironmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly suiteTitle: string;
  readonly linkSessionId: string;
}

export const SuiteSyncArtifactRef = Schema.Struct({
  name: SuiteArtifactName,
  revision: Schema.Number,
});
export type SuiteSyncArtifactRef = typeof SuiteSyncArtifactRef.Type;

export const SuiteSyncContent = Schema.Struct({
  name: SuiteArtifactName,
  revision: Schema.Number,
  content: SuiteArtifactContent,
  updatedAt: Schema.String,
});
export type SuiteSyncContent = typeof SuiteSyncContent.Type;

/** What a local mirror owner tells the Suite's own environment about an artifact it changed. */
export const SuiteSyncAck = Schema.Struct({
  name: SuiteArtifactName,
  /** The home revision the change is stored at, or null when the artifact is deleted at home. */
  revision: Schema.NullOr(Schema.Number),
  /** The local change this applies, so it never clears a change made after the home side saw it. */
  localSeq: Schema.Number,
});
export type SuiteSyncAck = typeof SuiteSyncAck.Type;

export const SuiteSyncChanged = Schema.Struct({
  name: SuiteArtifactName,
  /** The home revision the local copy was based on, so the home side can refuse a conflict. */
  baseRevision: Schema.Number,
  content: Schema.String,
  deleted: Schema.Boolean,
  updatedByThreadId: Schema.NullOr(ThreadId),
  updatedAt: Schema.String,
  /** This local change's number here, echoed in the acknowledgement that applies it. */
  localSeq: Schema.Number,
});
export type SuiteSyncChanged = typeof SuiteSyncChanged.Type;

/** What a local mirror owner tells the Suite's own environment about a memory it changed. */
export const SuiteSyncMemoryAck = Schema.Struct({
  key: MaestroMemoryKey,
  /** This local change's number here, so an acknowledgement only clears the one it saw. */
  localSeq: Schema.Number,
  /**
   * Why the Suite's own environment refused the change for good; absent when it was stored. Only
   * sent to a build that answers with `memoryRefusals`, because an older one rejects the argument.
   */
  refused: Schema.optional(Schema.String),
});
export type SuiteSyncMemoryAck = typeof SuiteSyncMemoryAck.Type;

export const SuiteSyncMemoryChanged = Schema.Struct({
  key: MaestroMemoryKey,
  text: Schema.String,
  kind: MaestroMemoryKind,
  deleted: Schema.Boolean,
  updatedAt: Schema.String,
  updatedByThreadId: Schema.NullOr(ThreadId),
  localSeq: Schema.Number,
});
export type SuiteSyncMemoryChanged = typeof SuiteSyncMemoryChanged.Type;

/** The Suite wiki as this machine holds a copy of it, for its member threads' wiki tools. */
export const SuiteSyncWikiSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  compiledThrough: Schema.NullOr(Schema.String),
  pendingClaims: Schema.Number,
  openConflicts: Schema.Number,
  categories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  pages: Schema.Array(WikiPage),
  omittedPages: Schema.optional(Schema.Number),
});
export type SuiteSyncWikiSnapshot = typeof SuiteSyncWikiSnapshot.Type;

/** The one linked-callers-only call: what the Suite has, and what changed here since the last one. */
export const SuiteSyncInput = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  suiteId: SuiteId,
  suiteTitle: TrimmedNonEmptyString,
  threadIds: Schema.Array(ThreadId),
  artifacts: Schema.Array(SuiteSyncArtifactRef),
  contents: Schema.optional(Schema.Array(SuiteSyncContent)),
  acks: Schema.optional(Schema.Array(SuiteSyncAck)),
  /** The Suite's goal, so its member threads there can show it. Absent from older servers. */
  suiteGoal: Schema.optional(SuiteGoal),
  /** The Suite's memory, its stamp, and what the copy there changed. Absent from older servers. */
  memory: Schema.optional(
    Schema.Struct({
      stamp: Schema.String,
      entries: Schema.optional(Schema.Array(SuiteMemoryEntry)),
      acks: Schema.optional(Schema.Array(SuiteSyncMemoryAck)),
    }),
  ),
  /** The Suite's wiki and its stamp; a snapshot rides only when this copy's stamp differs. */
  wiki: Schema.optional(
    Schema.Struct({
      stamp: Schema.String,
      snapshot: Schema.optional(SuiteSyncWikiSnapshot),
    }),
  ),
  /** 0..300000: hold the call until something changes here, so its changes arrive in seconds. */
  waitMs: Schema.optional(Schema.Number),
  /** The Suite's Kanban revision; a snapshot rides when this copy's revision differs; acks answer outbox ops. Absent from older servers, and only sent to a machine that answered `kanbanRevision`. */
  kanban: Schema.optional(
    Schema.Struct({
      revision: Schema.Number,
      prefix: Schema.String,
      snapshot: Schema.optional(KanbanSyncSnapshot),
      acks: Schema.optional(Schema.Array(KanbanSyncAck)),
    }),
  ),
});
export type SuiteSyncInput = typeof SuiteSyncInput.Type;

export const SuiteSyncResult = Schema.Struct({
  /** Artifact names whose home revision is newer than the copy here, or that are missing here. */
  need: Schema.Array(Schema.String),
  changed: Schema.Array(SuiteSyncChanged),
  /** What the copy here holds, or null when the Suite's own environment never sent it. */
  memoryStamp: Schema.optional(Schema.NullOr(Schema.String)),
  memoryChanged: Schema.optional(Schema.Array(SuiteSyncMemoryChanged)),
  /** True from a build that understands a refused memory acknowledgement. */
  memoryRefusals: Schema.optional(Schema.Boolean),
  /** True from a build that reads and sends a memory entry's `origin`. */
  memoryOrigins: Schema.optional(Schema.Boolean),
  /** The wiki stamp this copy holds, or null when it holds no copy. Absent from older servers. */
  wikiStamp: Schema.optional(Schema.NullOr(Schema.String)),
  /** The Kanban revision this copy holds, or null when it holds none. Its presence says this build shares Kanban. Absent from older servers. */
  kanbanRevision: Schema.optional(Schema.NullOr(Schema.Number)),
  /** Queued Kanban writes of member threads here, oldest first. Only sent when the call carried `kanban`. */
  kanbanOps: Schema.optional(Schema.Array(KanbanSyncOp)),
  /** Member threads here that are settled; absent from older servers. */
  settledThreadIds: Schema.optional(Schema.Array(ThreadId)),
});
export type SuiteSyncResult = typeof SuiteSyncResult.Type;

/** The refusal a linked machine gives while it has no copy of the Suite's memory. */
export const MEMORY_NOT_SHARED =
  "This machine has no copy of the Suite's memory yet, so nothing was read or saved. The Suite's own machine sends it when it is connected and runs a KCode version that shares memory. Use the Suite's Artifacts meanwhile.";

export class SuiteMirrorStoreError extends Schema.TaggedError<SuiteMirrorStoreError>()(
  "SuiteMirrorStoreError",
  {
    operation: Schema.Literals([
      "list",
      "read",
      "write",
      "delete",
      "join",
      "sync",
      "membership",
      "memory",
      "kanban",
    ]),
    cause: Schema.Defect(),
  },
) {}

export interface SuiteMirrorShape {
  /** The Suite a local thread mirrors, for a member thread another environment launched here. */
  readonly suiteOfThread: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<SuiteMirrorHome>, SuiteMirrorStoreError>;
  /** Makes a local thread a member of a Suite that lives on another environment. */
  readonly join: (
    input: SuiteMirrorHome & { readonly threadId: ThreadId },
  ) => Effect.Effect<void, SuiteMirrorStoreError>;
  readonly list: (
    home: SuiteMirrorHome,
  ) => Effect.Effect<ReadonlyArray<SuiteArtifactSummary>, SuiteMirrorStoreError>;
  readonly read: (input: {
    readonly home: SuiteMirrorHome;
    readonly name: string;
  }) => Effect.Effect<SuiteArtifact, SuiteService.SuiteInputError | SuiteMirrorStoreError>;
  readonly write: (input: {
    readonly home: SuiteMirrorHome;
    readonly name: string;
    readonly content: string;
    readonly expectedRevision?: number;
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    SuiteArtifactSummary,
    SuiteService.SuiteInputError | SuiteService.SuiteArtifactConflictError | SuiteMirrorStoreError
  >;
  readonly delete: (input: {
    readonly home: SuiteMirrorHome;
    readonly name: string;
  }) => Effect.Effect<{ readonly removed: boolean }, SuiteMirrorStoreError>;
  readonly readMemories: (input: {
    readonly home: SuiteMirrorHome;
    readonly query?: string;
  }) => Effect.Effect<
    {
      readonly suite: { readonly title: string; readonly goal: string };
      readonly entries: ReadonlyArray<SuiteMemoryEntry>;
    },
    SuiteService.SuiteInputError | SuiteMirrorStoreError
  >;
  readonly writeMemory: (input: {
    readonly home: SuiteMirrorHome;
    readonly key: string;
    readonly text: string;
    readonly kind?: MaestroMemoryKind;
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    { readonly entry: SuiteMemoryEntry; readonly total: number; readonly proposalFor?: string },
    SuiteService.SuiteInputError | SuiteMirrorStoreError
  >;
  readonly forgetMemory: (input: {
    readonly home: SuiteMirrorHome;
    readonly key: string;
    /** The member thread that asked, so the Suite's own machine judges the delete by its author. */
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    { readonly removed: boolean; readonly total: number },
    SuiteService.SuiteInputError | SuiteMirrorStoreError
  >;
  /** The wiki copy the Suite's own environment sent here, held only in memory. */
  readonly readWiki: (home: SuiteMirrorHome) => Effect.Effect<Option.Option<AgentWikiSnapshot>>;
  /**
   * Applies the home side's call, and holds it until its members here change something. Only the
   * rows the calling link owns are read and written, so a link cannot name another one's copy.
   */
  readonly sync: (
    input: SuiteSyncInput,
    linkSessionId: string,
  ) => Effect.Effect<SuiteSyncResult, SuiteMirrorStoreError>;
  readonly kanban: KanbanMirror.KanbanMirrorShape;
}

export class SuiteMirror extends Context.Service<SuiteMirror, SuiteMirrorShape>()(
  "kcode/suite/SuiteMirror",
) {}

interface MirrorThreadRow {
  readonly threadId: string;
  readonly homeEnvironmentId: string;
  readonly suiteId: string;
  readonly suiteTitle: string;
  readonly linkSessionId: string;
}

interface MirrorArtifactRow {
  readonly name: string;
  readonly content: string;
  readonly revision: number;
  readonly localSeq: number;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
  readonly dirty: number;
  readonly deleted: number;
}

interface MirrorSuiteRow {
  readonly goal: string;
  readonly memoryStamp: string | null;
}

interface MirrorMemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
  readonly localSeq: number;
  readonly dirty: number;
  readonly deleted: number;
}

interface CountRow {
  readonly count: number;
}

interface CollectedMemory {
  readonly memoryStamp: string | null;
  readonly memoryChanged?: ReadonlyArray<SuiteSyncMemoryChanged>;
}

const decodeArtifactName = Schema.decodeUnknownEffect(SuiteArtifactName);
const decodeArtifactContent = Schema.decodeUnknownEffect(SuiteArtifactContent);

const toHome = (row: MirrorThreadRow): SuiteMirrorHome => ({
  homeEnvironmentId: row.homeEnvironmentId as EnvironmentId,
  suiteId: row.suiteId as SuiteId,
  suiteTitle: row.suiteTitle,
  linkSessionId: row.linkSessionId,
});

const wikiKeyOf = (home: SuiteMirrorHome): string =>
  `${home.homeEnvironmentId}:${home.suiteId}:${home.linkSessionId}`;

const summaryOf = (row: MirrorArtifactRow): SuiteArtifactSummary => ({
  name: row.name,
  revision: row.revision,
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  size: row.content.length,
});

const toArtifact = (row: MirrorArtifactRow): SuiteArtifact => ({
  ...summaryOf(row),
  content: row.content,
});

const toMemoryEntry = (row: MirrorMemoryRow): SuiteMemoryEntry => ({
  key: row.key,
  text: row.text,
  kind: SuiteService.toMemoryKind(row.kind),
  origin: SuiteService.toMemoryOrigin(row.origin),
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
});

const toMemoryChanged = (row: MirrorMemoryRow): SuiteSyncMemoryChanged => ({
  key: row.key,
  text: row.text,
  kind: SuiteService.toMemoryKind(row.kind),
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  deleted: row.deleted === 1,
  localSeq: row.localSeq,
});

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const dirtySignal = yield* PubSub.unbounded<void>();
  // Memory has its own signal, so a hold started by an older home is never woken by a memory change.
  const memorySignal = yield* PubSub.unbounded<void>();
  // Bumped by every local change, so a hold that began before one returns instead of sleeping on.
  const writes = yield* Ref.make(0);
  // Each member's settled state as last seen, so only a real change ends a hold.
  const settledMembers = yield* Ref.make(new Map<string, boolean>());
  // The wiki copy is read-only here and refilled by the next sync, so it needs no table.
  const wikiCopies = yield* Ref.make(
    new Map<string, { readonly stamp: string; readonly snapshot: SuiteSyncWikiSnapshot }>(),
  );
  const kanban = yield* KanbanMirror.make(sql);

  const storeError = (operation: SuiteMirrorStoreError["operation"]) => (cause: unknown) =>
    new SuiteMirrorStoreError({ operation, cause });

  const loadRows = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    return yield* sql<MirrorArtifactRow>`
      SELECT name, content, revision, local_seq AS "localSeq", updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", dirty, deleted
      FROM suite_mirror_artifacts
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
      ORDER BY name
    `;
  });

  const readRow = Effect.fnUntraced(function* (home: SuiteMirrorHome, name: string) {
    const rows = yield* sql<MirrorArtifactRow>`
      SELECT name, content, revision, local_seq AS "localSeq", updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", dirty, deleted
      FROM suite_mirror_artifacts
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
        AND name = ${name}
    `;
    return Option.fromUndefinedOr(rows[0]);
  });

  const markChanged = Effect.gen(function* () {
    yield* Ref.update(writes, (count) => count + 1);
    yield* PubSub.publish(dirtySignal, undefined);
  });

  yield* threads.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "thread.settled" ||
        event.type === "thread.unsettled" ||
        event.type === "thread.pinned" ||
        event.type === "thread.guest-share-updated",
    ),
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        const seen = (yield* Ref.get(settledMembers)).get(String(event.threadId));
        if (seen === undefined) return;
        // Events publish only after their transaction commits, so the shell already shows the change.
        const shellExit = yield* Effect.exit(threads.getThreadShell(event.threadId));
        if (Exit.isFailure(shellExit) || shellExit.value === null) return;
        const settled = shellExit.value.settledOverride === "settled";
        if (seen === settled) return;
        yield* Ref.update(settledMembers, (members) =>
          new Map(members).set(String(event.threadId), settled),
        );
        yield* markChanged;
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("watching settled Suite members failed", { cause }),
    ),
    Effect.forkScoped,
  );

  const markMemoryChanged = Effect.gen(function* () {
    yield* Ref.update(writes, (count) => count + 1);
    yield* PubSub.publish(memorySignal, undefined);
  });

  const loadSuiteRow = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    const rows = yield* sql<MirrorSuiteRow>`
      SELECT goal, memory_stamp AS "memoryStamp"
      FROM suite_mirror_suites
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
    `;
    return Option.fromUndefinedOr(rows[0]);
  });

  const loadMemoryRows = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    return yield* sql<MirrorMemoryRow>`
      SELECT key, text, kind, origin, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", local_seq AS "localSeq", dirty, deleted
      FROM suite_mirror_memories
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
      ORDER BY updated_at DESC, rowid DESC
    `;
  });

  const readMemoryRow = Effect.fnUntraced(function* (home: SuiteMirrorHome, key: string) {
    const rows = yield* sql<MirrorMemoryRow>`
      SELECT key, text, kind, origin, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", local_seq AS "localSeq", dirty, deleted
      FROM suite_mirror_memories
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
        AND key = ${key}
    `;
    return Option.fromUndefinedOr(rows[0]);
  });

  const countMemories = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    const rows = yield* sql<CountRow>`
      SELECT COUNT(*) AS "count"
      FROM suite_mirror_memories
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
        AND deleted = 0
    `;
    return rows[0]?.count ?? 0;
  });

  /** The copy refuses the memory tools until the Suite's own environment sends its memory once. */
  const requireSharedMemory = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    const row = yield* loadSuiteRow(home).pipe(Effect.mapError(storeError("memory")));
    if (Option.isNone(row) || row.value.memoryStamp === null) {
      return yield* new SuiteService.SuiteInputError({ reason: MEMORY_NOT_SHARED });
    }
    return row.value;
  });

  const suiteOfThread: SuiteMirrorShape["suiteOfThread"] = Effect.fn("SuiteMirror.suiteOfThread")(
    function* (threadId) {
      const rows = yield* sql<MirrorThreadRow>`
        SELECT thread_id AS "threadId", home_environment_id AS "homeEnvironmentId",
               suite_id AS "suiteId", suite_title AS "suiteTitle",
               link_session_id AS "linkSessionId"
        FROM suite_mirror_threads
        WHERE thread_id = ${threadId}
      `;
      return Option.map(Option.fromUndefinedOr(rows[0]), toHome);
    },
    Effect.mapError(storeError("membership")),
  );

  const join: SuiteMirrorShape["join"] = Effect.fn("SuiteMirror.join")(
    function* (input) {
      yield* sql`
        INSERT INTO suite_mirror_threads
          (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at)
        VALUES (
          ${input.threadId}, ${input.homeEnvironmentId}, ${input.suiteId}, ${input.suiteTitle},
          ${input.linkSessionId}, ${yield* nowIso}
        )
        ON CONFLICT (thread_id) DO UPDATE SET
          home_environment_id = excluded.home_environment_id,
          suite_id = excluded.suite_id,
          suite_title = excluded.suite_title
        WHERE suite_mirror_threads.link_session_id = excluded.link_session_id
      `;
    },
    Effect.mapError(storeError("join")),
  );

  const list: SuiteMirrorShape["list"] = Effect.fn("SuiteMirror.list")(
    function* (home) {
      const rows = yield* loadRows(home);
      return rows.filter((row) => row.deleted === 0).map(summaryOf);
    },
    Effect.mapError(storeError("list")),
  );

  const read: SuiteMirrorShape["read"] = Effect.fn("SuiteMirror.read")(function* (input) {
    const name = input.name.trim();
    const row = yield* readRow(input.home, name).pipe(Effect.mapError(storeError("read")));
    if (Option.isNone(row) || row.value.deleted === 1) {
      return yield* new SuiteService.SuiteInputError({ reason: `No artifact named '${name}'.` });
    }
    return toArtifact(row.value);
  });

  const write: SuiteMirrorShape["write"] = Effect.fn("SuiteMirror.write")(function* (input) {
    const name = yield* decodeArtifactName(input.name.trim()).pipe(
      Effect.mapError(
        () => new SuiteService.SuiteInputError({ reason: SUITE_ARTIFACT_NAME_REASON }),
      ),
    );
    const content = yield* decodeArtifactContent(input.content).pipe(
      Effect.mapError(
        () => new SuiteService.SuiteInputError({ reason: SUITE_ARTIFACT_CONTENT_REASON }),
      ),
    );
    const existing = yield* readRow(input.home, name).pipe(Effect.mapError(storeError("write")));
    const current = Option.filter(existing, (row) => row.deleted === 0);
    const currentRevision = Option.match(current, {
      onNone: () => 0,
      onSome: (row) => row.revision,
    });
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      return yield* new SuiteService.SuiteArtifactConflictError({
        artifactName: name,
        currentRevision,
      });
    }

    const updatedAt = yield* nowIso;
    const threadId = input.threadId ?? null;
    if (Option.isNone(current)) {
      const rows = yield* sql<CountRow>`
        SELECT COUNT(*) AS "count"
        FROM suite_mirror_artifacts
        WHERE home_environment_id = ${input.home.homeEnvironmentId}
          AND suite_id = ${input.home.suiteId}
          AND link_session_id = ${input.home.linkSessionId}
          AND deleted = 0
      `.pipe(Effect.mapError(storeError("write")));
      if ((rows[0]?.count ?? 0) >= SUITE_ARTIFACT_MAX_COUNT) {
        return yield* new SuiteService.SuiteInputError({
          reason: `This Suite already has ${SUITE_ARTIFACT_MAX_COUNT} artifacts, so '${name}' was not added. Delete one first.`,
        });
      }
    }

    // The revision stays where the home copy was: a local change is the home's to bump on the next sync.
    yield* sql`
      INSERT INTO suite_mirror_artifacts
        (home_environment_id, suite_id, name, link_session_id, content, revision, local_seq,
         updated_at, updated_by_thread_id, dirty, deleted)
      VALUES (
        ${input.home.homeEnvironmentId}, ${input.home.suiteId}, ${name},
        ${input.home.linkSessionId}, ${content}, ${currentRevision}, 1, ${updatedAt}, ${threadId},
        1, 0
      )
      ON CONFLICT (home_environment_id, suite_id, name, link_session_id) DO UPDATE SET
        content = excluded.content,
        updated_at = excluded.updated_at,
        updated_by_thread_id = excluded.updated_by_thread_id,
        local_seq = suite_mirror_artifacts.local_seq + 1,
        dirty = 1,
        deleted = 0
    `.pipe(Effect.mapError(storeError("write")));
    yield* markChanged;

    const written = yield* readRow(input.home, name).pipe(Effect.mapError(storeError("write")));
    return summaryOf(Option.getOrThrow(written));
  });

  const remove: SuiteMirrorShape["delete"] = Effect.fn("SuiteMirror.delete")(function* (input) {
    const name = input.name.trim();
    const existing = yield* readRow(input.home, name).pipe(Effect.mapError(storeError("delete")));
    if (Option.isNone(existing) || existing.value.deleted === 1) return { removed: false };
    // A tombstone stays until the home environment acknowledges the delete.
    yield* sql`
      UPDATE suite_mirror_artifacts
      SET deleted = 1, dirty = 1, local_seq = local_seq + 1
      WHERE home_environment_id = ${input.home.homeEnvironmentId}
        AND suite_id = ${input.home.suiteId}
        AND link_session_id = ${input.home.linkSessionId}
        AND name = ${name}
    `.pipe(Effect.mapError(storeError("delete")));
    yield* markChanged;
    return { removed: true };
  });

  const readMemories: SuiteMirrorShape["readMemories"] = Effect.fn("SuiteMirror.readMemories")(
    function* (input) {
      const suite = yield* requireSharedMemory(input.home);
      const rows = yield* loadMemoryRows(input.home).pipe(Effect.mapError(storeError("memory")));
      const entries = rows.filter((row) => row.deleted === 0).map(toMemoryEntry);
      const query = input.query?.trim().toLowerCase();
      return {
        suite: { title: input.home.suiteTitle, goal: suite.goal },
        entries:
          query === undefined || query.length === 0
            ? entries
            : entries.filter(
                (entry) =>
                  entry.key.toLowerCase().includes(query) ||
                  entry.text.toLowerCase().includes(query),
              ),
      };
    },
  );

  const writeMemory: SuiteMirrorShape["writeMemory"] = Effect.fn("SuiteMirror.writeMemory")(
    function* (input) {
      const decoded = yield* SuiteService.decodeMemoryWrite({
        key: input.key.trim().toLowerCase(),
        text: input.text.trim(),
        kind: input.kind ?? "fact",
      }).pipe(
        Effect.mapError(
          () =>
            new SuiteService.SuiteInputError({ reason: SuiteService.SUITE_MEMORY_INPUT_REASON }),
        ),
      );
      yield* requireSharedMemory(input.home);

      const live = (yield* loadMemoryRows(input.home).pipe(
        Effect.mapError(storeError("memory")),
      )).filter((row) => row.deleted === 0);
      const existing = live.find((row) => row.key === decoded.key);
      // Every thread on a linked machine is a member, so it never replaces the user's own entry: its
      // change waits under the proposal key for the user or the Suite agent at home.
      const proposal =
        existing !== undefined && SuiteService.toMemoryOrigin(existing.origin) === "owner";
      const key = proposal ? SuiteService.proposalKeyOf(decoded.key) : decoded.key;
      const kind = proposal ? "fact" : decoded.kind;
      const origin = "member" as const;
      // The same limit as the Suite's own machine, so a new key is refused here, not lost there.
      if (!live.some((row) => row.key === key) && live.length >= SUITE_MEMORY_MAX_ENTRIES) {
        return yield* new SuiteService.SuiteInputError({
          reason: memoryFullReason("Suite", SUITE_MEMORY_MAX_ENTRIES, live),
        });
      }

      const updatedAt = yield* nowIso;
      yield* sql`
        INSERT INTO suite_mirror_memories
          (home_environment_id, suite_id, key, link_session_id, text, kind, origin, updated_at,
           updated_by_thread_id, local_seq, dirty, deleted)
        VALUES (
          ${input.home.homeEnvironmentId}, ${input.home.suiteId}, ${key},
          ${input.home.linkSessionId}, ${decoded.text}, ${kind}, ${origin},
          ${updatedAt}, ${input.threadId ?? null}, 1, 1, 0
        )
        ON CONFLICT (home_environment_id, suite_id, key, link_session_id) DO UPDATE SET
          text = excluded.text,
          kind = excluded.kind,
          origin = excluded.origin,
          updated_at = excluded.updated_at,
          updated_by_thread_id = excluded.updated_by_thread_id,
          local_seq = suite_mirror_memories.local_seq + 1,
          dirty = 1,
          deleted = 0
      `.pipe(Effect.mapError(storeError("memory")));
      yield* markMemoryChanged;

      const written = yield* readMemoryRow(input.home, key).pipe(
        Effect.mapError(storeError("memory")),
      );
      const total = yield* countMemories(input.home).pipe(Effect.mapError(storeError("memory")));
      const entry = toMemoryEntry(Option.getOrThrow(written));
      return proposal ? { entry, total, proposalFor: decoded.key } : { entry, total };
    },
  );

  const forgetMemory: SuiteMirrorShape["forgetMemory"] = Effect.fn("SuiteMirror.forgetMemory")(
    function* (input) {
      yield* requireSharedMemory(input.home);
      const key = input.key.trim().toLowerCase();
      const existing = yield* readMemoryRow(input.home, key).pipe(
        Effect.mapError(storeError("memory")),
      );
      if (Option.isNone(existing) || existing.value.deleted === 1) {
        const total = yield* countMemories(input.home).pipe(Effect.mapError(storeError("memory")));
        return { removed: false, total };
      }
      if (SuiteService.toMemoryOrigin(existing.value.origin) === "owner") {
        return yield* new SuiteService.SuiteInputError({
          reason: SuiteService.ownerForgetRefusal(key),
        });
      }
      // A tombstone stays until the Suite's own environment acknowledges the delete.
      yield* sql`
        UPDATE suite_mirror_memories
        SET deleted = 1, dirty = 1, local_seq = local_seq + 1, updated_at = ${yield* nowIso},
            updated_by_thread_id = ${input.threadId ?? null}
        WHERE home_environment_id = ${input.home.homeEnvironmentId}
          AND suite_id = ${input.home.suiteId}
          AND link_session_id = ${input.home.linkSessionId}
          AND key = ${key}
      `.pipe(Effect.mapError(storeError("memory")));
      yield* markMemoryChanged;
      const total = yield* countMemories(input.home).pipe(Effect.mapError(storeError("memory")));
      return { removed: true, total };
    },
  );

  /** What the home environment needs and what changed here, from the calling link's copy. */
  const collect = Effect.fnUntraced(function* (
    home: SuiteMirrorHome,
    input: SuiteSyncInput,
  ): Effect.fn.Return<SuiteSyncResult, SuiteMirrorStoreError> {
    const rows = yield* loadRows(home).pipe(Effect.mapError(storeError("sync")));
    const live = new Map(rows.filter((row) => row.deleted === 0).map((row) => [row.name, row]));
    const need: string[] = [];
    for (const artifact of input.artifacts) {
      const row = live.get(artifact.name);
      if (row === undefined || (row.dirty === 0 && row.revision < artifact.revision)) {
        need.push(artifact.name);
      }
    }

    const changed: Array<SuiteSyncChanged> = [];
    let budget = CHANGED_CONTENT_BUDGET;
    for (const row of rows.filter((candidate) => candidate.dirty === 1)) {
      const cost = row.deleted === 1 ? 0 : row.content.length;
      if (changed.length > 0 && cost > budget) break;
      budget -= cost;
      changed.push({
        name: row.name,
        baseRevision: row.revision,
        content: row.content,
        deleted: row.deleted === 1,
        updatedByThreadId:
          row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
        updatedAt: row.updatedAt,
        localSeq: row.localSeq,
      });
    }
    return { need, changed };
  });

  /** What this copy holds of the Suite's goal-shared memory, and the local changes to hand over. */
  const collectMemory = Effect.fnUntraced(
    function* (home: SuiteMirrorHome, includeChanged: boolean) {
      const suiteRow = yield* loadSuiteRow(home);
      const memoryStamp = Option.match(suiteRow, {
        onNone: () => null,
        onSome: (row) => row.memoryStamp,
      });
      if (!includeChanged) return { memoryStamp };
      const rows = yield* loadMemoryRows(home);
      return {
        memoryStamp,
        memoryChanged: rows.filter((row) => row.dirty === 1).map(toMemoryChanged),
      };
    },
    Effect.mapError(storeError("sync")),
  );

  const holdForLocalChange = Effect.fnUntraced(function* (
    waitMs: number,
    seen: number,
    includeMemory: boolean,
    includeKanban: boolean,
    seenKanban: number,
  ) {
    if ((yield* Ref.get(writes)) !== seen) return;
    if (includeKanban && (yield* kanban.enqueueCount) !== seenKanban) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const signals = [
          dirtySignal,
          ...(includeMemory ? [memorySignal] : []),
          ...(includeKanban ? [kanban.enqueued] : []),
        ];
        const subscriptions = yield* Effect.forEach(signals, (signal) => PubSub.subscribe(signal));
        if ((yield* Ref.get(writes)) !== seen) return;
        if (includeKanban && (yield* kanban.enqueueCount) !== seenKanban) return;
        yield* Effect.raceAll(
          subscriptions.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(Stream.runHead),
          ),
        ).pipe(Effect.raceFirst(Effect.sleep(Duration.millis(waitMs))));
      }),
    );
  });

  const sync: SuiteMirrorShape["sync"] = Effect.fn("SuiteMirror.sync")(
    function* (input, linkSessionId) {
      const home: SuiteMirrorHome = {
        homeEnvironmentId: input.homeEnvironmentId,
        suiteId: input.suiteId,
        suiteTitle: input.suiteTitle,
        linkSessionId,
      };
      // Captured before the member shells are read, so a settle landing meanwhile ends the hold.
      const seen = yield* Ref.get(writes);
      // A thread deleted here drops out of the Suite's set until its environment sends it again, and
      // a coordinator chat is never a member, the same refusal `SuiteService.addThread` makes.
      const members: Array<ThreadId> = [];
      let anyLookupFailed = false;
      const settledBefore = yield* Ref.get(settledMembers);
      const settledNow = new Map<string, boolean>();
      const settledPrune = new Set<string>();
      let settledChanged = false;
      for (const threadId of input.threadIds) {
        const shellExit = yield* Effect.exit(threads.getThreadShell(threadId));
        if (Exit.isFailure(shellExit)) {
          // A failed lookup is not an answer: the thread may still be a member here, so this call
          // must not clear the Kanban copy or outbox the way a confirmed empty set does.
          anyLookupFailed = true;
          continue;
        }
        const shell = shellExit.value;
        if (
          shell !== null &&
          shell.deletedAt === null &&
          !isCoordinatorProjectId(shell.projectId)
        ) {
          members.push(threadId);
          const settled = shell.settledOverride === "settled";
          settledNow.set(String(threadId), settled);
          if ((settledBefore.get(String(threadId)) ?? false) !== settled) settledChanged = true;
        } else {
          settledPrune.add(String(threadId));
        }
      }
      if (settledNow.size > 0 || settledPrune.size > 0) {
        yield* Ref.update(settledMembers, (current) => {
          const next = new Map(current);
          for (const [threadKey, settled] of settledNow) next.set(threadKey, settled);
          for (const threadKey of settledPrune) next.delete(threadKey);
          return next;
        });
      }
      // A settled change this read just saw has not been told to the home machine yet, so the
      // hold must end at once: the bump makes `writes !== seen` for the check below.
      if (settledChanged) yield* Ref.update(writes, (count) => count + 1);
      const hasMembersForKanban = members.length > 0 || anyLookupFailed;
      const existing = yield* sql<MirrorThreadRow>`
        SELECT thread_id AS "threadId", home_environment_id AS "homeEnvironmentId",
               suite_id AS "suiteId", suite_title AS "suiteTitle",
               link_session_id AS "linkSessionId"
        FROM suite_mirror_threads
        WHERE home_environment_id = ${home.homeEnvironmentId}
          AND suite_id = ${home.suiteId}
          AND link_session_id = ${home.linkSessionId}
      `.pipe(Effect.mapError(storeError("sync")));
      const keep = new Set<string>(members);
      for (const row of existing) {
        if (keep.has(row.threadId)) continue;
        yield* sql`
          DELETE FROM suite_mirror_threads
          WHERE thread_id = ${row.threadId} AND link_session_id = ${home.linkSessionId}
        `.pipe(Effect.mapError(storeError("sync")));
      }
      const joinedAt = yield* nowIso;
      for (const threadId of members) {
        yield* sql`
          INSERT INTO suite_mirror_threads
            (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at)
          VALUES (
            ${threadId}, ${home.homeEnvironmentId}, ${home.suiteId}, ${home.suiteTitle},
            ${home.linkSessionId}, ${joinedAt}
          )
          ON CONFLICT (thread_id) DO UPDATE SET
            home_environment_id = excluded.home_environment_id,
            suite_id = excluded.suite_id,
            suite_title = excluded.suite_title
          WHERE suite_mirror_threads.link_session_id = excluded.link_session_id
        `.pipe(Effect.mapError(storeError("sync")));
      }

      for (const ack of input.acks ?? []) {
        // Only the change the home side saw goes: a local change made after it stays dirty, with
        // the home revision it was applied at, and the next call hands it over again.
        if (ack.revision === null) {
          yield* sql`
            DELETE FROM suite_mirror_artifacts
            WHERE home_environment_id = ${home.homeEnvironmentId}
              AND suite_id = ${home.suiteId}
              AND link_session_id = ${home.linkSessionId}
              AND name = ${ack.name}
              AND local_seq = ${ack.localSeq}
          `.pipe(Effect.mapError(storeError("sync")));
          continue;
        }
        yield* sql`
          UPDATE suite_mirror_artifacts
          SET revision = ${ack.revision},
              dirty = CASE WHEN local_seq = ${ack.localSeq} THEN 0 ELSE dirty END,
              deleted = CASE WHEN local_seq = ${ack.localSeq} THEN 0 ELSE deleted END
          WHERE home_environment_id = ${home.homeEnvironmentId}
            AND suite_id = ${home.suiteId}
            AND link_session_id = ${home.linkSessionId}
            AND name = ${ack.name}
        `.pipe(Effect.mapError(storeError("sync")));
      }

      for (const content of input.contents ?? []) {
        // A local change is newer than what the home side pushed, so it stays until the home applies it.
        yield* sql`
          INSERT INTO suite_mirror_artifacts
            (home_environment_id, suite_id, name, link_session_id, content, revision, local_seq,
             updated_at, updated_by_thread_id, dirty, deleted)
          VALUES (
            ${home.homeEnvironmentId}, ${home.suiteId}, ${content.name}, ${home.linkSessionId},
            ${content.content}, ${content.revision}, 0, ${content.updatedAt}, NULL, 0, 0
          )
          ON CONFLICT (home_environment_id, suite_id, name, link_session_id) DO UPDATE SET
            content = excluded.content,
            revision = excluded.revision,
            updated_at = excluded.updated_at,
            deleted = 0
          WHERE suite_mirror_artifacts.dirty = 0
        `.pipe(Effect.mapError(storeError("sync")));
      }

      const homeNames = new Set<string>(input.artifacts.map((artifact) => artifact.name));
      const rows = yield* loadRows(home).pipe(Effect.mapError(storeError("sync")));
      for (const row of rows) {
        if (row.dirty === 1 || homeNames.has(row.name)) continue;
        yield* sql`
          DELETE FROM suite_mirror_artifacts
          WHERE home_environment_id = ${home.homeEnvironmentId}
            AND suite_id = ${home.suiteId}
            AND link_session_id = ${home.linkSessionId}
            AND name = ${row.name}
        `.pipe(Effect.mapError(storeError("sync")));
      }

      // The stamp this copy held before this call, so a home that sends a new one is answered at once.
      const storedStamp = Option.match(
        yield* loadSuiteRow(home).pipe(Effect.mapError(storeError("sync"))),
        { onNone: () => null, onSome: (row) => row.memoryStamp },
      );

      // The Suite row carries the goal and the stamp of the memory this copy holds. A home that sends
      // neither never touches it, so an older home cannot clear a stamp a newer one set.
      if (input.suiteGoal !== undefined) {
        yield* sql`
          INSERT INTO suite_mirror_suites
            (home_environment_id, suite_id, link_session_id, goal)
          VALUES (
            ${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId}, ${input.suiteGoal}
          )
          ON CONFLICT (home_environment_id, suite_id, link_session_id) DO UPDATE SET
            goal = excluded.goal
        `.pipe(Effect.mapError(storeError("sync")));
      } else if (input.memory !== undefined) {
        yield* sql`
          INSERT INTO suite_mirror_suites (home_environment_id, suite_id, link_session_id)
          VALUES (${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId})
          ON CONFLICT (home_environment_id, suite_id, link_session_id) DO NOTHING
        `.pipe(Effect.mapError(storeError("sync")));
      }

      for (const ack of input.memory?.acks ?? []) {
        if (ack.refused !== undefined) {
          // The home's snapshot in this same call puts back what it holds for this key.
          yield* Effect.logWarning("the Suite's own environment refused a memory change", {
            suiteId: home.suiteId,
            key: ack.key,
            reason: ack.refused,
          });
        }
        // Only the change the home side saw goes: a local change made after it keeps its dirty flag.
        yield* sql`
          DELETE FROM suite_mirror_memories
          WHERE home_environment_id = ${home.homeEnvironmentId}
            AND suite_id = ${home.suiteId}
            AND link_session_id = ${home.linkSessionId}
            AND key = ${ack.key}
            AND local_seq = ${ack.localSeq}
            AND deleted = 1
        `.pipe(Effect.mapError(storeError("sync")));
        yield* sql`
          UPDATE suite_mirror_memories
          SET dirty = 0
          WHERE home_environment_id = ${home.homeEnvironmentId}
            AND suite_id = ${home.suiteId}
            AND link_session_id = ${home.linkSessionId}
            AND key = ${ack.key}
            AND local_seq = ${ack.localSeq}
        `.pipe(Effect.mapError(storeError("sync")));
      }

      if (input.memory?.entries !== undefined) {
        const entries = input.memory.entries;
        const keys = new Set<string>(entries.map((entry) => entry.key));
        const current = yield* loadMemoryRows(home).pipe(Effect.mapError(storeError("sync")));
        for (const row of current) {
          if (row.dirty === 1 || keys.has(row.key)) continue;
          yield* sql`
            DELETE FROM suite_mirror_memories
            WHERE home_environment_id = ${home.homeEnvironmentId}
              AND suite_id = ${home.suiteId}
              AND link_session_id = ${home.linkSessionId}
              AND key = ${row.key}
          `.pipe(Effect.mapError(storeError("sync")));
        }
        for (const entry of entries) {
          // A local change is newer than what the home side pushed, so it stays until the home applies it.
          yield* sql`
            INSERT INTO suite_mirror_memories
              (home_environment_id, suite_id, key, link_session_id, text, kind, origin, updated_at,
               updated_by_thread_id, local_seq, dirty, deleted)
            VALUES (
              ${home.homeEnvironmentId}, ${home.suiteId}, ${entry.key}, ${home.linkSessionId},
              ${entry.text}, ${entry.kind}, ${entry.origin ?? "coordinator"}, ${entry.updatedAt},
              ${entry.updatedByThreadId ?? null}, 0, 0, 0
            )
            ON CONFLICT (home_environment_id, suite_id, key, link_session_id) DO UPDATE SET
              text = excluded.text,
              kind = excluded.kind,
              origin = excluded.origin,
              updated_at = excluded.updated_at,
              updated_by_thread_id = excluded.updated_by_thread_id,
              local_seq = 0,
              dirty = 0,
              deleted = 0
            WHERE suite_mirror_memories.dirty = 0
          `.pipe(Effect.mapError(storeError("sync")));
        }
        yield* sql`
          UPDATE suite_mirror_suites
          SET memory_stamp = ${input.memory.stamp}
          WHERE home_environment_id = ${home.homeEnvironmentId}
            AND suite_id = ${home.suiteId}
            AND link_session_id = ${home.linkSessionId}
        `.pipe(Effect.mapError(storeError("sync")));
      }

      // A Kanban failure never fails this call: artifacts, memory and wiki still sync, and the
      // result omits the Kanban fields so home treats this call as "no Kanban".
      const kanbanApplied = yield* kanban
        .applySync({
          home,
          kanban: input.kanban,
          holding: (input.waitMs ?? 0) > 0,
          hasMembers: hasMembersForKanban,
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("applying a Kanban sync from the Suite's own machine failed", {
              suiteId: home.suiteId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );

      // The wiki stamp held before this call, and the copy this call may carry. A Suite with no
      // members left here keeps neither: its threads have left, so the copy goes with them. It
      // answers the stamp it was sent instead, so the home side does not resend a snapshot.
      const storedWikiStamp = (yield* Ref.get(wikiCopies)).get(wikiKeyOf(home))?.stamp ?? null;
      if (input.wiki?.snapshot !== undefined) {
        const { stamp, snapshot } = input.wiki;
        yield* Ref.update(wikiCopies, (copies) =>
          new Map(copies).set(wikiKeyOf(home), { stamp, snapshot }),
        );
      }
      if (members.length === 0) {
        yield* Ref.update(wikiCopies, (copies) => {
          const next = new Map(copies);
          next.delete(wikiKeyOf(home));
          return next;
        });
      }

      const seenKanban = yield* kanban.enqueueCount;
      const first = yield* collect(home, input);
      const firstMemory = yield* collectMemory(home, input.memory !== undefined);
      const collectKanban = () =>
        kanban
          .collect({
            home,
            offered: input.kanban !== undefined,
            sentRevision: input.kanban?.revision,
            hasMembers: hasMembersForKanban,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("collecting queued Kanban changes failed", {
                suiteId: home.suiteId,
                cause,
              }).pipe(Effect.as(undefined)),
            ),
          );
      const firstKanban = yield* collectKanban();
      const wikiStampNow = (): Effect.Effect<string | null> =>
        Ref.get(wikiCopies).pipe(
          Effect.map((copies) =>
            members.length === 0 && input.wiki !== undefined
              ? input.wiki.stamp
              : (copies.get(wikiKeyOf(home))?.stamp ?? null),
          ),
        );
      const result = Effect.fnUntraced(function* (
        collected: {
          readonly need: ReadonlyArray<string>;
          readonly changed: ReadonlyArray<SuiteSyncChanged>;
        },
        memory: CollectedMemory,
        wikiStamp: string | null,
        collectedKanban:
          | {
              readonly kanbanRevision: number | null;
              readonly kanbanOps?: ReadonlyArray<KanbanSyncOp>;
            }
          | undefined,
      ): Effect.fn.Return<SuiteSyncResult> {
        const settled = yield* Ref.get(settledMembers);
        return {
          need: collected.need,
          changed: collected.changed,
          memoryStamp: memory.memoryStamp,
          ...(memory.memoryChanged === undefined ? {} : { memoryChanged: memory.memoryChanged }),
          memoryRefusals: true,
          memoryOrigins: true,
          wikiStamp,
          ...(kanbanApplied && collectedKanban !== undefined
            ? {
                kanbanRevision: collectedKanban.kanbanRevision,
                ...(collectedKanban.kanbanOps === undefined
                  ? {}
                  : { kanbanOps: collectedKanban.kanbanOps }),
              }
            : {}),
          settledThreadIds: members.filter((threadId) => settled.get(String(threadId)) === true),
        } satisfies SuiteSyncResult;
      });
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, input.waitMs ?? 0));
      // Nothing to hold for while the home side still has artifacts to push: it answers in one call.
      if (first.changed.length > 0 || first.need.length > 0 || waitMs === 0) {
        return yield* result(first, firstMemory, yield* wikiStampNow(), firstKanban);
      }
      // An older home sends no memory, so a dirty memory row must never end its hold early.
      if (
        input.memory !== undefined &&
        ((firstMemory.memoryChanged?.length ?? 0) > 0 || input.memory.stamp !== storedStamp)
      ) {
        return yield* result(first, firstMemory, yield* wikiStampNow(), firstKanban);
      }
      // A wiki stamp this copy does not hold needs its snapshot next call, so do not hold for it.
      // With no members here there is nothing to ask for, so the sent stamp counts as held.
      const heldWikiStamp =
        members.length === 0 && input.wiki !== undefined ? input.wiki.stamp : storedWikiStamp;
      if (input.wiki !== undefined && input.wiki.stamp !== heldWikiStamp) {
        return yield* result(first, firstMemory, yield* wikiStampNow(), firstKanban);
      }
      if (
        input.kanban !== undefined &&
        firstKanban !== undefined &&
        ((firstKanban.kanbanOps?.length ?? 0) > 0 ||
          input.kanban.revision !== firstKanban.kanbanRevision)
      ) {
        return yield* result(first, firstMemory, yield* wikiStampNow(), firstKanban);
      }
      yield* holdForLocalChange(
        waitMs,
        seen,
        input.memory !== undefined,
        input.kanban !== undefined,
        seenKanban,
      );
      const after = yield* collect(home, input);
      const afterMemory = yield* collectMemory(home, input.memory !== undefined);
      const afterKanban = yield* collectKanban();
      return yield* result(after, afterMemory, yield* wikiStampNow(), afterKanban);
    },
    Effect.mapError(storeError("sync")),
  );

  const readWiki: SuiteMirrorShape["readWiki"] = Effect.fn("SuiteMirror.readWiki")(
    function* (home) {
      const copy = (yield* Ref.get(wikiCopies)).get(wikiKeyOf(home));
      return copy === undefined ? Option.none<AgentWikiSnapshot>() : Option.some(copy.snapshot);
    },
  );

  return {
    suiteOfThread,
    join,
    list,
    read,
    write,
    delete: remove,
    readMemories,
    writeMemory,
    forgetMemory,
    readWiki,
    sync,
    kanban,
  } satisfies SuiteMirrorShape;
});

export const layer = Layer.effect(SuiteMirror, make);
