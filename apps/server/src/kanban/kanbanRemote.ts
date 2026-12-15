/** The home side of Kanban sync: snapshots for a linked copy, and applying its queued writes. */
import {
  type EnvironmentId,
  KanbanClientId,
  type KanbanCardStatus as KanbanCardStatusType,
  type SuiteArtifactName,
  type SuiteId,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as SuiteKanban from "./SuiteKanban.ts";
import {
  KANBAN_OP_KINDS,
  type KanbanSyncAck,
  type KanbanSyncCard,
  type KanbanSyncOp,
} from "./kanbanSync.ts";

interface KanbanRevisionRow {
  readonly prefix: string;
  readonly revision: number;
}

interface KanbanCardRow {
  readonly id: string;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly position: number;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface KanbanCommentRow {
  readonly id: string;
  readonly cardId: string;
  readonly body: string;
  readonly authorRole: string;
  readonly authorThreadId: string | null;
  readonly createdAt: string;
}

interface ArtifactNameRow {
  readonly name: string;
}

interface CardLinkRow {
  readonly cardId: string;
  readonly name: string;
}

interface CardCountRow {
  readonly cardId: string;
  readonly count: number;
}

interface AppliedOpRow {
  readonly suiteId: string;
  readonly sourceEnvironmentId: string;
  readonly cardId: string | null;
  readonly commentId: string | null;
  readonly error: string | null;
}

interface PendingAck {
  readonly opId: string;
  readonly failed?: string;
  readonly cardId: string | null;
  readonly commentId: string | null;
}

const MAX_SNAPSHOT_COMMENTS = 200;
const APPLIED_OPS_KEPT = 1000;

const SUITE_MISSING = "That Suite no longer exists.";
const SUITE_ARCHIVED = "This Suite is archived.";
const NOT_A_MEMBER = "This thread is not a member of this Suite.";
const OP_ID_REUSED = "That change id was already used.";
const UNKNOWN_CHANGE = "Unknown Kanban change.";
const INCOMPLETE_CHANGE = "That Kanban change is incomplete.";

const isKanbanClientId = Schema.is(KanbanClientId);
const opKinds: ReadonlySet<string> = new Set(KANBAN_OP_KINDS);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const readStoreError = (cause: unknown) =>
  new SuiteService.SuiteStoreError({ operation: "read", cause });

const jsonLengthOf = (value: unknown): number => JSON.stringify(value).length;

export const readKanbanRevision = Effect.fn("KanbanRemote.readKanbanRevision")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<KanbanRevisionRow>`
    SELECT kanban_prefix AS "prefix", kanban_revision AS "revision"
    FROM suites
    WHERE suite_id = ${suiteId}
  `.pipe(Effect.mapError(readStoreError));
  const row = rows[0];
  return row === undefined
    ? { prefix: "", revision: 0 }
    : { prefix: row.prefix, revision: row.revision };
});

