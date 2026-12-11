/** The linked machine's copy of a Suite's Kanban board, and the queued writes its threads made. */
import {
  KanbanAuthorRole,
  KanbanCardStatus,
  KanbanClientId,
  type KanbanAuthorRole as KanbanAuthorRoleType,
  type KanbanCardStatus as KanbanCardStatusType,
  ThreadId,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { SuiteMirrorStoreError } from "../suite/SuiteMirror.ts";
import type { SuiteMirrorHome, SuiteSyncInput } from "../suite/SuiteMirror.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import { KanbanSyncOp, type KanbanSyncAck, type KanbanSyncSnapshot } from "./kanbanSync.ts";

const KANBAN_ACK_WAIT = Duration.seconds(2);
const KANBAN_OUTBOX_MAX_PENDING = 200;
const KANBAN_OPS_PER_CALL = 50;
const KANBAN_FAILED_KEPT = 20;

export const KANBAN_NOT_SHARED =
  "This Suite's Kanban is not shared here: not supported by home build, or the Suite's own machine has not connected yet. Nothing was read or saved.";

type KanbanSyncInputArg = NonNullable<SuiteSyncInput["kanban"]>;

export type KanbanMirrorError = SuiteService.SuiteInputError | SuiteMirrorStoreError;

export interface MirrorKanbanCardSummary {
  readonly id: string;
  readonly cardKey: string | null;
  readonly seq: number;
  readonly title: string;
  readonly status: KanbanCardStatusType;
  readonly position: number;
  readonly archivedAt: string | null;
  readonly commentCount: number;
  readonly artifactCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pending?: boolean;
}

export interface MirrorKanbanCard extends MirrorKanbanCardSummary {
  readonly description: string;
  readonly artifacts: ReadonlyArray<string>;
  readonly comments: ReadonlyArray<{
    readonly id: string;
    readonly body: string;
    readonly authorRole: KanbanAuthorRoleType;
    readonly authorThreadId: ThreadId | null;
    readonly createdAt: string;
  }>;
  readonly commentOffset: number;
  readonly note?: string;
}

export interface MirrorKanbanUpsertResult {
  readonly id: string;
  readonly cardKey: string | null;
  readonly created: boolean;
  readonly title: string;
  readonly status: KanbanCardStatusType;
  readonly archived: boolean;
  readonly updatedAt: string;
  readonly pending?: boolean;
  readonly note?: string;
}

export interface MirrorKanbanCommentResult {
  readonly id: string;
  readonly cardKey: string | null;
  readonly createdAt: string;
  readonly authorRole: "member";
  readonly pending?: boolean;
  readonly note?: string;
}

export interface MirrorKanbanLinkResult {
  readonly cardKey: string | null;
  readonly artifacts: ReadonlyArray<string>;
  readonly pending?: boolean;
  readonly note?: string;
}

export interface KanbanMirrorShape {
  readonly shared: (home: SuiteMirrorHome) => Effect.Effect<boolean, SuiteMirrorStoreError>;
  readonly list: (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly status?: KanbanCardStatusType;
    readonly query?: string;
    readonly artifact?: string;
    readonly includeArchived?: boolean;
    readonly limit: number;
    readonly offset: number;
  }) => Effect.Effect<
    {
      readonly cards: ReadonlyArray<MirrorKanbanCardSummary>;
      readonly total: number;
      readonly note?: string;
    },
    KanbanMirrorError
  >;
  readonly read: (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly card: string;
    readonly commentLimit: number;
    readonly commentOffset: number;
  }) => Effect.Effect<MirrorKanbanCard, KanbanMirrorError>;
  readonly upsert: (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly card?: string;
    readonly id?: string;
    readonly title?: string;
    readonly description?: string;
    readonly status?: KanbanCardStatusType;
    readonly position?: number;
    readonly archived?: boolean;
  }) => Effect.Effect<MirrorKanbanUpsertResult, KanbanMirrorError>;
  readonly comment: (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly card: string;
    readonly body: string;
    readonly id?: string;
  }) => Effect.Effect<MirrorKanbanCommentResult, KanbanMirrorError>;
  readonly link: (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly card: string;
    readonly artifact: string;
    readonly linked: boolean;
  }) => Effect.Effect<MirrorKanbanLinkResult, KanbanMirrorError>;
  readonly applySync: (input: {
    readonly home: SuiteMirrorHome;
    readonly kanban: KanbanSyncInputArg | undefined;
    readonly holding: boolean;
    readonly hasMembers: boolean;
  }) => Effect.Effect<void, KanbanMirrorError>;
  readonly collect: (input: {
    readonly home: SuiteMirrorHome;
    readonly offered: boolean;
    readonly sentRevision: number | undefined;
    readonly hasMembers: boolean;
  }) => Effect.Effect<
    {
      readonly kanbanRevision: number | null;
      readonly kanbanOps?: ReadonlyArray<KanbanSyncOp>;
    },
    SuiteMirrorStoreError
  >;
  readonly enqueued: PubSub.PubSub<void>;
  readonly enqueueCount: Effect.Effect<number>;
}

interface BoardRow {
  readonly prefix: string;
  readonly revision: number | null;
  readonly omittedCards: number;
  readonly homeSupported: number;
}

