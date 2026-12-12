/** The Suite's Kanban board: cards, comments, and the Artifacts linked to them. */
import {
  KanbanAuthorRole,
  KanbanCardStatus,
  KanbanClientId,
  OrchestratorMcpFailure,
  SuiteArtifactName,
  SuiteId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SuiteKanban from "../../../kanban/SuiteKanban.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  ThreadManagementService.ThreadManagementService,
  SuiteKanban.SuiteKanban,
  SqlClient.SqlClient,
];

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "The Suite's slug (e.g. project-kcode), an old slug, or its id. Maestro and outside clients pass it to pick one Suite; a thread in a Suite omits it.",
});

const CardRef = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
  description: "The card's key, such as PK-001, or its id.",
});

const ClientId = KanbanClientId.annotate({
  description:
    "An optional client UUID. Retrying a create with the same id returns the same card instead of a second one.",
});

export const SuiteKanbanListInput = Schema.Struct({
  suite: SuiteRef,
  status: Schema.optional(KanbanCardStatus).annotate({
    description: "Only cards in this lane: todo, in_progress, blocked or done.",
  }),
  query: Schema.optional(TrimmedString.check(Schema.isMaxLength(200))).annotate({
    description: "Words in the card's key, title or description. Example: 'invoice date'.",
  }),
  artifact: Schema.optional(SuiteArtifactName).annotate({
    description: "Only cards linked to this Artifact, by name.",
  }),
  includeArchived: Schema.optional(Schema.Boolean).annotate({
    description: "Include archived cards. Default false.",
  }),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Cards to return. Default 50, at most 200.",
  }),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Cards to skip, for the next page. Default 0.",
  }),
});
export type SuiteKanbanListInput = typeof SuiteKanbanListInput.Type;

const Pending = Schema.optional(Schema.Boolean).annotate({
  description:
    "True while the Suite's own machine has not saved this yet: there is no cardKey, use id.",
});

const Note = Schema.optional(Schema.String).annotate({
  description: "What the Suite's own machine refused from this thread since its last Kanban call.",
});

const KanbanListCard = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
  title: Schema.String,
  status: KanbanCardStatus,
  archived: Schema.Boolean,
  commentCount: Schema.Number,
  artifactCount: Schema.Number,
  updatedAt: Schema.String,
  pending: Pending,
  suiteId: Schema.optional(SuiteId),
  suiteSlug: Schema.optional(Schema.String),
  suiteTitle: Schema.optional(Schema.String),
});

export const SuiteKanbanListResult = Schema.Struct({
  cards: Schema.Array(KanbanListCard),
  total: Schema.Number,
  note: Schema.optional(Schema.String),
});
export type SuiteKanbanListResult = typeof SuiteKanbanListResult.Type;

export const SuiteKanbanSearchInput = Schema.Struct({
  suite: SuiteRef,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description:
      "Words or a phrase to look for in card keys, titles, descriptions and comments. Example: 'invoice date'.",
  }),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
  ).annotate({
    description: "Cards to return. Default 20, at most 50.",
  }),
});
export type SuiteKanbanSearchInput = typeof SuiteKanbanSearchInput.Type;

const KanbanSearchHit = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
  title: Schema.String,
  status: KanbanCardStatus,
  snippet: Schema.String,
  score: Schema.Number,
  pending: Schema.optional(Schema.Boolean),
  suiteId: Schema.optional(SuiteId),
  suiteSlug: Schema.optional(Schema.String),
  suiteTitle: Schema.optional(Schema.String),
});
export type SuiteKanbanSearchHit = typeof KanbanSearchHit.Type;

export const SuiteKanbanSearchResult = Schema.Struct({
  cards: Schema.Array(KanbanSearchHit),
});
export type SuiteKanbanSearchResult = typeof SuiteKanbanSearchResult.Type;

export const SuiteKanbanReadInput = Schema.Struct({
  suite: SuiteRef,
  card: CardRef,
  commentLimit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Comments to return. Default 50, at most 200.",
  }),
  commentOffset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Comments to skip, for the next page. Default 0.",
  }),
});
export type SuiteKanbanReadInput = typeof SuiteKanbanReadInput.Type;

const KanbanCommentView = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  authorRole: KanbanAuthorRole,
  authorThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
});

export const SuiteKanbanReadResult = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
  pending: Pending,
  title: Schema.String,
  description: Schema.String,
  status: KanbanCardStatus,
  archived: Schema.Boolean,
  position: Schema.Number,
  artifacts: Schema.Array(Schema.String),
  comments: Schema.Array(KanbanCommentView),
  commentCount: Schema.Number,
  commentOffset: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  note: Note,
});
export type SuiteKanbanReadResult = typeof SuiteKanbanReadResult.Type;

export const SuiteKanbanUpsertInput = Schema.Struct({
  suite: SuiteRef,
  card: Schema.optional(CardRef),
  id: Schema.optional(ClientId),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description: "The card's title. Required to create a card.",
  }),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(20_000))).annotate({
    description: "The card's description, in markdown.",
  }),
  status: Schema.optional(KanbanCardStatus).annotate({
    description: "The card's lane: todo, in_progress, blocked or done.",
  }),
  position: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Where the card sits in its lane, 0 first. Only when updating.",
  }),
  archived: Schema.optional(Schema.Boolean).annotate({
    description: "Archive the card, or bring it back with false. Only when updating.",
  }),
});
export type SuiteKanbanUpsertInput = typeof SuiteKanbanUpsertInput.Type;