export const buildKanbanSnapshot = Effect.fn("KanbanRemote.buildKanbanSnapshot")(function* (
  suiteId: SuiteId,
  budget: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const suites = yield* sql<KanbanRevisionRow>`
        SELECT kanban_prefix AS "prefix", kanban_revision AS "revision"
        FROM suites
        WHERE suite_id = ${suiteId}
      `;
        const suiteRow = suites[0];
        const prefix = suiteRow?.prefix ?? "";
        const revision = suiteRow?.revision ?? 0;
        const cardRows = yield* sql<KanbanCardRow>`
        SELECT id, card_key AS "cardKey", seq, title, description, status, position,
               archived_at AS "archivedAt", created_at AS "createdAt", updated_at AS "updatedAt"
        FROM suite_kanban_cards
        WHERE suite_id = ${suiteId}
        ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, updated_at DESC, seq DESC
      `;
        const linkRows = yield* sql<CardLinkRow>`
          SELECT card_id AS "cardId", artifact_name AS "name"
          FROM suite_kanban_card_artifacts
          WHERE suite_id = ${suiteId}
          ORDER BY card_id, artifact_name
        `;
        const linksByCard = new Map<string, Array<string>>();
        for (const link of linkRows) {
          const names = linksByCard.get(link.cardId) ?? [];
          names.push(link.name);
          linksByCard.set(link.cardId, names);
        }
        const countRows = yield* sql<CardCountRow>`
          SELECT card_id AS "cardId", COUNT(*) AS "count"
          FROM suite_kanban_comments
          WHERE suite_id = ${suiteId}
          GROUP BY card_id
        `;
        const countsByCard = new Map(countRows.map((row) => [row.cardId, row.count]));
        const commentRows = yield* sql<KanbanCommentRow>`
          SELECT id, card_id AS "cardId", body, author_role AS "authorRole",
                 author_thread_id AS "authorThreadId", created_at AS "createdAt"
          FROM (
            SELECT id, card_id, body, author_role, author_thread_id, created_at,
                   rowid AS "ord",
                   ROW_NUMBER() OVER (
                     PARTITION BY card_id
                     ORDER BY created_at DESC, rowid DESC
                   ) AS "rn"
            FROM suite_kanban_comments
            WHERE suite_id = ${suiteId}
          )
          WHERE "rn" <= ${MAX_SNAPSHOT_COMMENTS}
          ORDER BY card_id, created_at ASC, "ord" ASC
        `;
        const commentsByCard = new Map<string, Array<KanbanCommentRow>>();
        for (const comment of commentRows) {
          const comments = commentsByCard.get(comment.cardId) ?? [];
          comments.push(comment);
          commentsByCard.set(comment.cardId, comments);
        }
        const built = cardRows.map((card) => {
          const comments = commentsByCard.get(card.id) ?? [];
          return {
            id: card.id,
            cardKey: card.cardKey,
            seq: card.seq,
            title: card.title,
            description: card.description,
            status: card.status,
            position: card.position,
            archivedAt: card.archivedAt,
            createdAt: card.createdAt,
            updatedAt: card.updatedAt,
            artifacts: linksByCard.get(card.id) ?? [],
            commentCount: countsByCard.get(card.id) ?? comments.length,
            comments: comments.map((comment) => ({
              id: comment.id,
              body: comment.body,
              authorRole: comment.authorRole,
              authorThreadId: comment.authorThreadId,
              createdAt: comment.createdAt,
            })),
          } satisfies KanbanSyncCard;
        });
        let remaining = budget;
        const kept: Array<KanbanSyncCard> = [];
        for (const card of built) {
          const cost = jsonLengthOf(card);
          if (kept.length > 0 && cost > remaining) break;
          remaining -= cost;
          kept.push(card);
        }
        return {
          prefix,
          revision,
          snapshot: { cards: kept, omittedCards: built.length - kept.length },
        };
      }),
    )
    .pipe(Effect.mapError(readStoreError));
});

const shapeFailureOf = (op: KanbanSyncOp): string | null => {
  if (!isKanbanClientId(op.opId) || !isKanbanClientId(op.cardId)) return INCOMPLETE_CHANGE;
  if (op.commentId !== undefined && !isKanbanClientId(op.commentId)) return INCOMPLETE_CHANGE;
  if (!opKinds.has(op.kind)) return UNKNOWN_CHANGE;
  if (op.kind === "card.create") return op.title === undefined ? INCOMPLETE_CHANGE : null;
  if (op.kind === "comment.add") {
    return op.commentId === undefined || op.body === undefined ? INCOMPLETE_CHANGE : null;
  }
  if (op.kind === "artifact.link" || op.kind === "artifact.unlink") {
    return op.artifact === undefined ? INCOMPLETE_CHANGE : null;
  }
  return null;
};

