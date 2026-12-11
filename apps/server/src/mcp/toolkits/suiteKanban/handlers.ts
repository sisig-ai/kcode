import { OrchestratorMcpFailure, type KanbanCardSummary } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as SuiteKanban from "../../../kanban/SuiteKanban.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteFailure } from "../suite/access.ts";
import {
  kanbanStoreOfCaller,
  MISSING_SUITE_REF,
  type KanbanCaller,
  type KanbanSuiteRef,
} from "./store.ts";
import {
  SuiteKanbanToolkit,
  type SuiteKanbanCommentInput,
  type SuiteKanbanLinkInput,
  type SuiteKanbanListInput,
  type SuiteKanbanListResult,
  type SuiteKanbanReadInput,
  type SuiteKanbanUpsertInput,
} from "./tools.ts";

const clampLimit = (value: number | undefined, fallback: number, maximum: number): number => {
  const requested = value ?? fallback;
  if (!Number.isFinite(requested)) return fallback;
  return Math.min(Math.max(0, Math.floor(requested)), maximum);
};

const clampOffset = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.floor(value));

const summaryOf = (card: KanbanCardSummary) => ({
  id: card.id,
  cardKey: card.cardKey,
  title: card.title,
  status: card.status,
  archived: card.archivedAt !== null,
  commentCount: card.commentCount,
  artifactCount: card.artifactCount,
  updatedAt: card.updatedAt,
});

const tagged = (card: KanbanCardSummary, suite: KanbanSuiteRef) => ({
  ...summaryOf(card),
  suiteId: suite.id,
  suiteSlug: suite.slug,
  suiteTitle: suite.title,
});

/** The one Suite a single-Suite tool works on; the all-Suites list never reaches here. */
const suiteOf = (caller: KanbanCaller) =>
  caller.suite === null ? Effect.fail(MISSING_SUITE_REF) : Effect.succeed(caller.suite);

