/** The Suite kanban board: cards in four lanes, their comments, and their artifact links. */
import {
  KANBAN_CARD_STATUSES,
  KANBAN_COMMENT_MAX_LENGTH,
  KANBAN_DESCRIPTION_MAX_LENGTH,
  KANBAN_TITLE_MAX_LENGTH,
  KanbanAuthorRole,
  KanbanCardStatus,
  KanbanClientId,
  type KanbanAuthorRole as KanbanAuthorRoleType,
  type KanbanCard,
  type KanbanCardStatus as KanbanCardStatusType,
  type KanbanCardSummary,
  type KanbanComment,
  type SuiteId,
  type SuiteKanbanAddCommentInput,
  type SuiteKanbanCreateCardInput,
  type SuiteKanbanListInput,
  type SuiteKanbanReadCardInput,
  type SuiteKanbanSetArtifactLinkInput,
  type SuiteKanbanUpdateCardInput,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import { formatKanbanCardKey } from "@kcode/shared/suiteKanban";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as KanbanStore from "./KanbanStore.ts";

export type SuiteKanbanError =
  | SuiteService.SuiteInputError
  | SuiteService.SuiteNotFoundError
  | SuiteService.SuiteReadOnlyError
  | SuiteService.SuiteStoreError;

export interface KanbanActor {
  readonly role: KanbanAuthorRoleType;
  readonly threadId: ThreadId | null;
}

export class SuiteKanban extends Context.Service<
  SuiteKanban,
  {
    readonly listCards: (
      input: SuiteKanbanListInput,
    ) => Effect.Effect<
      { readonly cards: ReadonlyArray<KanbanCardSummary>; readonly total: number },
      SuiteKanbanError
    >;
    readonly readCard: (
      input: SuiteKanbanReadCardInput,
    ) => Effect.Effect<KanbanCard, SuiteKanbanError>;
    readonly createCard: (
      input: SuiteKanbanCreateCardInput & { readonly actor: KanbanActor },
    ) => Effect.Effect<KanbanCard, SuiteKanbanError>;
    readonly updateCard: (
      input: SuiteKanbanUpdateCardInput & { readonly actor: KanbanActor },
    ) => Effect.Effect<KanbanCard, SuiteKanbanError>;
    readonly addComment: (
      input: SuiteKanbanAddCommentInput & { readonly actor: KanbanActor },
    ) => Effect.Effect<KanbanComment, SuiteKanbanError>;
    readonly setArtifactLink: (
      input: SuiteKanbanSetArtifactLinkInput & { readonly actor: KanbanActor },
    ) => Effect.Effect<KanbanCard, SuiteKanbanError>;
  }
>()("kcode/kanban/SuiteKanban") {}

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const isKanbanCardStatus = Schema.is(KanbanCardStatus);
const isKanbanAuthorRole = Schema.is(KanbanAuthorRole);
const isKanbanClientId = Schema.is(KanbanClientId);
const isSuiteInputError = Schema.is(SuiteService.SuiteInputError);
const isSuiteNotFoundError = Schema.is(SuiteService.SuiteNotFoundError);
const isSuiteReadOnlyError = Schema.is(SuiteService.SuiteReadOnlyError);
const isSuiteStoreError = Schema.is(SuiteService.SuiteStoreError);

const MAX_LIST_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 500;
const MAX_COMMENT_LIMIT = 500;
const DEFAULT_COMMENT_LIMIT = 200;
const MAX_QUERY_LENGTH = 200;

const isDomainError = (cause: unknown): cause is SuiteKanbanError =>
  isSuiteInputError(cause) ||
  isSuiteNotFoundError(cause) ||
  isSuiteReadOnlyError(cause) ||
  isSuiteStoreError(cause);

const toSummary = (row: KanbanStore.KanbanCardRow): KanbanCardSummary => ({
  id: row.id,
  suiteId: row.suiteId as KanbanCardSummary["suiteId"],
  cardKey: row.cardKey,
  seq: row.seq,
  title: row.title,
  status: isKanbanCardStatus(row.status) ? row.status : "todo",
  position: row.position,
  archivedAt: row.archivedAt,
  commentCount: row.commentCount,
  artifactCount: row.artifactCount,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toComment = (row: KanbanStore.KanbanCommentRow): KanbanComment => ({
  id: row.id,
  cardId: row.cardId,
  body: row.body,
  authorRole: isKanbanAuthorRole(row.authorRole) ? row.authorRole : "user",
  authorThreadId: row.authorThreadId === null ? null : ThreadId.make(row.authorThreadId),
  createdAt: row.createdAt,
});

const clampLimit = (limit: number | undefined, fallback: number, maximum: number): number => {
  const requested = limit ?? fallback;
  if (!Number.isFinite(requested)) return fallback;
  return Math.min(Math.max(0, Math.floor(requested)), maximum);
};

const clampOffset = (offset: number | undefined): number => {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.floor(offset));
};

const escapeLike = (value: string): string =>
  value.replace(/[\\%_]/g, (character) => `\\${character}`);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const suites = yield* SuiteService.SuiteService;

  const storeErrorUnlessDomain =
    (operation: SuiteService.SuiteStoreError["operation"]) =>
    (cause: unknown): SuiteKanbanError =>
      isDomainError(cause) ? cause : new SuiteService.SuiteStoreError({ operation, cause });

  const assertWritable = (suiteId: SuiteId): Effect.Effect<void, SuiteService.SuiteReadOnlyError> =>
    controlPlane.assertWritable(suiteScopeId(suiteId)).pipe(
      Effect.catchTags({
        ControlPlaneError: (error) =>
          Effect.fail(
            new SuiteService.SuiteReadOnlyError({
              suiteId,
              ownerEnvironmentId: error.ownerEnvironmentId ?? null,
              message: `This Suite is active on ${error.ownerEnvironmentId ?? "another machine"}. It is read-only here.`,
            }),
          ),
      }),
    );

  const refresh = suites.refresh.pipe(
    Effect.catchCause((cause) => Effect.logWarning("SuiteKanban.refresh-failed", { cause })),
  );

  const runWrite = <A, E, R>(suiteId: SuiteId, effect: Effect.Effect<A, E, R>) =>
    controlPlane.withGate(
      suiteScopeId(suiteId),
      "shared",
    )(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* assertWritable(suiteId);
          const result = yield* effect;
          yield* KanbanStore.bumpKanbanRevision(suiteId);
          return result;
        }),
      ),
    );

  const inputError = (reason: string) => new SuiteService.SuiteInputError({ reason });

  const validateTitle = (title: string) => {
    const trimmed = title.trim();
    return trimmed === "" || trimmed.length > KANBAN_TITLE_MAX_LENGTH
      ? Effect.fail(
          inputError(`A Kanban card needs a title of 1-${KANBAN_TITLE_MAX_LENGTH} characters.`),
        )
      : Effect.succeed(trimmed);
  };

  const validateDescription = (description: string) =>
    description.length > KANBAN_DESCRIPTION_MAX_LENGTH
      ? Effect.fail(
          inputError(
            `A Kanban card description can hold at most ${KANBAN_DESCRIPTION_MAX_LENGTH} characters.`,
          ),
        )
      : Effect.succeed(description);

  const validateStatus = (status: KanbanCardStatusType) =>
    isKanbanCardStatus(status)
      ? Effect.succeed(status)
      : Effect.fail(
          inputError(`A Kanban card status needs to be one of ${KANBAN_CARD_STATUSES.join(", ")}.`),
        );

  const validateActor = (actor: KanbanActor) =>
    isKanbanAuthorRole(actor.role)
      ? Effect.succeed(actor)
      : Effect.fail(inputError("A Kanban actor needs a known role."));

  const validateClientId = (id: string | undefined) =>
    id === undefined || isKanbanClientId(id)
      ? Effect.succeed(id)
      : Effect.fail(inputError("A client id needs to be a UUID."));

  const findCardOrFail = Effect.fnUntraced(function* (suiteId: SuiteId, ref: string) {
    const trimmed = ref.trim();
    const card = yield* KanbanStore.findCardByRef(suiteId, trimmed);
    if (card === null) {
      return yield* inputError(`No Kanban card "${trimmed}" in this Suite.`);
    }
    return card;
  });

  const assembleCard = Effect.fnUntraced(function* (
    row: KanbanStore.KanbanCardRow,
    commentLimit: number,
    commentOffset: number,
  ) {
    const comments = yield* KanbanStore.listComments({
      suiteId: row.suiteId as SuiteId,
      cardId: row.id,
      limit: commentLimit,
      offset: commentOffset,
    });
    const artifacts = yield* KanbanStore.listArtifactNames(row.suiteId as SuiteId, row.id);
    return {
      ...toSummary(row),
      description: row.description,
      artifacts,
      comments: comments.map(toComment),
      commentOffset,
    } satisfies KanbanCard;
  });

  const readAssembledById = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    id: string,
    commentLimit: number,
    commentOffset: number,
  ) {
    const row = yield* KanbanStore.findCardByRef(suiteId, id);
    if (row === null) {
      return yield* inputError(`No Kanban card "${id}" in this Suite.`);
    }
    return yield* assembleCard(row, commentLimit, commentOffset);
  });

  const renumberLane = Effect.fnUntraced(function* (orderedIds: ReadonlyArray<string>) {
    yield* Effect.forEach(
      orderedIds,
      (id, index) => KanbanStore.setCardPosition({ id, position: index }),
      { concurrency: 1, discard: true },
    );
  });

  const listCards = Effect.fn("SuiteKanban.listCards")(function* (input: SuiteKanbanListInput) {
    const query = input.query?.trim() ?? "";
    if (query.length > MAX_QUERY_LENGTH) {
      return yield* inputError(`A Kanban search can hold at most ${MAX_QUERY_LENGTH} characters.`);
    }
    const artifact = input.artifact?.trim();
    const result = yield* KanbanStore.listCards({
      suiteId: input.suiteId,
      status: input.status,
      queryPattern: query === "" ? undefined : `%${escapeLike(query)}%`,
      artifact: artifact === undefined || artifact === "" ? undefined : artifact,
      includeArchived: input.includeArchived === true,
      limit: clampLimit(input.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT),
      offset: clampOffset(input.offset),
    }).pipe(Effect.mapError(storeErrorUnlessDomain("list")));
    return { cards: result.rows.map(toSummary), total: result.total };
  });

  const readCard = Effect.fn("SuiteKanban.readCard")(
    function* (input: SuiteKanbanReadCardInput) {
      const card = yield* findCardOrFail(input.suiteId, input.card);
      return yield* assembleCard(
        card,
        clampLimit(input.commentLimit, DEFAULT_COMMENT_LIMIT, MAX_COMMENT_LIMIT),
        clampOffset(input.commentOffset),
      );
    },
    Effect.mapError(storeErrorUnlessDomain("read")),
  );

  const createCard = Effect.fn("SuiteKanban.createCard")(function* (
    input: SuiteKanbanCreateCardInput & { readonly actor: KanbanActor },
  ) {
    const title = yield* validateTitle(input.title);
    const description = yield* validateDescription(input.description ?? "");
    const status = yield* validateStatus(input.status ?? "todo");
    const actor = yield* validateActor(input.actor);
    yield* validateClientId(input.id);

    const created = yield* runWrite(
      input.suiteId,
      Effect.gen(function* () {
        if (input.id !== undefined) {
          const existing = yield* KanbanStore.findCardById(input.id);
          if (existing !== null) {
            if (existing.suiteId !== input.suiteId) {
              return yield* inputError(
                `A Kanban card with id "${input.id}" already exists in another Suite.`,
              );
            }
            return yield* assembleCard(existing, DEFAULT_COMMENT_LIMIT, 0);
          }
        }
        yield* KanbanStore.ensureKanbanPrefix(input.suiteId);
        const allocated = yield* KanbanStore.allocateCardSeq(input.suiteId);
        if (allocated === null) {
          return yield* new SuiteService.SuiteNotFoundError({ suiteId: input.suiteId });
        }
        const maxPosition = yield* KanbanStore.readMaxLanePosition(input.suiteId, status);
        const now = yield* nowIso;
        const id = input.id ?? (yield* randomUuidV4);
        yield* KanbanStore.insertCard({
          id,
          suiteId: input.suiteId,
          cardKey: formatKanbanCardKey(allocated.prefix, allocated.seq),
          seq: allocated.seq,
          title,
          description,
          status,
          position: (maxPosition ?? -1) + 1,
          createdByThreadId: actor.threadId,
          now,
        });
        return yield* readAssembledById(input.suiteId, id, DEFAULT_COMMENT_LIMIT, 0);
      }),
    ).pipe(Effect.mapError(storeErrorUnlessDomain("create")));
    yield* refresh;
    return created;
  });

  const updateCard = Effect.fn("SuiteKanban.updateCard")(function* (
    input: SuiteKanbanUpdateCardInput & { readonly actor: KanbanActor },
  ) {
    const actor = yield* validateActor(input.actor);
    const title = input.title === undefined ? undefined : yield* validateTitle(input.title);
    const description =
      input.description === undefined ? undefined : yield* validateDescription(input.description);
    const status = input.status === undefined ? undefined : yield* validateStatus(input.status);
    if (input.position !== undefined && (!Number.isInteger(input.position) || input.position < 0)) {
      return yield* inputError("A Kanban card position needs to be a whole number of 0 or more.");
    }

    const updated = yield* runWrite(
      input.suiteId,
      Effect.gen(function* () {
        const card = yield* findCardOrFail(input.suiteId, input.card);
        const now = yield* nowIso;
        const nextStatus = status ?? (isKanbanCardStatus(card.status) ? card.status : "todo");
        const wasArchived = card.archivedAt !== null;
        const archivedAfter = input.archived === undefined ? wasArchived : input.archived;
        const archivedAt =
          input.archived === undefined ? card.archivedAt : input.archived ? now : null;
        const restoring = wasArchived && input.archived === false;
        const sameStatusNoPosition =
          status !== undefined && nextStatus === card.status && input.position === undefined;
        const moving =
          restoring ||
          ((input.status !== undefined || input.position !== undefined) && !sameStatusNoPosition);

        if (moving && !archivedAfter) {
          const laneIds = (yield* KanbanStore.listLaneCardIds(input.suiteId, nextStatus)).filter(
            (id) => id !== card.id,
          );
          const index = Math.min(Math.max(0, input.position ?? laneIds.length), laneIds.length);
          laneIds.splice(index, 0, card.id);
          yield* renumberLane(laneIds);
          if (nextStatus !== card.status && !wasArchived) {
            const oldLaneIds = (yield* KanbanStore.listLaneCardIds(
              input.suiteId,
              card.status,
            )).filter((id) => id !== card.id);
            yield* renumberLane(oldLaneIds);
          }
        } else if (archivedAfter && !wasArchived) {
          const oldLaneIds = (yield* KanbanStore.listLaneCardIds(
            input.suiteId,
            card.status,
          )).filter((id) => id !== card.id);
          yield* renumberLane(oldLaneIds);
        }

        yield* KanbanStore.updateCard({
          id: card.id,
          title: title ?? card.title,
          description: description ?? card.description,
          status: nextStatus,
          archivedAt,
          now,
          updatedByThreadId: actor.threadId,
        });
        return yield* readAssembledById(input.suiteId, card.id, DEFAULT_COMMENT_LIMIT, 0);
      }),
    ).pipe(Effect.mapError(storeErrorUnlessDomain("update")));
    yield* refresh;
    return updated;
  });

  const addComment = Effect.fn("SuiteKanban.addComment")(function* (
    input: SuiteKanbanAddCommentInput & { readonly actor: KanbanActor },
  ) {
    const actor = yield* validateActor(input.actor);
    if (input.body.trim() === "" || input.body.length > KANBAN_COMMENT_MAX_LENGTH) {
      return yield* inputError(`A comment needs 1-${KANBAN_COMMENT_MAX_LENGTH} characters.`);
    }
    yield* validateClientId(input.id);

    const comment = yield* runWrite(
      input.suiteId,
      Effect.gen(function* () {
        const card = yield* findCardOrFail(input.suiteId, input.card);
        if (input.id !== undefined) {
          const existing = yield* KanbanStore.findCommentById(input.id);
          if (existing !== null) {
            if (existing.suiteId !== input.suiteId) {
              return yield* inputError(
                `A Kanban comment with id "${input.id}" already exists in another Suite.`,
              );
            }
            if (existing.cardId !== card.id) {
              return yield* inputError(
                `A Kanban comment with id "${input.id}" already belongs to another card.`,
              );
            }
            return toComment(existing);
          }
        }
        const now = yield* nowIso;
        const id = input.id ?? (yield* randomUuidV4);
        yield* KanbanStore.insertComment({
          id,
          suiteId: input.suiteId,
          cardId: card.id,
          body: input.body,
          authorRole: actor.role,
          authorThreadId: actor.threadId,
          now,
        });
        yield* KanbanStore.touchCard({ id: card.id, now });
        return {
          id,
          cardId: card.id,
          body: input.body,
          authorRole: actor.role,
          authorThreadId: actor.threadId,
          createdAt: now,
        } satisfies KanbanComment;
      }),
    ).pipe(Effect.mapError(storeErrorUnlessDomain("update")));
    yield* refresh;
    return comment;
  });

  const setArtifactLink = Effect.fn("SuiteKanban.setArtifactLink")(function* (
    input: SuiteKanbanSetArtifactLinkInput & { readonly actor: KanbanActor },
  ) {
    const actor = yield* validateActor(input.actor);
    const artifact = input.artifact.trim();

    const linked = yield* runWrite(
      input.suiteId,
      Effect.gen(function* () {
        const card = yield* findCardOrFail(input.suiteId, input.card);
        let changed: boolean;
        if (input.linked) {
          const exists = yield* KanbanStore.artifactExists(input.suiteId, artifact);
          if (!exists) {
            return yield* inputError(`No artifact named "${artifact}".`);
          }
          changed = yield* KanbanStore.insertArtifactLink({
            suiteId: input.suiteId,
            cardId: card.id,
            artifactName: artifact,
            now: yield* nowIso,
            createdByThreadId: actor.threadId,
          });
        } else {
          changed = yield* KanbanStore.deleteArtifactLink({
            suiteId: input.suiteId,
            cardId: card.id,
            artifactName: artifact,
          });
        }
        if (changed) {
          yield* KanbanStore.touchCard({ id: card.id, now: yield* nowIso });
        }
        return yield* readAssembledById(input.suiteId, card.id, DEFAULT_COMMENT_LIMIT, 0);
      }),
    ).pipe(Effect.mapError(storeErrorUnlessDomain("update")));
    yield* refresh;
    return linked;
  });

  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);

  return SuiteKanban.of({
    listCards: Effect.fnUntraced(function* (input: SuiteKanbanListInput) {
      return yield* withSql(listCards(input));
    }),
    readCard: Effect.fnUntraced(function* (input: SuiteKanbanReadCardInput) {
      return yield* withSql(readCard(input));
    }),
    createCard: Effect.fnUntraced(function* (
      input: SuiteKanbanCreateCardInput & { readonly actor: KanbanActor },
    ) {
      return yield* withSql(createCard(input));
    }),
    updateCard: Effect.fnUntraced(function* (
      input: SuiteKanbanUpdateCardInput & { readonly actor: KanbanActor },
    ) {
      return yield* withSql(updateCard(input));
    }),
    addComment: Effect.fnUntraced(function* (
      input: SuiteKanbanAddCommentInput & { readonly actor: KanbanActor },
    ) {
      return yield* withSql(addComment(input));
    }),
    setArtifactLink: Effect.fnUntraced(function* (
      input: SuiteKanbanSetArtifactLinkInput & { readonly actor: KanbanActor },
    ) {
      return yield* withSql(setArtifactLink(input));
    }),
  });
});

export const layer = Layer.effect(SuiteKanban, make);