export const SuiteKanbanUpsertResult = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
  created: Schema.Boolean,
  title: Schema.String,
  status: KanbanCardStatus,
  archived: Schema.Boolean,
  updatedAt: Schema.String,
  pending: Pending,
  note: Note,
});
export type SuiteKanbanUpsertResult = typeof SuiteKanbanUpsertResult.Type;

export const SuiteKanbanCommentInput = Schema.Struct({
  suite: SuiteRef,
  card: CardRef,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(10_000)).annotate({
    description: "The comment text.",
  }),
  id: Schema.optional(ClientId),
});
export type SuiteKanbanCommentInput = typeof SuiteKanbanCommentInput.Type;

export const SuiteKanbanCommentResult = Schema.Struct({
  id: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  authorRole: KanbanAuthorRole,
  pending: Pending,
  note: Note,
});
export type SuiteKanbanCommentResult = typeof SuiteKanbanCommentResult.Type;

export const SuiteKanbanLinkInput = Schema.Struct({
  suite: SuiteRef,
  card: CardRef,
  artifact: SuiteArtifactName.annotate({
    description: "The Artifact's name, as listed.",
  }),
  action: Schema.Literals(["link", "unlink"]).annotate({
    description: "link attaches the Artifact to the card; unlink removes it.",
  }),
});
export type SuiteKanbanLinkInput = typeof SuiteKanbanLinkInput.Type;

export const SuiteKanbanLinkResult = Schema.Struct({
  cardKey: Schema.NullOr(Schema.String),
  artifacts: Schema.Array(Schema.String),
  pending: Pending,
  note: Note,
});
export type SuiteKanbanLinkResult = typeof SuiteKanbanLinkResult.Type;

const SuiteKanbanListTool = Tool.make("suite_kanban_list", {
  description:
    "List Kanban cards in a Suite: key such as PK-001, title, status, archived flag, comment and artifact counts, and updatedAt. Filter by status, query words, or a linked Artifact. Maestro omitting suite lists every Suite's cards tagged with suiteSlug and suiteTitle; Maestro and outside clients pass suite, Suite threads omit it. Example: {status:'todo',limit:20}.",
  parameters: SuiteKanbanListInput,
  success: SuiteKanbanListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List Kanban cards")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

const SuiteKanbanSearchTool = Tool.make("suite_kanban_search", {
  description:
    "Search Kanban cards by words and meaning in their keys, titles, descriptions and comments. Returns non-archived cards in every lane, best first, each with its key, id, title, status, a snippet and a score. Maestro omitting suite searches every Suite's cards tagged with suiteSlug and suiteTitle; Maestro and outside clients pass suite, Suite threads omit it. Example: {query:'invoice date'}.",
  parameters: SuiteKanbanSearchInput,
  success: SuiteKanbanSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search Kanban cards")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

const SuiteKanbanReadTool = Tool.make("suite_kanban_read", {
  description:
    "Read one Kanban card in full: description, status, position, linked Artifacts, and its comments. Name the card by key such as PK-001 or its id. Maestro and outside clients pass suite; Suite threads omit it. Example: {card:'PK-001'}.",
  parameters: SuiteKanbanReadInput,
  success: SuiteKanbanReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a Kanban card")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

const SuiteKanbanUpsertTool = Tool.make("suite_kanban_upsert", {
  description:
    "Create or update a Kanban card. With card (key such as PK-001 or its id), update title, description, status, position or archived. Without card, create one: title is required, id is an optional client UUID so a retried create returns the same card. Maestro and outside clients pass suite; Suite threads omit it. Example: {title:'Ship the beta'}. On a linked machine a new card may answer pending:true with no cardKey yet: use its id.",
  parameters: SuiteKanbanUpsertInput,
  success: SuiteKanbanUpsertResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create or update a Kanban card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

const SuiteKanbanCommentTool = Tool.make("suite_kanban_comment", {
  description:
    "Add a comment to a Kanban card named by key such as PK-001 or its id. Maestro and outside clients pass suite; Suite threads omit it. Example: {card:'PK-001',body:'Started work'}.",
  parameters: SuiteKanbanCommentInput,
  success: SuiteKanbanCommentResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Comment on a Kanban card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

const SuiteKanbanLinkTool = Tool.make("suite_kanban_link", {
  description:
    "Link an Artifact to a Kanban card, or unlink it with action 'unlink'. Name the card by key such as PK-001 or its id. Maestro and outside clients pass suite; Suite threads omit it. Example: {card:'PK-001',artifact:'plan.md',action:'link'}.",
  parameters: SuiteKanbanLinkInput,
  success: SuiteKanbanLinkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Link an Artifact to a Kanban card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro);

export const SuiteKanbanToolkit = Toolkit.make(
  SuiteKanbanListTool,
  SuiteKanbanSearchTool,
  SuiteKanbanReadTool,
  SuiteKanbanUpsertTool,
  SuiteKanbanCommentTool,
  SuiteKanbanLinkTool,
);
