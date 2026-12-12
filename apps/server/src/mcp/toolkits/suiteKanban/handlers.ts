import { OrchestratorMcpFailure, type KanbanCardSummary } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import type { MirrorKanbanCard } from "../../../kanban/KanbanMirror.ts";
import * as SuiteKanban from "../../../kanban/SuiteKanban.ts";
import { fuseHits, mirrorSemanticHits, type SemanticHit } from "../../../search/suiteSearch.ts";
import {
  homeKanbanSearch,
  KANBAN_SEARCH_COMMENT_CAP,
  KANBAN_SEARCH_READ_CAP,
  rankKanbanCards,
  rowsOf,
  type KanbanSearchDoc,
  type KanbanSearchRow,
} from "../../../search/suiteKanbanSearch.ts";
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
  type SuiteKanbanSearchInput,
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
  suite_kanban_search: McpToolAccess.readsAsCallerOrExternal((input: SuiteKanbanSearchInput) =>
    Effect.gen(function* () {
      const caller = yield* kanbanStoreOfCaller(input.suite, { allowAllSuites: true });
      const limit = clampLimit(input.limit, 20, 50) || 20;

      if (caller.mirror !== undefined) {
        // The mirror has no SQL search: page across every listed card and all of its
        // comments, score each page's head, description-chunk and comment passages, and
        // retain only that page's top lexical and semantic candidates. Every card is
        // scored before the limit applies; retention stays bounded per page.
        const mirrors = yield* SuiteMirror.SuiteMirror;
        const docs: Array<KanbanSearchDoc> = [];
        const lexicalEntries: Array<{
          readonly id: string;
          readonly score: number;
          readonly updatedAt: string;
          readonly cardKey: string | null;
        }> = [];
        const semanticById = new Map<string, SemanticHit>();
        const pendingById = new Map<string, boolean>();
        let offset = 0;
        let total = Number.POSITIVE_INFINITY;
        while (offset < total) {
          const listed = yield* mirrors.kanban
            .list({
              home: caller.mirror,
              threadId: caller.actor.threadId,
              includeArchived: false,
              limit: KANBAN_SEARCH_READ_CAP,
              offset,
            })
            .pipe(Effect.mapError(suiteFailure));
          total = listed.total;
          if (listed.cards.length === 0) break;
          const pageDocs: Array<KanbanSearchDoc> = [];
          const pagePassages: Array<{
            readonly id: string;
            readonly text: string;
            readonly offset: number;
            readonly passageKey: string;
          }> = [];
          for (const summary of listed.cards) {
            const comments: Array<{ readonly id: string; readonly body: string }> = [];
            let card: MirrorKanbanCard | null = null;
            let commentOffset = 0;
            while (true) {
              const view = yield* mirrors.kanban
                .read({
                  home: caller.mirror,
                  threadId: caller.actor.threadId,
                  card: summary.id,
                  commentLimit: KANBAN_SEARCH_COMMENT_CAP,
                  commentOffset,
                })
                .pipe(Effect.mapError(suiteFailure));
              card = view;
              if (view.pending === true) pendingById.set(view.id, true);
              comments.push(
                ...view.comments.map((comment) => ({ id: comment.id, body: comment.body })),
              );
              if (
                view.comments.length === 0 ||
                commentOffset + view.comments.length >= view.commentCount
              ) {
                break;
              }
              commentOffset += view.comments.length;
              yield* Effect.yieldNow;
            }
            if (card === null || card.archivedAt !== null) continue;
            pageDocs.push({
              id: card.id,
              cardKey: card.cardKey,
              title: card.title,
              status: card.status,
              description: card.description,
              updatedAt: card.updatedAt,
              comments,
            });
            if (card.title !== "") {
              pagePassages.push({ id: card.id, text: card.title, offset: 0, passageKey: "head" });
            }
            if (card.description !== "") {
              pagePassages.push({
                id: card.id,
                text: card.description,
                offset: card.title === "" ? 0 : card.title.length + 1,
                passageKey: "chunk:0",
              });
            }
            for (const comment of comments) {
              pagePassages.push({
                id: card.id,
                text: comment.body,
                offset: 0,
                passageKey: `comment:${comment.id}:0`,
              });
            }
            yield* Effect.yieldNow;
          }
          const pageLexical = rankKanbanCards(pageDocs, input.query);
          for (const entry of pageLexical) {
            lexicalEntries.push({
              id: entry.doc.id,
              score: entry.score,
              updatedAt: entry.doc.updatedAt,
              cardKey: entry.doc.cardKey,
            });
          }
          const pageSemantic = yield* mirrorSemanticHits({
            query: input.query,
            passages: pagePassages,
            limit,
          });
          for (const hit of pageSemantic) {
            const current = semanticById.get(hit.id);
            if (current === undefined || hit.score > current.score) semanticById.set(hit.id, hit);
          }
          const pageRetainedIds = new Set([
            ...pageLexical.slice(0, limit).map((entry) => entry.doc.id),
            ...pageSemantic.map((hit) => hit.id),
          ]);
          docs.push(...pageDocs.filter((doc) => pageRetainedIds.has(doc.id)));
          offset += listed.cards.length;
          yield* Effect.yieldNow;
        }
        lexicalEntries.sort(
          (left, right) =>
            right.score - left.score ||
            right.updatedAt.localeCompare(left.updatedAt) ||
            (left.cardKey ?? left.id).localeCompare(right.cardKey ?? right.id),
        );
        const retainedIds = new Set(docs.map((doc) => doc.id));
        const lexicalIds = lexicalEntries
          .filter((entry) => retainedIds.has(entry.id))
          .map((entry) => entry.id);
        const semantic = [...semanticById.values()];
        const fused = fuseHits(lexicalIds, semantic, lexicalIds.length + semantic.length);
        return {
          cards: rowsOf(docs, fused, input.query, semantic, pendingById)
            .slice(0, limit)
            .map((row) => row.hit),
        };
      }

      if (caller.allSuites) {
        const suites = yield* SuiteService.SuiteService;
        const listed = yield* suites.list.pipe(Effect.mapError(suiteFailure));
        const rows: Array<KanbanSearchRow> = [];
        for (const suite of listed.filter((candidate) => candidate.archivedAt === null)) {
          const found = yield* homeKanbanSearch({
            suiteId: suite.id,
            query: input.query,
            limit,
          });
          rows.push(
            ...found.map((row) => ({
              hit: {
                ...row.hit,
                suiteId: suite.id,
                suiteSlug: suite.slug,
                suiteTitle: suite.title,
              },
              updatedAt: row.updatedAt,
            })),
          );
        }
        rows.sort(
          (left, right) =>
            right.hit.score - left.hit.score ||
            right.updatedAt.localeCompare(left.updatedAt) ||
            (left.hit.cardKey ?? left.hit.id).localeCompare(right.hit.cardKey ?? right.hit.id),
        );
        return { cards: rows.slice(0, limit).map((row) => row.hit) };
      }

      const suite = yield* suiteOf(caller);
      const found = yield* homeKanbanSearch({
        suiteId: suite.id,
        query: input.query,
        limit,
      });
      // Maestro and outside clients name the Suite, so their cards carry its tags.
      const tag = caller.actor.role === "maestro" || caller.actor.role === "external";
      return {
        cards: found.map((row) =>
          tag
            ? { ...row.hit, suiteId: suite.id, suiteSlug: suite.slug, suiteTitle: suite.title }
            : row.hit,
        ),
      };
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