interface CardRow {
  readonly id: string;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly position: number;
  readonly archivedAt: string | null;
  readonly commentCount: number;
  readonly artifactCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface CommentRow {
  readonly id: string;
  readonly body: string;
  readonly authorRole: string;
  readonly authorThreadId: string | null;
  readonly createdAt: string;
}

interface OutboxRow {
  readonly opId: string;
  readonly kind: string;
  readonly cardId: string;
  readonly threadId: string | null;
  readonly payloadJson: string;
  readonly createdAt: string;
  readonly state: string;
  readonly lastError: string | null;
}

interface CountRow {
  readonly count: number;
}

interface ArtifactNameRow {
  readonly name: string;
}

interface CardIdRow {
  readonly id: string;
}

const CARD_COLUMNS = `
  id, card_key AS "cardKey", seq, title, description, status, position,
  archived_at AS "archivedAt", comment_count AS "commentCount",
  created_at AS "createdAt", updated_at AS "updatedAt",
  (SELECT COUNT(*) FROM suite_mirror_kanban_card_artifacts AS a
    WHERE a.home_environment_id = suite_mirror_kanban_cards.home_environment_id
      AND a.suite_id = suite_mirror_kanban_cards.suite_id
      AND a.link_session_id = suite_mirror_kanban_cards.link_session_id
      AND a.card_id = suite_mirror_kanban_cards.id) AS "artifactCount"
`;

const isKanbanCardStatus = Schema.is(KanbanCardStatus);
const isKanbanAuthorRole = Schema.is(KanbanAuthorRole);
const isKanbanClientId = Schema.is(KanbanClientId);
const decodeKanbanOpJson = Schema.decodeUnknownSync(Schema.fromJsonString(KanbanSyncOp));
const encodeKanbanOpJson = Schema.encodeSync(Schema.fromJsonString(KanbanSyncOp));

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (c) => `\\${c}`);

const statusOf = (status: string | undefined): KanbanCardStatusType =>
  status !== undefined && isKanbanCardStatus(status) ? status : "todo";

const roleOf = (role: string): KanbanAuthorRoleType => (isKanbanAuthorRole(role) ? role : "user");

type ResolvedCard =
  | { readonly tag: "copy"; readonly row: CardRow }
  | { readonly tag: "pending"; readonly op: KanbanSyncOp };

