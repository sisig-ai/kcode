/** The tools a Suite agent tracks promised outcomes and recalls what the Suite already knows with. */
import {
  EnvironmentId,
  MaestroMemoryKey,
  OrchestratorMcpFailure,
  SUITE_COMMITMENT_OUTCOME_MAX_LENGTH,
  SUITE_COMMITMENT_TEXT_MAX_LENGTH,
  SuiteCommitment,
  SuiteCommitmentOwner,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  SuiteWiki.SuiteWiki,
  ServerEnvironment.ServerEnvironmentIdentity,
  ThreadManagementService.ThreadManagementService,
  SqlClient.SqlClient,
];

const Outcome = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SUITE_COMMITMENT_OUTCOME_MAX_LENGTH),
);
const CommitmentText = TrimmedString.check(Schema.isMaxLength(SUITE_COMMITMENT_TEXT_MAX_LENGTH));

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "Only for clients outside KCode: the Suite's slug (e.g. project-kcode), an old slug, or its id. Omit inside a Suite thread.",
});

/** An ISO 8601 date or date-time, such as `2026-04-14` or `2026-04-14T09:00:00.000Z`. */
const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}/));

export const SuiteCommitmentOpenInput = Schema.Struct({
  suite: SuiteRef,
  outcome: Outcome.annotate({
    description: "What you promised, in one line. Example: 'The 1.0 changelog is written'.",
  }),
  doneWhen: CommitmentText.annotate({
    description: "What proves it is finished, as a check you could run. Example: 'tests pass'.",
  }),
  owner: Schema.optional(SuiteCommitmentOwner).annotate({
    description: "Who does it: user, coordinator, or thread. Defaults to coordinator.",
  }),
  threadId: Schema.optional(ThreadId).annotate({
    description: "The member thread that does it, when a thread owns it.",
  }),
  environmentId: Schema.optional(EnvironmentId).annotate({
    description: "Linked environment that thread lives on. Omit for this one.",
  }),
  dueAt: Schema.optional(IsoDate).annotate({ description: "When it is due, ISO 8601." }),
  retryAt: Schema.optional(IsoDate).annotate({
    description: "When to try again, ISO 8601, if it is late or failed.",
  }),
  reliesOn: Schema.optional(Schema.Array(MaestroMemoryKey)).annotate({
    description: "Keys of the memory entries this promise depends on.",
  }),
});
export type SuiteCommitmentOpenInput = typeof SuiteCommitmentOpenInput.Type;

export const SuiteCommitmentUpdateInput = Schema.Struct({
  suite: SuiteRef,
  id: TrimmedNonEmptyString.annotate({ description: "The commitment id from a listing." }),
  outcome: Schema.optional(Outcome).annotate({ description: "The promise, if it changed." }),
  doneWhen: Schema.optional(CommitmentText).annotate({
    description: "What proves it is finished.",
  }),
  owner: Schema.optional(SuiteCommitmentOwner).annotate({ description: "Who does it." }),
  state: Schema.optional(Schema.Literals(["open", "ready_for_review", "waiting_user"])).annotate({
    description: "Move it while it is still unclosed: open, ready_for_review, or waiting_user.",
  }),
  dueAt: Schema.optional(Schema.NullOr(IsoDate)).annotate({
    description: "A new due date, ISO 8601, or null to clear it.",
  }),
  retryAt: Schema.optional(Schema.NullOr(IsoDate)).annotate({
    description: "A new retry time, ISO 8601, or null to clear it.",
  }),
  evidence: Schema.optional(CommitmentText).annotate({
    description: "What you have so far that bears on the done rule.",
  }),
});
export type SuiteCommitmentUpdateInput = typeof SuiteCommitmentUpdateInput.Type;

export const SuiteCommitmentCloseInput = Schema.Struct({
  suite: SuiteRef,
  id: TrimmedNonEmptyString.annotate({ description: "The commitment id from a listing." }),
  state: Schema.Literals(["done", "dropped"]).annotate({
    description: "done when the done rule is met, dropped when it no longer matters.",
  }),
  resolution: CommitmentText.annotate({ description: "One line on how it ended." }),
  evidence: Schema.optional(CommitmentText).annotate({
    description: "The check result, report line, or user decision that answers the done rule.",
  }),
});
export type SuiteCommitmentCloseInput = typeof SuiteCommitmentCloseInput.Type;