export const layer = McpToolAccess.toLayer(SuiteKanbanToolkit, {
  suite_kanban_list: McpToolAccess.readsAsCallerOrExternal((input: SuiteKanbanListInput) =>
    Effect.gen(function* () {
      const kanban = yield* SuiteKanban.SuiteKanban;
      const caller = yield* kanbanStoreOfCaller(input.suite, { allowAllSuites: true });
      const limit = clampLimit(input.limit, 50, 200);
      const offset = clampOffset(input.offset);
      const filters = {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
        ...(input.includeArchived === undefined ? {} : { includeArchived: input.includeArchived }),
      };

      if (caller.mirror !== undefined) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const result = yield* mirrors.kanban
          .list({
            home: caller.mirror,
            threadId: caller.actor.threadId,
            ...filters,
            limit,
            offset,
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          cards: result.cards.map((card) => ({
            id: card.id,
            cardKey: card.cardKey,
            title: card.title,
            status: card.status,
            archived: card.archivedAt !== null,
            commentCount: card.commentCount,
            artifactCount: card.artifactCount,
            updatedAt: card.updatedAt,
            ...(card.pending === true ? { pending: true } : {}),
          })),
          total: result.total,
          ...(result.note === undefined ? {} : { note: result.note }),
        } satisfies SuiteKanbanListResult;
      }

      if (caller.allSuites) {
        const suites = yield* SuiteService.SuiteService;
        const listed = yield* suites.list.pipe(Effect.mapError(suiteFailure));
        const cards: Array<SuiteKanbanListResult["cards"][number]> = [];
        let total = 0;
        for (const suite of listed.filter((candidate) => candidate.archivedAt === null)) {
          const result = yield* kanban
            .listCards({
              ...filters,
              suiteId: suite.id,
              limit: Math.min(500, offset + limit),
              offset: 0,
            })
            .pipe(Effect.mapError(suiteFailure));
          total += result.total;
          cards.push(
            ...result.cards.map((card) =>
              tagged(card, { id: suite.id, slug: suite.slug, title: suite.title }),
            ),
          );
        }
        cards.sort((left, right) =>
          left.updatedAt === right.updatedAt
            ? (left.cardKey ?? "").localeCompare(right.cardKey ?? "")
            : right.updatedAt.localeCompare(left.updatedAt),
        );
        return {
          cards: cards.slice(offset, offset + limit),
          total,
        } satisfies SuiteKanbanListResult;
      }

      const suite = yield* suiteOf(caller);
      const result = yield* kanban
        .listCards({ ...filters, suiteId: suite.id, limit, offset })
        .pipe(Effect.mapError(suiteFailure));
      // Maestro and outside clients name the Suite, so their cards carry its tags.
      const tag = caller.actor.role === "maestro" || caller.actor.role === "external";
      return {
        cards: tag ? result.cards.map((card) => tagged(card, suite)) : result.cards.map(summaryOf),
        total: result.total,
      } satisfies SuiteKanbanListResult;
    }),
  ),
  suite_kanban_read: McpToolAccess.readsAsCallerOrExternal((input: SuiteKanbanReadInput) =>
    Effect.gen(function* () {
      const kanban = yield* SuiteKanban.SuiteKanban;
      const caller = yield* kanbanStoreOfCaller(input.suite);
      const suite = yield* suiteOf(caller);
      if (caller.mirror !== undefined) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const mirrored = yield* mirrors.kanban
          .read({
            home: caller.mirror,
            threadId: caller.actor.threadId,
            card: input.card,
            commentLimit: clampLimit(input.commentLimit, 50, 200),
            commentOffset: clampOffset(input.commentOffset),
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          id: mirrored.id,
          cardKey: mirrored.cardKey,
          ...(mirrored.pending === true ? { pending: true } : {}),
          ...(mirrored.note === undefined ? {} : { note: mirrored.note }),
          title: mirrored.title,
          description: mirrored.description,
          status: mirrored.status,
          archived: mirrored.archivedAt !== null,
          position: mirrored.position,
          artifacts: [...mirrored.artifacts],
          comments: mirrored.comments.map((entry) => ({
            id: entry.id,
            body: entry.body,
            authorRole: entry.authorRole,
            authorThreadId: entry.authorThreadId,
            createdAt: entry.createdAt,
          })),
          commentCount: mirrored.commentCount,
          commentOffset: mirrored.commentOffset,
          createdAt: mirrored.createdAt,
          updatedAt: mirrored.updatedAt,
        };
      }
      const card = yield* kanban
        .readCard({
          suiteId: suite.id,
          card: input.card,
          commentLimit: clampLimit(input.commentLimit, 50, 200),
          commentOffset: clampOffset(input.commentOffset),
        })
        .pipe(Effect.mapError(suiteFailure));
      return {
        id: card.id,
        cardKey: card.cardKey,
        title: card.title,
        description: card.description,
        status: card.status,
        archived: card.archivedAt !== null,
        position: card.position,
        artifacts: [...card.artifacts],
        comments: card.comments.map((comment) => ({
          id: comment.id,
          body: comment.body,
          authorRole: comment.authorRole,
          authorThreadId: comment.authorThreadId,
          createdAt: comment.createdAt,
        })),
        commentCount: card.commentCount,
        commentOffset: card.commentOffset,
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
      };
    }),
  ),
  suite_kanban_upsert: McpToolAccess.actsAsCallerOrExternal((input: SuiteKanbanUpsertInput) =>
    Effect.gen(function* () {
      const kanban = yield* SuiteKanban.SuiteKanban;
      const caller = yield* kanbanStoreOfCaller(input.suite);
      const suite = yield* suiteOf(caller);

      if (caller.mirror !== undefined) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const mirrored = yield* mirrors.kanban
          .upsert({
            home: caller.mirror,
            threadId: caller.actor.threadId,
            ...(input.card === undefined ? {} : { card: input.card }),
            ...(input.id === undefined ? {} : { id: input.id }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.status === undefined ? {} : { status: input.status }),
            ...(input.position === undefined ? {} : { position: input.position }),
            ...(input.archived === undefined ? {} : { archived: input.archived }),
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          id: mirrored.id,
          cardKey: mirrored.cardKey,
          created: mirrored.created,
          title: mirrored.title,
          status: mirrored.status,
          archived: mirrored.archived,
          updatedAt: mirrored.updatedAt,
          ...(mirrored.pending === true ? { pending: true } : {}),
          ...(mirrored.note === undefined ? {} : { note: mirrored.note }),
        };
      }

      if (input.card !== undefined) {
        const updated = yield* kanban
          .updateCard({
            suiteId: suite.id,
            card: input.card,
            actor: caller.actor,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.status === undefined ? {} : { status: input.status }),
            ...(input.position === undefined ? {} : { position: input.position }),
            ...(input.archived === undefined ? {} : { archived: input.archived }),
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          id: updated.id,
          cardKey: updated.cardKey,
          created: false,
          title: updated.title,
          status: updated.status,
          archived: updated.archivedAt !== null,
          updatedAt: updated.updatedAt,
        };
      }

      if (input.title === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Pass title to create a card, or card to update one.",
        });
      }

      // A retried create with the same client id returns the card it already made.
      if (input.id !== undefined) {
        const existing = yield* kanban.readCard({ suiteId: suite.id, card: input.id }).pipe(
          Effect.catchTags({
            SuiteInputError: () => Effect.succeed(null),
          }),
          Effect.mapError(suiteFailure),
        );
        if (existing !== null) {
          return {
            id: existing.id,
            cardKey: existing.cardKey,
            created: false,
            title: existing.title,
            status: existing.status,
            archived: existing.archivedAt !== null,
            updatedAt: existing.updatedAt,
          };
        }
      }

      const created = yield* kanban
        .createCard({
          suiteId: suite.id,
          title: input.title,
          actor: caller.actor,
          ...(input.id === undefined ? {} : { id: input.id }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.status === undefined ? {} : { status: input.status }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return {
        id: created.id,
        cardKey: created.cardKey,
        created: true,
        title: created.title,
        status: created.status,
        archived: created.archivedAt !== null,
        updatedAt: created.updatedAt,
      };
    }),
  ),
  suite_kanban_comment: McpToolAccess.actsAsCallerOrExternal((input: SuiteKanbanCommentInput) =>
    Effect.gen(function* () {
      const kanban = yield* SuiteKanban.SuiteKanban;
      const caller = yield* kanbanStoreOfCaller(input.suite);
      const suite = yield* suiteOf(caller);
      if (caller.mirror !== undefined) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const mirrored = yield* mirrors.kanban
          .comment({
            home: caller.mirror,
            threadId: caller.actor.threadId,
            card: input.card,
            body: input.body,
            ...(input.id === undefined ? {} : { id: input.id }),
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          id: mirrored.id,
          cardKey: mirrored.cardKey,
          createdAt: mirrored.createdAt,
          authorRole: mirrored.authorRole,
          ...(mirrored.pending === true ? { pending: true } : {}),
          ...(mirrored.note === undefined ? {} : { note: mirrored.note }),
        };
      }
      const card = yield* kanban
        .readCard({ suiteId: suite.id, card: input.card })
        .pipe(Effect.mapError(suiteFailure));
      const comment = yield* kanban
        .addComment({
          suiteId: suite.id,
          card: input.card,
          body: input.body,
          actor: caller.actor,
          ...(input.id === undefined ? {} : { id: input.id }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return {
        id: comment.id,
        cardKey: card.cardKey,
        createdAt: comment.createdAt,
        authorRole: comment.authorRole,
      };
    }),
  ),
  suite_kanban_link: McpToolAccess.actsAsCallerOrExternal((input: SuiteKanbanLinkInput) =>
    Effect.gen(function* () {
      const kanban = yield* SuiteKanban.SuiteKanban;
      const caller = yield* kanbanStoreOfCaller(input.suite);
      const suite = yield* suiteOf(caller);
      if (caller.mirror !== undefined) {
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const mirrored = yield* mirrors.kanban
          .link({
            home: caller.mirror,
            threadId: caller.actor.threadId,
            card: input.card,
            artifact: input.artifact,
            linked: input.action === "link",
          })
          .pipe(Effect.mapError(suiteFailure));
        return {
          cardKey: mirrored.cardKey,
          artifacts: [...mirrored.artifacts],
          ...(mirrored.pending === true ? { pending: true } : {}),
          ...(mirrored.note === undefined ? {} : { note: mirrored.note }),
        };
      }
      const card = yield* kanban
        .setArtifactLink({
          suiteId: suite.id,
          card: input.card,
          artifact: input.artifact,
          linked: input.action === "link",
          actor: caller.actor,
        })
        .pipe(Effect.mapError(suiteFailure));
      return { cardKey: card.cardKey, artifacts: [...card.artifacts] };
    }),
  ),
});
