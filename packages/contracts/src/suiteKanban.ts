/** The Suite kanban board's wire schemas: cards, comments, lane counts, and each RPC's shapes. */
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  SuiteId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { SuiteArtifactName } from "./suite.ts";

export const KANBAN_CARD_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;

export const KanbanCardStatus = Schema.Literals(KANBAN_CARD_STATUSES);
export type KanbanCardStatus = typeof KanbanCardStatus.Type;

export const KanbanAuthorRole = Schema.Literals([
  "user",
  "coordinator",
  "member",
  "maestro",
  "external",
]);
export type KanbanAuthorRole = typeof KanbanAuthorRole.Type;

export const KANBAN_TITLE_MAX_LENGTH = 200;
export const KANBAN_DESCRIPTION_MAX_LENGTH = 20_000;
export const KANBAN_COMMENT_MAX_LENGTH = 10_000;

const KANBAN_QUERY_MAX_LENGTH = 200;
const KANBAN_CARD_REF_MAX_LENGTH = 64;
const KANBAN_ID_MAX_LENGTH = 64;
const KANBAN_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KanbanCardTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(KANBAN_TITLE_MAX_LENGTH));
const KanbanCardDescription = Schema.String.check(
  Schema.isMaxLength(KANBAN_DESCRIPTION_MAX_LENGTH),
);
const KanbanCardRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(KANBAN_CARD_REF_MAX_LENGTH),
);
export const KanbanClientId = Schema.String.check(
  Schema.isMaxLength(KANBAN_ID_MAX_LENGTH),
  Schema.isPattern(KANBAN_UUID_PATTERN),
);
const KanbanCommentBody = TrimmedNonEmptyString.check(
  Schema.isMaxLength(KANBAN_COMMENT_MAX_LENGTH),
);

export const KanbanCardSummary = Schema.Struct({
  id: Schema.String,
  suiteId: SuiteId,
  cardKey: Schema.String,
  seq: Schema.Number,
  title: Schema.String,
  status: KanbanCardStatus,
  position: Schema.Number,
  archivedAt: Schema.NullOr(Schema.String),
  commentCount: Schema.Number,
  artifactCount: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type KanbanCardSummary = typeof KanbanCardSummary.Type;

export const KanbanComment = Schema.Struct({
  id: Schema.String,
  cardId: Schema.String,
  body: Schema.String,
  authorRole: KanbanAuthorRole,
  authorThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
});
export type KanbanComment = typeof KanbanComment.Type;

export const KanbanCard = Schema.Struct({
  ...KanbanCardSummary.fields,
  description: Schema.String,
  artifacts: Schema.Array(Schema.String),
  comments: Schema.Array(KanbanComment),
  commentOffset: Schema.Number,
});
export type KanbanCard = typeof KanbanCard.Type;

export const SuiteKanbanSummary = Schema.Struct({
  prefix: Schema.String,
  stamp: Schema.String,
  counts: Schema.Struct({
    todo: Schema.Number,
    in_progress: Schema.Number,
    blocked: Schema.Number,
    done: Schema.Number,
  }),
});
export type SuiteKanbanSummary = typeof SuiteKanbanSummary.Type;

export const SuiteKanbanListInput = Schema.Struct({
  suiteId: SuiteId,
  status: Schema.optionalKey(KanbanCardStatus),
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(KANBAN_QUERY_MAX_LENGTH))),
  artifact: Schema.optionalKey(
    Schema.suspend((): Schema.Codec<SuiteArtifactName> => SuiteArtifactName),
  ),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
  offset: Schema.optionalKey(NonNegativeInt),
});
export type SuiteKanbanListInput = typeof SuiteKanbanListInput.Type;

export const SuiteKanbanListResult = Schema.Struct({
  cards: Schema.Array(KanbanCardSummary),
  total: Schema.Number,
});
export type SuiteKanbanListResult = typeof SuiteKanbanListResult.Type;

export const SuiteKanbanReadCardInput = Schema.Struct({
  suiteId: SuiteId,
  card: KanbanCardRef,
  commentLimit: Schema.optionalKey(PositiveInt),
  commentOffset: Schema.optionalKey(NonNegativeInt),
});
export type SuiteKanbanReadCardInput = typeof SuiteKanbanReadCardInput.Type;

export const SuiteKanbanCreateCardInput = Schema.Struct({
  suiteId: SuiteId,
  id: Schema.optionalKey(KanbanClientId),
  title: KanbanCardTitle,
  description: Schema.optionalKey(KanbanCardDescription),
  status: Schema.optionalKey(KanbanCardStatus),
});
export type SuiteKanbanCreateCardInput = typeof SuiteKanbanCreateCardInput.Type;

export const SuiteKanbanUpdateCardInput = Schema.Struct({
  suiteId: SuiteId,
  card: KanbanCardRef,
  title: Schema.optionalKey(KanbanCardTitle),
  description: Schema.optionalKey(KanbanCardDescription),
  status: Schema.optionalKey(KanbanCardStatus),
  position: Schema.optionalKey(NonNegativeInt),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type SuiteKanbanUpdateCardInput = typeof SuiteKanbanUpdateCardInput.Type;

export const SuiteKanbanAddCommentInput = Schema.Struct({
  suiteId: SuiteId,
  card: KanbanCardRef,
  id: Schema.optionalKey(KanbanClientId),
  body: KanbanCommentBody,
});
export type SuiteKanbanAddCommentInput = typeof SuiteKanbanAddCommentInput.Type;

export const SuiteKanbanSetArtifactLinkInput = Schema.Struct({
  suiteId: SuiteId,
  card: KanbanCardRef,
  // Suspended because suite.ts imports SuiteKanbanSummary from this file; the thunk runs after
  // suite.ts has defined the artifact name schema.
  artifact: Schema.suspend((): Schema.Codec<SuiteArtifactName> => SuiteArtifactName),
  linked: Schema.Boolean,
});
export type SuiteKanbanSetArtifactLinkInput = typeof SuiteKanbanSetArtifactLinkInput.Type;