export const SuiteCommitmentListInput = Schema.Struct({
  suite: SuiteRef,
  includeClosed: Schema.optional(Schema.Boolean).annotate({
    description: "Also return the newest closed ones.",
  }),
});
export type SuiteCommitmentListInput = typeof SuiteCommitmentListInput.Type;

export const SuiteCommitmentListResult = Schema.Struct({
  commitments: Schema.Array(SuiteCommitment),
});
export type SuiteCommitmentListResult = typeof SuiteCommitmentListResult.Type;

export const SuiteRecallInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What to look for, as a few words. Example: 'release date'.",
  }),
});
export type SuiteRecallInput = typeof SuiteRecallInput.Type;

export const SuiteRecallHit = Schema.Struct({
  source: Schema.Literals(["memory", "commitment", "artifact", "archive", "checkpoint", "wiki"]),
  /** The memory key, the commitment id, the artifact name, or the wiki page slug. */
  ref: Schema.String,
  /** The day it was last written, YYYY-MM-DD. */
  date: Schema.String,
  snippet: Schema.String,
  origin: Schema.optional(Schema.String),
});
export type SuiteRecallHit = typeof SuiteRecallHit.Type;

export const SuiteRecallResult = Schema.Struct({
  results: Schema.Array(SuiteRecallHit),
  note: Schema.optional(Schema.String),
});
export type SuiteRecallResult = typeof SuiteRecallResult.Type;

const SuiteCommitmentOpenTool = Tool.make("suite_commitment_open", {
  description:
    "Record each promised outcome with a done rule, so the Suite remembers what it owes and how it will know. KCode opens one by itself when you launch or message a thread, and when the user names a dated follow-up; use this for anything else you promise. Example: {outcome:'The 1.0 changelog is written', doneWhen:'tests pass, and the changelog lists every merged PR'}.",
  parameters: SuiteCommitmentOpenInput,
  success: SuiteCommitment,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Open a commitment in this Suite")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOrExternal);

const SuiteCommitmentUpdateTool = Tool.make("suite_commitment_update", {
  description:
    "Change an unclosed commitment: its promise, its done rule, who owns it, its state, its dates, or the evidence so far. Setting a state clears its resolution. Example: {id:'c-14', state:'waiting_user', evidence:'The thread needs the API key'}.",
  parameters: SuiteCommitmentUpdateInput,
  success: SuiteCommitment,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update a commitment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOrExternal);

const SuiteCommitmentCloseTool = Tool.make("suite_commitment_close", {
  description:
    "Close a commitment as done or dropped. Done needs evidence that answers the done rule: a check result, a report line, or the user's decision. A report that says the check still fails does not close it. If you think the evidence is right but it is refused, set waiting_user and ask the user. Example: {id:'c-14', state:'done', resolution:'Changelog shipped', evidence:'All 35 tests pass'}.",
  parameters: SuiteCommitmentCloseInput,
  success: SuiteCommitment,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Close a commitment")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOrExternal);

const SuiteCommitmentListTool = Tool.make("suite_commitment_list", {
  description:
    "List what this Suite has promised, the soonest due first. Pass includeClosed to add the closed ones it still keeps. Example: {includeClosed:true}.",
  parameters: SuiteCommitmentListInput,
  success: SuiteCommitmentListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List this Suite's commitments")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOrExternal);

const SuiteRecallTool = Tool.make("suite_recall", {
  description:
    "Search this Suite's wiki, memory, commitments, Artifacts, archived entries and daily checkpoints at once. The user's decisions come first, then compiled wiki pages, which are the Suite's record and outrank other memory and Artifacts, then the closest other matches, newest first. To search one store, use suite_wiki_search, suite_memory_search or suite_artifact_search. Returns short snippets and refs; read a wiki page with suite_wiki_read and an Artifact with suite_artifact_read. Example: {query:'release date'}.",
  parameters: SuiteRecallInput,
  success: SuiteRecallResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Recall what this Suite knows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOnly);

export const SuiteCommitmentsToolkit = Toolkit.make(
  SuiteCommitmentOpenTool,
  SuiteCommitmentUpdateTool,
  SuiteCommitmentCloseTool,
  SuiteCommitmentListTool,
  SuiteRecallTool,
);
