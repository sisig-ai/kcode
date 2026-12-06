/**
 * The copy of a Suite's artifacts a linked environment keeps, so the Suite's member threads there
 * have the artifact tools while the Suite's own environment is asleep. A link only works one way,
 * so the Suite's environment drives it: `SuiteRemoteSync` sends the members, the pushed contents and
 * the acknowledgements in one linked tool call, and carries the changes made here back.
 */
import {
  EnvironmentId,
  isCoordinatorProjectId,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type SuiteArtifact,
  SuiteArtifactContent,
  SuiteArtifactName,
  type SuiteArtifactSummary,
  SuiteId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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

/** The one linked-callers-only call: what the Suite has, and what changed here since the last one. */
export const SuiteSyncInput = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  suiteId: SuiteId,
  suiteTitle: TrimmedNonEmptyString,
  threadIds: Schema.Array(ThreadId),
  artifacts: Schema.Array(SuiteSyncArtifactRef),
  contents: Schema.optional(Schema.Array(SuiteSyncContent)),
  acks: Schema.optional(Schema.Array(SuiteSyncAck)),
  /** 0..300000: hold the call until something changes here, so its changes arrive in seconds. */
  waitMs: Schema.optional(Schema.Number),
});
export type SuiteSyncInput = typeof SuiteSyncInput.Type;

export const SuiteSyncResult = Schema.Struct({
  /** Artifact names whose home revision is newer than the copy here, or that are missing here. */
  need: Schema.Array(Schema.String),
  changed: Schema.Array(SuiteSyncChanged),
});
export type SuiteSyncResult = typeof SuiteSyncResult.Type;

export class SuiteMirrorStoreError extends Schema.TaggedError<SuiteMirrorStoreError>()(
  "SuiteMirrorStoreError",
  {
    operation: Schema.Literals(["list", "read", "write", "delete", "join", "sync", "membership"]),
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
  /**
   * Applies the home side's call, and holds it until its members here change something. Only the
   * rows the calling link owns are read and written, so a link cannot name another one's copy.
   */
  readonly sync: (
    input: SuiteSyncInput,
    linkSessionId: string,
  ) => Effect.Effect<SuiteSyncResult, SuiteMirrorStoreError>;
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

interface CountRow {
  readonly count: number;
}

const decodeArtifactName = Schema.decodeUnknownEffect(SuiteArtifactName);
const decodeArtifactContent = Schema.decodeUnknownEffect(SuiteArtifactContent);

const toHome = (row: MirrorThreadRow): SuiteMirrorHome => ({
  homeEnvironmentId: row.homeEnvironmentId as EnvironmentId,
  suiteId: row.suiteId as SuiteId,
  suiteTitle: row.suiteTitle,
  linkSessionId: row.linkSessionId,
});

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

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const dirtySignal = yield* PubSub.unbounded<void>();
  // Bumped by every local change, so a hold that began before one returns instead of sleeping on.
  const writes = yield* Ref.make(0);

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

  const holdForLocalChange = Effect.fnUntraced(function* (waitMs: number, seen: number) {
    if ((yield* Ref.get(writes)) !== seen) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(dirtySignal);
        if ((yield* Ref.get(writes)) !== seen) return;
        yield* Stream.fromSubscription(subscription).pipe(
          Stream.runHead,
          Effect.raceFirst(Effect.sleep(Duration.millis(waitMs))),
        );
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
      // A thread deleted here drops out of the Suite's set until its environment sends it again, and
      // a coordinator chat is never a member, the same refusal `SuiteService.addThread` makes.
      const members: Array<ThreadId> = [];
      for (const threadId of input.threadIds) {
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          shell !== null &&
          shell.deletedAt === null &&
          !isCoordinatorProjectId(shell.projectId)
        ) {
          members.push(threadId);
        }
      }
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

      const seen = yield* Ref.get(writes);
      const first = yield* collect(home, input);
      const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, input.waitMs ?? 0));
      // Nothing to hold for while the home side still has artifacts to push: it answers in one call.
      if (first.changed.length > 0 || first.need.length > 0 || waitMs === 0) return first;
      yield* holdForLocalChange(waitMs, seen);
      return yield* collect(home, input);
    },
    Effect.mapError(storeError("sync")),
  );

  return {
    suiteOfThread,
    join,
    list,
    read,
    write,
    delete: remove,
    sync,
  } satisfies SuiteMirrorShape;
});

export const layer = Layer.effect(SuiteMirror, make);