export const applyRemoteOps = Effect.fn("KanbanRemote.applyRemoteOps")(function* (input: {
  readonly suiteId: SuiteId;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly ops: ReadonlyArray<KanbanSyncOp>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const suites = yield* SuiteService.SuiteService;
  const kanban = yield* SuiteKanban.SuiteKanban;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const pending: Array<PendingAck> = [];

  const buildAck = Effect.fnUntraced(function* (item: PendingAck) {
    if (item.failed !== undefined) return { opId: item.opId, failed: item.failed };
    let card: KanbanSyncAck["card"] = undefined;
    if (item.cardId !== null) {
      const cards = yield* sql<{
        readonly id: string;
        readonly cardKey: string;
        readonly title: string;
        readonly status: string;
        readonly archivedAt: string | null;
        readonly updatedAt: string;
      }>`
        SELECT id, card_key AS "cardKey", title, status,
               archived_at AS "archivedAt", updated_at AS "updatedAt"
        FROM suite_kanban_cards
        WHERE suite_id = ${input.suiteId} AND id = ${item.cardId}
      `;
      const row = cards[0];
      if (row !== undefined) {
        const links = yield* sql<ArtifactNameRow>`
          SELECT artifact_name AS "name"
          FROM suite_kanban_card_artifacts
          WHERE suite_id = ${input.suiteId} AND card_id = ${row.id}
          ORDER BY artifact_name
        `;
        card = {
          id: row.id,
          cardKey: row.cardKey,
          title: row.title,
          status: row.status,
          archived: row.archivedAt !== null,
          updatedAt: row.updatedAt,
          artifacts: links.map((link) => link.name),
        };
      }
    }
    let commentCreatedAt: string | undefined = undefined;
    if (item.commentId !== null) {
      const comments = yield* sql<{ readonly createdAt: string }>`
        SELECT created_at AS "createdAt"
        FROM suite_kanban_comments
        WHERE suite_id = ${input.suiteId} AND id = ${item.commentId}
      `;
      commentCreatedAt = comments[0]?.createdAt;
    }
    const basis: KanbanSyncAck = { opId: item.opId };
    return {
      ...basis,
      ...(card === undefined ? {} : { card }),
      ...(commentCreatedAt === undefined ? {} : { commentCreatedAt }),
    } satisfies KanbanSyncAck;
  });

  // Acks are built from the board as the batch leaves it, so a re-delivered batch answers with
  // the same acks as the delivery that applied it.
  const buildAcks = Effect.fnUntraced(function* () {
    const acks: Array<KanbanSyncAck> = [];
    // oxlint-disable-next-line effecttsgo/for-loop-push-to-for-each -- This KCode loop predates the rule and stays sequential as written.
    for (const item of pending) {
      acks.push(
        yield* buildAck(item).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("building a Kanban acknowledgement failed", {
              opId: item.opId,
              cause,
            }).pipe(Effect.as({ opId: item.opId } satisfies KanbanSyncAck)),
          ),
        ),
      );
    }
    return acks;
  });

  // The record insert runs inside the caller's transaction, so the service write and its record
  // commit together or not at all; the prune runs after the commit and never decides the outcome.
  const insertApplied = Effect.fnUntraced(function* (
    op: KanbanSyncOp,
    outcome: {
      readonly cardId: string | null;
      readonly commentId: string | null;
      readonly error: string | null;
    },
  ) {
    yield* sql`
      INSERT OR IGNORE INTO suite_kanban_applied_ops (
        op_id, suite_id, source_environment_id, card_id, comment_id, error, applied_at
      ) VALUES (
        ${op.opId}, ${input.suiteId}, ${input.sourceEnvironmentId}, ${outcome.cardId},
        ${outcome.commentId}, ${outcome.error}, ${yield* nowIso}
      )
    `;
  });

  const pruneApplied = Effect.fnUntraced(function* () {
    yield* sql`
      DELETE FROM suite_kanban_applied_ops
      WHERE suite_id = ${input.suiteId}
        AND op_id NOT IN (
          SELECT op_id FROM suite_kanban_applied_ops
          WHERE suite_id = ${input.suiteId}
          ORDER BY applied_at DESC, rowid DESC
          LIMIT ${APPLIED_OPS_KEPT}
        )
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("pruning applied Kanban changes failed", { cause }),
      ),
    );
  });

  const classify = <A>(
    effect: Effect.Effect<A, SuiteKanban.SuiteKanbanError>,
    idsOf: (value: A) => { readonly cardId: string; readonly commentId: string | null },
    op: KanbanSyncOp,
  ) =>
    effect.pipe(
      Effect.map((value) => ({ tag: "applied" as const, ...idsOf(value) })),
      Effect.catchTags({
        SuiteInputError: (error) =>
          Effect.succeed({ tag: "permanent" as const, reason: error.reason }),
        SuiteNotFoundError: () =>
          Effect.succeed({ tag: "permanent" as const, reason: SUITE_MISSING }),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("applying a Kanban change from a linked environment will be retried", {
          opId: op.opId,
          kind: op.kind,
          cause,
        }).pipe(Effect.as({ tag: "retryable" as const })),
      ),
    );

  for (const op of input.ops) {
    // A standby copy must not judge a Suite missing, archived or memberless from its stale rows:
    // without the lease the whole batch is retryable, with no ack and nothing recorded.
    const owned = yield* controlPlane.isOwnedHere(suiteScopeId(input.suiteId)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "checking the Suite lease for a Kanban change failed; stopping this batch",
          {
            opId: op.opId,
            cause,
          },
        ).pipe(Effect.as(false)),
      ),
    );
    if (!owned) break;
    const lookup = yield* sql<AppliedOpRow>`
      SELECT suite_id AS "suiteId", source_environment_id AS "sourceEnvironmentId",
             card_id AS "cardId", comment_id AS "commentId", error
      FROM suite_kanban_applied_ops
      WHERE op_id = ${op.opId}
    `.pipe(
      Effect.map((rows) => ({ tag: "ok" as const, row: rows[0] ?? null })),
      Effect.catchCause((cause) =>
        Effect.logWarning("reading an applied Kanban change failed; stopping this batch", {
          opId: op.opId,
          cause,
        }).pipe(Effect.as({ tag: "stop" as const })),
      ),
    );
    if (lookup.tag === "stop") break;
    if (lookup.row !== null) {
      if (
        lookup.row.suiteId !== input.suiteId ||
        lookup.row.sourceEnvironmentId !== input.sourceEnvironmentId
      ) {
        pending.push({ opId: op.opId, failed: OP_ID_REUSED, cardId: null, commentId: null });
      } else if (lookup.row.error !== null) {
        pending.push({ opId: op.opId, failed: lookup.row.error, cardId: null, commentId: null });
      } else {
        pending.push({ opId: op.opId, cardId: lookup.row.cardId, commentId: lookup.row.commentId });
      }
      continue;
    }

    const suiteOutcome = yield* suites.get(input.suiteId).pipe(
      Effect.map((suite) => ({ tag: "ok" as const, suite })),
      Effect.catchTags({
        SuiteNotFoundError: () => Effect.succeed({ tag: "missing" as const }),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("reading a Suite for a Kanban change failed; stopping this batch", {
          opId: op.opId,
          cause,
        }).pipe(Effect.as({ tag: "stop" as const })),
      ),
    );
    if (suiteOutcome.tag === "stop") break;

    const permanent = Effect.fnUntraced(function* (reason: string) {
      const recorded = yield* sql
        .withTransaction(
          insertApplied(op, { cardId: op.cardId, commentId: op.commentId ?? null, error: reason }),
        )
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a refused Kanban change failed; stopping this batch", {
              opId: op.opId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      if (!recorded) return false;
      yield* pruneApplied();
      pending.push({ opId: op.opId, failed: reason, cardId: null, commentId: null });
      return true;
    });

    if (suiteOutcome.tag === "missing") {
      if (!(yield* permanent(SUITE_MISSING))) break;
      continue;
    }
    if (suiteOutcome.suite.archivedAt !== null) {
      if (!(yield* permanent(SUITE_ARCHIVED))) break;
      continue;
    }
    const opThreadId = op.threadId;
    if (
      opThreadId === null ||
      !suiteOutcome.suite.members.some(
        (member) =>
          member.environmentId === input.sourceEnvironmentId && member.threadId === opThreadId,
      )
    ) {
      if (!(yield* permanent(NOT_A_MEMBER))) break;
      continue;
    }

    const shapeFailure = shapeFailureOf(op);
    if (shapeFailure !== null) {
      if (!(yield* permanent(shapeFailure))) break;
      continue;
    }

    const actor: SuiteKanban.KanbanActor = { role: "member", threadId: ThreadId.make(opThreadId) };
    const serviceIds: Effect.Effect<
      { readonly cardId: string; readonly commentId: string | null },
      SuiteKanban.SuiteKanbanError
    > =
      op.kind === "card.create"
        ? kanban
            .createCard({
              suiteId: input.suiteId,
              id: op.cardId,
              title: op.title ?? "",
              ...(op.description === undefined ? {} : { description: op.description }),
              ...(op.status === undefined ? {} : { status: op.status as KanbanCardStatusType }),
              actor,
            })
            .pipe(Effect.map((card) => ({ cardId: card.id, commentId: null })))
        : op.kind === "card.update"
          ? kanban
              .updateCard({
                suiteId: input.suiteId,
                card: op.cardId,
                ...(op.title === undefined ? {} : { title: op.title }),
                ...(op.description === undefined ? {} : { description: op.description }),
                ...(op.status === undefined ? {} : { status: op.status as KanbanCardStatusType }),
                ...(op.position === undefined ? {} : { position: op.position }),
                ...(op.archived === undefined ? {} : { archived: op.archived }),
                actor,
              })
              .pipe(Effect.map((card) => ({ cardId: card.id, commentId: null })))
          : op.kind === "comment.add"
            ? kanban
                .addComment({
                  suiteId: input.suiteId,
                  card: op.cardId,
                  ...(op.commentId === undefined ? {} : { id: op.commentId }),
                  body: op.body ?? "",
                  actor,
                })
                .pipe(Effect.map((comment) => ({ cardId: comment.cardId, commentId: comment.id })))
            : kanban
                .setArtifactLink({
                  suiteId: input.suiteId,
                  card: op.cardId,
                  artifact: (op.artifact ?? "") as SuiteArtifactName,
                  linked: op.kind === "artifact.link",
                  actor,
                })
                .pipe(Effect.map((card) => ({ cardId: card.id, commentId: null })));
    // The service runs its own transaction, which nests here as a savepoint: a permanent refusal
    // rolls that savepoint back and the outer transaction still records it, while a failed record
    // insert rolls the whole op back so a re-delivery applies it exactly once.
    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const classified = yield* classify(serviceIds, (ids) => ids, op);
          if (classified.tag === "applied") {
            yield* insertApplied(op, {
              cardId: classified.cardId,
              commentId: classified.commentId,
              error: null,
            });
          } else if (classified.tag === "permanent") {
            yield* insertApplied(op, {
              cardId: op.cardId,
              commentId: op.commentId ?? null,
              error: classified.reason,
            });
          }
          return classified;
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording an applied Kanban change failed; stopping this batch", {
            opId: op.opId,
            cause,
          }).pipe(Effect.as({ tag: "stop" as const })),
        ),
      );

    if (outcome.tag === "stop" || outcome.tag === "retryable") break;
    yield* pruneApplied();
    if (outcome.tag === "permanent") {
      pending.push({ opId: op.opId, failed: outcome.reason, cardId: null, commentId: null });
      continue;
    }
    pending.push({ opId: op.opId, cardId: outcome.cardId, commentId: outcome.commentId });
  }

  return yield* buildAcks();
});
