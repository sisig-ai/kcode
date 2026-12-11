/** The Kanban wire shapes a linked machine and the Suite's own machine exchange. */
import * as Schema from "effect/Schema";

export const KANBAN_OP_KINDS = [
  "card.create",
  "card.update",
  "comment.add",
  "artifact.link",
  "artifact.unlink",
] as const;

// Lenient on purpose: one malformed op must never fail decoding of the whole sync call, because
// that would stop Artifact and memory sync. The home side validates each op and answers.
export const KanbanSyncComment = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  authorRole: Schema.String,
  authorThreadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type KanbanSyncComment = typeof KanbanSyncComment.Type;

export const KanbanSyncCard = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.String,
  seq: Schema.Number,
  title: Schema.String,
  description: Schema.String,
  status: Schema.String,
  position: Schema.Number,
  archivedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  artifacts: Schema.Array(Schema.String),
  commentCount: Schema.Number,
  comments: Schema.Array(KanbanSyncComment),
});
export type KanbanSyncCard = typeof KanbanSyncCard.Type;

export const KanbanSyncSnapshot = Schema.Struct({
  cards: Schema.Array(KanbanSyncCard),
  omittedCards: Schema.Number,
});
export type KanbanSyncSnapshot = typeof KanbanSyncSnapshot.Type;

export const KanbanSyncOp = Schema.Struct({
  opId: Schema.String,
  kind: Schema.String,
  cardId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  position: Schema.optional(Schema.Number),
  archived: Schema.optional(Schema.Boolean),
  commentId: Schema.optional(Schema.String),
  body: Schema.optional(Schema.String),
  artifact: Schema.optional(Schema.String),
});
export type KanbanSyncOp = typeof KanbanSyncOp.Type;

export const KanbanSyncAck = Schema.Struct({
  opId: Schema.String,
  /** The permanent refusal reason; absent when the op was applied. */
  failed: Schema.optional(Schema.String),
  card: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      cardKey: Schema.String,
      title: Schema.String,
      status: Schema.String,
      archived: Schema.Boolean,
      updatedAt: Schema.String,
      artifacts: Schema.Array(Schema.String),
    }),
  ),
  commentCreatedAt: Schema.optional(Schema.String),
});
export type KanbanSyncAck = typeof KanbanSyncAck.Type;