export const make = Effect.fn("KanbanMirror.make")(function* (sql: SqlClient.SqlClient) {
  const waiters = yield* Ref.make(new Map<string, Deferred.Deferred<KanbanSyncAck>>());
  const enqueued = yield* PubSub.unbounded<void>();
  const enqueueCountRef = yield* Ref.make(0);
  const enqueueCount: Effect.Effect<number> = Ref.get(enqueueCountRef);

  const storeError = (cause: unknown) => new SuiteMirrorStoreError({ operation: "kanban", cause });
  const inputError = (reason: string) => new SuiteService.SuiteInputError({ reason });

  const scopeOf = (home: SuiteMirrorHome) => sql`
      WHERE home_environment_id = ${home.homeEnvironmentId}
        AND suite_id = ${home.suiteId}
        AND link_session_id = ${home.linkSessionId}
    `;

  const decodePayload = (json: string) =>
    Effect.try({
      try: () => decodeKanbanOpJson(json),
      catch: storeError,
    });

  const loadBoard = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    const rows = yield* sql<BoardRow>`
        SELECT prefix, revision, omitted_cards AS "omittedCards",
               home_supported AS "homeSupported"
        FROM suite_mirror_kanban_boards
        ${scopeOf(home)}
      `.pipe(Effect.mapError(storeError));
    return Option.fromUndefinedOr(rows[0]);
  });

  const shared: KanbanMirrorShape["shared"] = Effect.fnUntraced(function* (home) {
    const board = yield* loadBoard(home);
    return Option.isSome(board) && board.value.homeSupported === 1 && board.value.revision !== null;
  });

  const requireShared = Effect.fnUntraced(function* (home: SuiteMirrorHome) {
    const board = yield* loadBoard(home);
    if (Option.isNone(board) || board.value.homeSupported !== 1 || board.value.revision === null) {
      return yield* inputError(KANBAN_NOT_SHARED);
    }
    return board.value;
  });

  const loadCardByKey = Effect.fnUntraced(function* (home: SuiteMirrorHome, key: string) {
    const rows = yield* sql<CardRow>`
        SELECT ${sql.literal(CARD_COLUMNS)}
        FROM suite_mirror_kanban_cards
        ${scopeOf(home)} AND card_key = ${key}
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
    return Option.fromUndefinedOr(rows[0]);
  });

  const loadCardById = Effect.fnUntraced(function* (home: SuiteMirrorHome, id: string) {
    const rows = yield* sql<CardRow>`
        SELECT ${sql.literal(CARD_COLUMNS)}
        FROM suite_mirror_kanban_cards
        ${scopeOf(home)} AND id = ${id}
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
    return Option.fromUndefinedOr(rows[0]);
  });

  const loadPendingCreate = Effect.fnUntraced(function* (home: SuiteMirrorHome, cardId: string) {
    const rows = yield* sql<OutboxRow>`
        SELECT op_id AS "opId", kind, card_id AS "cardId", thread_id AS "threadId",
               payload_json AS "payloadJson", created_at AS "createdAt", state,
               last_error AS "lastError"
        FROM suite_kanban_outbox
        ${scopeOf(home)} AND state = 'pending' AND kind = 'card.create' AND card_id = ${cardId}
        ORDER BY created_at, rowid
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
    const row = rows[0];
    return row === undefined
      ? Option.none<KanbanSyncOp>()
      : Option.some(yield* decodePayload(row.payloadJson));
  });

  const loadFailedCreate = Effect.fnUntraced(function* (home: SuiteMirrorHome, cardId: string) {
    const rows = yield* sql<OutboxRow>`
        SELECT op_id AS "opId", kind, card_id AS "cardId", thread_id AS "threadId",
               payload_json AS "payloadJson", created_at AS "createdAt", state,
               last_error AS "lastError"
        FROM suite_kanban_outbox
        ${scopeOf(home)} AND state = 'failed' AND kind = 'card.create' AND card_id = ${cardId}
        ORDER BY created_at, rowid
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
    return Option.fromUndefinedOr(rows[0]);
  });

  const summaryOfRow = (row: CardRow): MirrorKanbanCardSummary => ({
    id: row.id,
    cardKey: row.cardKey,
    seq: row.seq,
    title: row.title,
    status: statusOf(row.status),
    position: row.position,
    archivedAt: row.archivedAt,
    commentCount: row.commentCount,
    artifactCount: row.artifactCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const summaryOfPending = (op: KanbanSyncOp): MirrorKanbanCardSummary => ({
    id: op.cardId,
    cardKey: null,
    seq: 0,
    title: op.title ?? "",
    status: statusOf(op.status),
    position: 0,
    archivedAt: null,
    commentCount: 0,
    artifactCount: 0,
    createdAt: op.createdAt,
    updatedAt: op.createdAt,
    pending: true,
  });

  const resolveCard = Effect.fnUntraced(function* (home: SuiteMirrorHome, ref: string) {
    const trimmed = ref.trim();
    const byKey = yield* loadCardByKey(home, trimmed.toUpperCase());
    if (Option.isSome(byKey)) return { tag: "copy", row: byKey.value } satisfies ResolvedCard;
    const byId = yield* loadCardById(home, trimmed);
    if (Option.isSome(byId)) return { tag: "copy", row: byId.value } satisfies ResolvedCard;
    const pending = yield* loadPendingCreate(home, trimmed);
    if (Option.isSome(pending)) {
      return { tag: "pending", op: pending.value } satisfies ResolvedCard;
    }
    const failed = yield* loadFailedCreate(home, trimmed);
    if (Option.isSome(failed)) {
      return yield* inputError(
        `Kanban card "${trimmed}" was not saved: the Suite's own machine refused it (${failed.value.lastError ?? ""}).`,
      );
    }
    return yield* inputError(`No Kanban card "${trimmed}" in this Suite.`);
  });

  const cardIdOf = (resolved: ResolvedCard): string =>
    resolved.tag === "copy" ? resolved.row.id : resolved.op.cardId;

  const freshSummary = Effect.fnUntraced(function* (
    home: SuiteMirrorHome,
    cardId: string,
    fallback: MirrorKanbanCardSummary,
  ) {
    const row = yield* loadCardById(home, cardId);
    return Option.isSome(row) ? summaryOfRow(row.value) : fallback;
  });

  const summaryOfResolved = (resolved: ResolvedCard): MirrorKanbanCardSummary =>
    resolved.tag === "copy" ? summaryOfRow(resolved.row) : summaryOfPending(resolved.op);

  const loadArtifactNames = Effect.fnUntraced(function* (home: SuiteMirrorHome, cardId: string) {
    const rows = yield* sql<ArtifactNameRow>`
        SELECT artifact_name AS "name"
        FROM suite_mirror_kanban_card_artifacts
        ${scopeOf(home)} AND card_id = ${cardId}
        ORDER BY artifact_name
      `.pipe(Effect.mapError(storeError));
    return rows.map((row) => row.name);
  });

  const deleteOutboxRow = Effect.fnUntraced(function* (home: SuiteMirrorHome, opId: string) {
    yield* sql`
        DELETE FROM suite_kanban_outbox
        ${scopeOf(home)} AND op_id = ${opId}
      `.pipe(Effect.mapError(storeError));
  });

  const checkClientId = (id: string | undefined) =>
    id === undefined || isKanbanClientId(id)
      ? Effect.void
      : Effect.fail(inputError("A client id needs to be a UUID."));

  // Rows are deleted as they are reported, so each refusal reaches its thread exactly once. Callers
  // resolve their card first, so a failed create still answers "was not saved" in the same call.
  const failedNoteOf = Effect.fnUntraced(function* (
    home: SuiteMirrorHome,
    threadId: ThreadId | null,
  ) {
    if (threadId === null) return undefined;
    const rows = yield* sql<OutboxRow>`
        SELECT op_id AS "opId", kind, card_id AS "cardId", thread_id AS "threadId",
               payload_json AS "payloadJson", created_at AS "createdAt", state,
               last_error AS "lastError"
        FROM suite_kanban_outbox
        ${scopeOf(home)} AND state = 'failed' AND thread_id = ${threadId as string}
        ORDER BY created_at, rowid
        LIMIT 5
      `.pipe(Effect.mapError(storeError));
    if (rows.length === 0) return undefined;
    for (const row of rows) {
      yield* deleteOutboxRow(home, row.opId);
    }
    return rows.map((row) => `The Suite's own machine refused: ${row.lastError ?? ""}`).join(" ");
  });

  const enqueueAndWait = Effect.fnUntraced(function* (input: {
    readonly home: SuiteMirrorHome;
    readonly threadId: ThreadId | null;
    readonly kind: string;
    readonly cardId: string;
    readonly extra: {
      readonly title?: string;
      readonly description?: string;
      readonly status?: string;
      readonly position?: number;
      readonly archived?: boolean;
      readonly commentId?: string;
      readonly body?: string;
      readonly artifact?: string;
    };
  }) {
    const pendingRows = yield* sql<CountRow>`
        SELECT COUNT(*) AS "count" FROM suite_kanban_outbox
        ${scopeOf(input.home)} AND state = 'pending'
      `.pipe(Effect.mapError(storeError));
    if ((pendingRows[0]?.count ?? 0) >= KANBAN_OUTBOX_MAX_PENDING) {
      return yield* inputError(
        "The Suite's own machine has not taken the last 200 Kanban changes from this machine, so this one was not queued. Try again when it is connected.",
      );
    }
    const opId: string = yield* randomUuidV4;
    const createdAt = yield* nowIso;
    const op: KanbanSyncOp = {
      opId,
      kind: input.kind,
      cardId: input.cardId,
      threadId: input.threadId === null ? null : input.threadId,
      createdAt,
      ...(input.extra.title === undefined ? {} : { title: input.extra.title }),
      ...(input.extra.description === undefined ? {} : { description: input.extra.description }),
      ...(input.extra.status === undefined ? {} : { status: input.extra.status }),
      ...(input.extra.position === undefined ? {} : { position: input.extra.position }),
      ...(input.extra.archived === undefined ? {} : { archived: input.extra.archived }),
      ...(input.extra.commentId === undefined ? {} : { commentId: input.extra.commentId }),
      ...(input.extra.body === undefined ? {} : { body: input.extra.body }),
      ...(input.extra.artifact === undefined ? {} : { artifact: input.extra.artifact }),
    };
    const ack = yield* Effect.gen(function* () {
      const waiter = yield* Deferred.make<KanbanSyncAck>();
      yield* Ref.update(waiters, (map) => new Map(map).set(opId, waiter));
      const payloadJson = encodeKanbanOpJson(op);
      yield* sql`
          INSERT INTO suite_kanban_outbox (
            op_id, home_environment_id, suite_id, link_session_id, kind, card_id, thread_id,
            payload_json, created_at
          ) VALUES (
            ${opId}, ${input.home.homeEnvironmentId}, ${input.home.suiteId},
            ${input.home.linkSessionId}, ${input.kind}, ${input.cardId},
            ${input.threadId === null ? null : (input.threadId as string)},
            ${payloadJson}, ${createdAt}
          )
        `.pipe(Effect.mapError(storeError));
      yield* Ref.update(enqueueCountRef, (count) => count + 1);
      yield* PubSub.publish(enqueued, undefined);
      return yield* Deferred.await(waiter).pipe(Effect.timeoutOption(KANBAN_ACK_WAIT));
    }).pipe(
      Effect.ensuring(
        Ref.update(waiters, (map) => {
          const next = new Map(map);
          next.delete(opId);
          return next;
        }),
      ),
    );
    return { op, ack };
  });

  const failIfAckFailed = Effect.fnUntraced(function* (
    home: SuiteMirrorHome,
    ack: Option.Option<KanbanSyncAck>,
  ) {
    if (Option.isSome(ack) && ack.value.failed !== undefined) {
      yield* deleteOutboxRow(home, ack.value.opId);
      return yield* inputError(ack.value.failed);
    }
  });

  const overlayArtifacts = (
    base: ReadonlyArray<string>,
    artifact: string,
    linked: boolean,
  ): ReadonlyArray<string> => {
    const next = new Set(base);
    if (linked) next.add(artifact);
    else next.delete(artifact);
    return [...next].sort();
  };

  const list: KanbanMirrorShape["list"] = Effect.fnUntraced(function* (input) {
    const board = yield* requireShared(input.home);
    const query = input.query?.trim() ?? "";
    const artifact = input.artifact?.trim();
    const queryPattern = query === "" ? undefined : `%${escapeLike(query)}%`;
    const artifactFilter = artifact === undefined || artifact === "" ? undefined : artifact;
    const where = sql`
        ${scopeOf(input.home)}
        ${input.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
        ${input.status === undefined ? sql`` : sql`AND status = ${input.status}`}
        ${
          queryPattern === undefined
            ? sql``
            : sql`AND (title LIKE ${queryPattern} ESCAPE '\\'
                  OR description LIKE ${queryPattern} ESCAPE '\\'
                  OR card_key LIKE ${queryPattern} ESCAPE '\\')`
        }
        ${
          artifactFilter === undefined
            ? sql``
            : sql`AND EXISTS (
                  SELECT 1 FROM suite_mirror_kanban_card_artifacts AS a
                  WHERE a.home_environment_id = suite_mirror_kanban_cards.home_environment_id
                    AND a.suite_id = suite_mirror_kanban_cards.suite_id
                    AND a.link_session_id = suite_mirror_kanban_cards.link_session_id
                    AND a.card_id = suite_mirror_kanban_cards.id
                    AND a.artifact_name = ${artifactFilter})`
        }
      `;
    const rows = yield* sql<CardRow>`
        SELECT ${sql.literal(CARD_COLUMNS)}
        FROM suite_mirror_kanban_cards
        ${where}
        ORDER BY CASE status
          WHEN 'todo' THEN 0
          WHEN 'in_progress' THEN 1
          WHEN 'blocked' THEN 2
          WHEN 'done' THEN 3
          ELSE 4
        END, position, seq
      `.pipe(Effect.mapError(storeError));
    const copySummaries = rows.map(summaryOfRow);

    const pendingSummaries: Array<MirrorKanbanCardSummary> = [];
    if (artifactFilter === undefined) {
      const pendingRows = yield* sql<OutboxRow>`
          SELECT op_id AS "opId", kind, card_id AS "cardId", thread_id AS "threadId",
                 payload_json AS "payloadJson", created_at AS "createdAt", state,
                 last_error AS "lastError"
          FROM suite_kanban_outbox
          ${scopeOf(input.home)} AND state = 'pending' AND kind = 'card.create'
          ORDER BY created_at, rowid
        `.pipe(Effect.mapError(storeError));
      if (pendingRows.length > 0) {
        const idRows = yield* sql<CardIdRow>`
            SELECT id FROM suite_mirror_kanban_cards
            ${scopeOf(input.home)}
          `.pipe(Effect.mapError(storeError));
        const copyIds = new Set(idRows.map((row) => row.id));
        const lowered = query.toLowerCase();
        for (const row of pendingRows) {
          if (copyIds.has(row.cardId)) continue;
          const op = yield* decodePayload(row.payloadJson);
          const summary = summaryOfPending(op);
          if (input.status !== undefined && summary.status !== input.status) continue;
          if (
            lowered !== "" &&
            !summary.title.toLowerCase().includes(lowered) &&
            !(op.description ?? "").toLowerCase().includes(lowered)
          ) {
            continue;
          }
          pendingSummaries.push(summary);
        }
      }
    }

    const pendingCountRows = yield* sql<CountRow>`
        SELECT COUNT(*) AS "count" FROM suite_kanban_outbox
        ${scopeOf(input.home)} AND state = 'pending'
      `.pipe(Effect.mapError(storeError));
    const pendingCount = pendingCountRows[0]?.count ?? 0;

    const failedNote = yield* failedNoteOf(input.home, input.threadId);

    const sentences: Array<string> = [];
    if (pendingCount > 0) {
      sentences.push(`${pendingCount} changes are waiting for the Suite's own machine.`);
    }
    if (failedNote !== undefined) {
      sentences.push(failedNote);
    }
    if (board.omittedCards > 0) {
      sentences.push(`${board.omittedCards} older cards are only on the Suite's own machine.`);
    }

    const combined = [...pendingSummaries, ...copySummaries];
    const cards = combined.slice(input.offset, input.offset + input.limit);
    const note = sentences.length === 0 ? undefined : sentences.join(" ");
    return {
      cards,
      total: combined.length,
      ...(note === undefined ? {} : { note }),
    };
  });

  const read: KanbanMirrorShape["read"] = Effect.fnUntraced(function* (input) {
    yield* requireShared(input.home);
    const resolved = yield* resolveCard(input.home, input.card);
    const note = yield* failedNoteOf(input.home, input.threadId);
    if (resolved.tag === "pending") {
      const summary = summaryOfPending(resolved.op);
      return {
        ...summary,
        description: resolved.op.description ?? "",
        artifacts: [],
        comments: [],
        commentOffset: input.commentOffset,
        ...(note === undefined ? {} : { note }),
      } satisfies MirrorKanbanCard;
    }
    const row = resolved.row;
    const comments = yield* sql<CommentRow>`
        SELECT id, body, author_role AS "authorRole",
               author_thread_id AS "authorThreadId", created_at AS "createdAt"
        FROM suite_mirror_kanban_comments
        ${scopeOf(input.home)} AND card_id = ${row.id}
        ORDER BY created_at, rowid
        LIMIT ${input.commentLimit} OFFSET ${input.commentOffset}
      `.pipe(Effect.mapError(storeError));
    const artifacts = yield* loadArtifactNames(input.home, row.id);
    return {
      ...summaryOfRow(row),
      description: row.description,
      artifacts,
      comments: comments.map((comment) => ({
        id: comment.id,
        body: comment.body,
        authorRole: roleOf(comment.authorRole),
        authorThreadId:
          comment.authorThreadId === null ? null : ThreadId.make(comment.authorThreadId),
        createdAt: comment.createdAt,
      })),
      commentOffset: input.commentOffset,
      ...(note === undefined ? {} : { note }),
    } satisfies MirrorKanbanCard;
  });

  const upsert: KanbanMirrorShape["upsert"] = Effect.fnUntraced(function* (input) {
    yield* requireShared(input.home);
    yield* checkClientId(input.id);
    if (input.card !== undefined) {
      const resolved = yield* resolveCard(input.home, input.card);
      const base = summaryOfResolved(resolved);
      const cardId = cardIdOf(resolved);
      const { ack } = yield* enqueueAndWait({
        home: input.home,
        threadId: input.threadId,
        kind: "card.update",
        cardId,
        extra: {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.position === undefined ? {} : { position: input.position }),
          ...(input.archived === undefined ? {} : { archived: input.archived }),
        },
      });
      yield* failIfAckFailed(input.home, ack);
      const note = yield* failedNoteOf(input.home, input.threadId);
      const cardAck = Option.isSome(ack) ? ack.value.card : undefined;
      const pending = Option.isNone(ack);
      const resultBase = pending ? yield* freshSummary(input.home, cardId, base) : base;
      return {
        id: cardId,
        cardKey: cardAck?.cardKey ?? resultBase.cardKey,
        created: false,
        title: cardAck?.title ?? input.title ?? resultBase.title,
        status:
          cardAck !== undefined ? statusOf(cardAck.status) : (input.status ?? resultBase.status),
        archived: cardAck?.archived ?? input.archived ?? resultBase.archivedAt !== null,
        updatedAt: cardAck?.updatedAt ?? resultBase.updatedAt,
        ...(pending ? { pending: true } : {}),
        ...(note === undefined ? {} : { note }),
      } satisfies MirrorKanbanUpsertResult;
    }

    const title = input.title?.trim() ?? "";
    if (title === "") {
      return yield* inputError("Pass title to create a card, or card to update one.");
    }
    if (input.id !== undefined) {
      const existing = yield* loadCardById(input.home, input.id);
      if (Option.isSome(existing)) {
        const row = existing.value;
        const note = yield* failedNoteOf(input.home, input.threadId);
        return {
          id: row.id,
          cardKey: row.cardKey,
          created: false,
          title: row.title,
          status: statusOf(row.status),
          archived: row.archivedAt !== null,
          updatedAt: row.updatedAt,
          ...(note === undefined ? {} : { note }),
        } satisfies MirrorKanbanUpsertResult;
      }
      const pending = yield* loadPendingCreate(input.home, input.id);
      if (Option.isSome(pending)) {
        const summary = summaryOfPending(pending.value);
        const note = yield* failedNoteOf(input.home, input.threadId);
        return {
          id: summary.id,
          cardKey: null,
          created: false,
          title: summary.title,
          status: summary.status,
          archived: false,
          updatedAt: summary.updatedAt,
          pending: true,
          ...(note === undefined ? {} : { note }),
        } satisfies MirrorKanbanUpsertResult;
      }
    }
    const cardId: string = input.id ?? (yield* randomUuidV4);
    const { op, ack } = yield* enqueueAndWait({
      home: input.home,
      threadId: input.threadId,
      kind: "card.create",
      cardId,
      extra: {
        title,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.status === undefined ? {} : { status: input.status }),
      },
    });
    yield* failIfAckFailed(input.home, ack);
    const note = yield* failedNoteOf(input.home, input.threadId);
    const cardAck = Option.isSome(ack) ? ack.value.card : undefined;
    const resultBase = Option.isNone(ack)
      ? yield* freshSummary(input.home, cardId, summaryOfPending(op))
      : summaryOfPending(op);
    // A snapshot that already carries the new card confirms the write, even when its ack was
    // lost on the way: pending stays exactly for a card with no key yet.
    const pending = Option.isNone(ack) && resultBase.cardKey === null;
    return {
      id: cardId,
      cardKey: cardAck?.cardKey ?? resultBase.cardKey,
      created: true,
      title: cardAck?.title ?? title,
      status:
        cardAck !== undefined ? statusOf(cardAck.status) : (input.status ?? resultBase.status),
      archived: cardAck?.archived ?? false,
      updatedAt: cardAck?.updatedAt ?? resultBase.updatedAt,
      ...(pending ? { pending: true } : {}),
      ...(note === undefined ? {} : { note }),
    } satisfies MirrorKanbanUpsertResult;
  });

  const comment: KanbanMirrorShape["comment"] = Effect.fnUntraced(function* (input) {
    yield* requireShared(input.home);
    yield* checkClientId(input.id);
    const resolved = yield* resolveCard(input.home, input.card);
    const base = summaryOfResolved(resolved);
    const cardId = cardIdOf(resolved);
    const commentId: string = input.id ?? (yield* randomUuidV4);
    const { op, ack } = yield* enqueueAndWait({
      home: input.home,
      threadId: input.threadId,
      kind: "comment.add",
      cardId,
      extra: { commentId, body: input.body },
    });
    yield* failIfAckFailed(input.home, ack);
    const note = yield* failedNoteOf(input.home, input.threadId);
    const cardAck = Option.isSome(ack) ? ack.value.card : undefined;
    const pending = Option.isNone(ack);
    const resultBase = pending ? yield* freshSummary(input.home, cardId, base) : base;
    const commentCreatedAt =
      (Option.isSome(ack) ? ack.value.commentCreatedAt : undefined) ?? op.createdAt;
    return {
      id: commentId,
      cardKey: cardAck?.cardKey ?? resultBase.cardKey,
      createdAt: commentCreatedAt,
      authorRole: "member" as const,
      ...(pending ? { pending: true } : {}),
      ...(note === undefined ? {} : { note }),
    } satisfies MirrorKanbanCommentResult;
  });

  const link: KanbanMirrorShape["link"] = Effect.fnUntraced(function* (input) {
    yield* requireShared(input.home);
    const resolved = yield* resolveCard(input.home, input.card);
    const base = summaryOfResolved(resolved);
    const cardId = cardIdOf(resolved);
    const baseArtifacts =
      resolved.tag === "copy" ? yield* loadArtifactNames(input.home, cardId) : [];
    const { ack } = yield* enqueueAndWait({
      home: input.home,
      threadId: input.threadId,
      kind: input.linked ? "artifact.link" : "artifact.unlink",
      cardId,
      extra: { artifact: input.artifact },
    });
    yield* failIfAckFailed(input.home, ack);
    const note = yield* failedNoteOf(input.home, input.threadId);
    const cardAck = Option.isSome(ack) ? ack.value.card : undefined;
    const pending = Option.isNone(ack);
    const resultBase = pending ? yield* freshSummary(input.home, cardId, base) : base;
    const resultArtifacts =
      pending && resultBase.cardKey !== null
        ? yield* loadArtifactNames(input.home, cardId)
        : baseArtifacts;
    return {
      cardKey: cardAck?.cardKey ?? resultBase.cardKey,
      artifacts:
        cardAck?.artifacts ?? overlayArtifacts(resultArtifacts, input.artifact, input.linked),
      ...(pending ? { pending: true } : {}),
      ...(note === undefined ? {} : { note }),
    } satisfies MirrorKanbanLinkResult;
  });

  const applySync: KanbanMirrorShape["applySync"] = Effect.fnUntraced(function* (input) {
    const home = input.home;
    if (!input.hasMembers) {
      yield* sql`DELETE FROM suite_mirror_kanban_boards ${scopeOf(home)}`.pipe(
        Effect.mapError(storeError),
      );
      yield* sql`DELETE FROM suite_mirror_kanban_cards ${scopeOf(home)}`.pipe(
        Effect.mapError(storeError),
      );
      yield* sql`DELETE FROM suite_mirror_kanban_comments ${scopeOf(home)}`.pipe(
        Effect.mapError(storeError),
      );
      yield* sql`DELETE FROM suite_mirror_kanban_card_artifacts ${scopeOf(home)}`.pipe(
        Effect.mapError(storeError),
      );
      yield* sql`DELETE FROM suite_kanban_outbox ${scopeOf(home)}`.pipe(
        Effect.mapError(storeError),
      );
      return;
    }
    if (input.kanban === undefined) {
      if (input.holding) {
        yield* sql`
            UPDATE suite_mirror_kanban_boards SET home_supported = 0
            ${scopeOf(home)}
          `.pipe(Effect.mapError(storeError));
      }
      return;
    }
    const kanban = input.kanban;
    const stored = yield* loadBoard(home);
    yield* sql`
        INSERT INTO suite_mirror_kanban_boards (
          home_environment_id, suite_id, link_session_id, prefix
        ) VALUES (${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId}, ${kanban.prefix})
        ON CONFLICT (home_environment_id, suite_id, link_session_id) DO UPDATE SET
          prefix = excluded.prefix,
          home_supported = 1
      `.pipe(Effect.mapError(storeError));

    const snapshot: KanbanSyncSnapshot | undefined = kanban.snapshot;
    if (snapshot !== undefined) {
      const storedRevision = Option.isSome(stored) ? stored.value.revision : null;
      if (storedRevision === null || kanban.revision >= storedRevision) {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                  DELETE FROM suite_mirror_kanban_card_artifacts ${scopeOf(home)}
                `;
              yield* sql`DELETE FROM suite_mirror_kanban_cards ${scopeOf(home)}`;
              yield* sql`DELETE FROM suite_mirror_kanban_comments ${scopeOf(home)}`;
              for (const card of snapshot.cards) {
                yield* sql`
                    INSERT INTO suite_mirror_kanban_cards (
                      home_environment_id, suite_id, link_session_id, id, card_key, seq, title,
                      description, status, position, archived_at, comment_count, created_at,
                      updated_at
                    ) VALUES (
                      ${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId}, ${card.id},
                      ${card.cardKey}, ${card.seq}, ${card.title}, ${card.description},
                      ${card.status}, ${card.position}, ${card.archivedAt}, ${card.commentCount},
                      ${card.createdAt}, ${card.updatedAt}
                    )
                  `;
                for (const comment of card.comments) {
                  yield* sql`
                      INSERT INTO suite_mirror_kanban_comments (
                        home_environment_id, suite_id, link_session_id, id, card_id, body,
                        author_role, author_thread_id, created_at
                      ) VALUES (
                        ${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId},
                        ${comment.id}, ${card.id}, ${comment.body}, ${comment.authorRole},
                        ${comment.authorThreadId}, ${comment.createdAt}
                      )
                    `;
                }
                for (const artifact of card.artifacts) {
                  yield* sql`
                      INSERT OR IGNORE INTO suite_mirror_kanban_card_artifacts (
                        home_environment_id, suite_id, link_session_id, card_id, artifact_name
                      ) VALUES (
                        ${home.homeEnvironmentId}, ${home.suiteId}, ${home.linkSessionId},
                        ${card.id}, ${artifact}
                      )
                    `;
                }
              }
              yield* sql`
                  UPDATE suite_mirror_kanban_boards
                  SET revision = ${kanban.revision}, prefix = ${kanban.prefix},
                      omitted_cards = ${snapshot.omittedCards}, home_supported = 1
                  ${scopeOf(home)}
                `;
            }),
          )
          .pipe(Effect.mapError(storeError));
      }
    }

    for (const ack of kanban.acks ?? []) {
      const rows = yield* sql<{ readonly opId: string }>`
          SELECT op_id AS "opId" FROM suite_kanban_outbox
          ${scopeOf(home)} AND op_id = ${ack.opId}
        `.pipe(Effect.mapError(storeError));
      if (rows[0] === undefined) continue;
      const waiter = (yield* Ref.get(waiters)).get(ack.opId);
      if (ack.failed !== undefined) {
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, ack);
        } else {
          yield* sql`
              UPDATE suite_kanban_outbox
              SET state = 'failed', last_error = ${ack.failed}
              ${scopeOf(home)} AND op_id = ${ack.opId}
            `.pipe(Effect.mapError(storeError));
          yield* sql`
              DELETE FROM suite_kanban_outbox
              ${scopeOf(home)} AND state = 'failed' AND op_id NOT IN (
                SELECT op_id FROM suite_kanban_outbox
                WHERE home_environment_id = ${home.homeEnvironmentId}
                  AND suite_id = ${home.suiteId}
                  AND link_session_id = ${home.linkSessionId}
                  AND state = 'failed'
                ORDER BY created_at DESC, rowid DESC
                LIMIT ${KANBAN_FAILED_KEPT}
              )
            `.pipe(Effect.mapError(storeError));
        }
      } else {
        yield* deleteOutboxRow(home, ack.opId);
        if (waiter !== undefined) {
          yield* Deferred.succeed(waiter, ack);
        }
      }
    }
  });

  const collect: KanbanMirrorShape["collect"] = Effect.fnUntraced(function* (input) {
    const board = yield* loadBoard(input.home);
    const kanbanRevision: number | null =
      !input.hasMembers && input.sentRevision !== undefined
        ? input.sentRevision
        : Option.isSome(board) && board.value.homeSupported === 1
          ? board.value.revision
          : null;
    if (!input.offered) return { kanbanRevision };
    const rows = yield* sql<OutboxRow>`
        SELECT op_id AS "opId", kind, card_id AS "cardId", thread_id AS "threadId",
               payload_json AS "payloadJson", created_at AS "createdAt", state,
               last_error AS "lastError"
        FROM suite_kanban_outbox
        ${scopeOf(input.home)} AND state = 'pending'
        ORDER BY created_at, rowid
        LIMIT ${KANBAN_OPS_PER_CALL}
      `.pipe(Effect.mapError(storeError));
    const dirtyRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM suite_mirror_artifacts
        ${scopeOf(input.home)} AND dirty = 1
      `.pipe(Effect.mapError(storeError));
    const dirtyArtifacts = new Set(dirtyRows.map((row) => row.name));
    const ops: Array<KanbanSyncOp> = [];
    const included: Array<OutboxRow> = [];
    for (const row of rows) {
      const decoded = yield* decodePayload(row.payloadJson).pipe(Effect.option);
      if (Option.isNone(decoded)) {
        // One unreadable row must not stop the call: it is failed for good and the batch goes on.
        yield* sql`
            UPDATE suite_kanban_outbox
            SET state = 'failed', last_error = 'This queued Kanban change could not be read.'
            ${scopeOf(input.home)} AND op_id = ${row.opId} AND state = 'pending'
          `.pipe(Effect.mapError(storeError));
        continue;
      }
      const op = decoded.value;
      // A link must not overtake the Artifact it names: that Artifact reaches home first, and
      // this op and every later one wait for a later call, in order.
      if (
        op.kind === "artifact.link" &&
        op.artifact !== undefined &&
        dirtyArtifacts.has(op.artifact)
      ) {
        break;
      }
      ops.push(op);
      included.push(row);
    }
    for (const row of included) {
      yield* sql`
          UPDATE suite_kanban_outbox SET attempts = attempts + 1
          ${scopeOf(input.home)} AND op_id = ${row.opId} AND state = 'pending'
        `.pipe(Effect.mapError(storeError));
    }
    return { kanbanRevision, kanbanOps: ops };
  });

  const shape: KanbanMirrorShape = {
    shared,
    list,
    read,
    upsert,
    comment,
    link,
    applySync,
    collect,
    enqueued,
    enqueueCount,
  };
  return shape;
});
