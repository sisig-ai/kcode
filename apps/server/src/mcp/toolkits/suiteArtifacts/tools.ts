/** The markdown artifacts every thread in a Suite shares. */
import {
  OrchestratorMcpFailure,
  SuiteArtifact,
  SuiteArtifactContent,
  SuiteArtifactName,
  SuiteArtifactSummary,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  ThreadManagementService.ThreadManagementService,
];

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "Only for clients outside KCode: the Suite's slug (e.g. project-kcode), an old slug, or its id. Omit inside a Suite thread.",
});

export const SuiteArtifactListInput = Schema.Struct({ suite: SuiteRef });
export type SuiteArtifactListInput = typeof SuiteArtifactListInput.Type;

export const SuiteArtifactListResult = Schema.Struct({
  artifacts: Schema.Array(SuiteArtifactSummary),
});
export type SuiteArtifactListResult = typeof SuiteArtifactListResult.Type;

export const SuiteArtifactReadInput = Schema.Struct({
  suite: SuiteRef,
  name: SuiteArtifactName.annotate({ description: "The artifact's name, as listed." }),
});
export type SuiteArtifactReadInput = typeof SuiteArtifactReadInput.Type;

export const SuiteArtifactReadResult = SuiteArtifact;
export type SuiteArtifactReadResult = typeof SuiteArtifactReadResult.Type;

export const SuiteArtifactWriteInput = Schema.Struct({
  suite: SuiteRef,
  name: SuiteArtifactName.annotate({
    description: "The artifact's name. Writing a new name creates it.",
  }),
  content: SuiteArtifactContent.annotate({
    description: "The whole markdown document. It replaces what is stored, so write all of it.",
  }),
  expectedRevision: Schema.optional(
    Schema.Number.annotate({
      description:
        "The revision you read. A save is refused if the artifact has moved on, so merge and read again.",
    }),
  ),
});
export type SuiteArtifactWriteInput = typeof SuiteArtifactWriteInput.Type;

export const SuiteArtifactWriteResult = SuiteArtifactSummary;
export type SuiteArtifactWriteResult = typeof SuiteArtifactWriteResult.Type;

export const SuiteArtifactDeleteInput = Schema.Struct({
  name: SuiteArtifactName.annotate({ description: "The artifact to delete." }),
});
export type SuiteArtifactDeleteInput = typeof SuiteArtifactDeleteInput.Type;

export const SuiteArtifactDeleteResult = Schema.Struct({ removed: Schema.Boolean });
export type SuiteArtifactDeleteResult = typeof SuiteArtifactDeleteResult.Type;

const SuiteArtifactListTool = Tool.make("suite_artifact_list", {
  description:
    "List the artifacts in this Suite's Artifacts: markdown documents every thread in the Suite shares and the user can read. Each has a name, revision and updatedAt. When the Suite has a wiki, search it first with suite_wiki_search or suite_recall.",
  parameters: SuiteArtifactListInput,
  success: SuiteArtifactListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List this Suite's artifacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteArtifactReadTool = Tool.make("suite_artifact_read", {
  description:
    "Read one of this Suite's Artifacts in full, with its revision. Read before writing: pass the revision back as expectedRevision.",
  parameters: SuiteArtifactReadInput,
  success: SuiteArtifactReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a Suite artifact")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteArtifactWriteTool = Tool.make("suite_artifact_write", {
  description:
    "Save one of this Suite's Artifacts. Artifacts are the Suite's shared record: markdown documents every thread in the Suite and the user can read, so keep them worth reading. Any thread should save substantive findings, plans, designs and reports here whenever they are worth keeping. Write the whole document each time; it replaces what was stored. Pass the revision you read as expectedRevision so a concurrent edit is refused instead of overwritten.",
  parameters: SuiteArtifactWriteInput,
  success: SuiteArtifactWriteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a Suite artifact")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteArtifactDeleteTool = Tool.make("suite_artifact_delete", {
  description:
    "Delete one of this Suite's Artifacts, when the user asks or it is obsolete. The document is gone for every thread in the Suite.",
  parameters: SuiteArtifactDeleteInput,
  success: SuiteArtifactDeleteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a Suite artifact")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOnly);

export const SuiteArtifactsToolkit = Toolkit.make(
  SuiteArtifactListTool,
  SuiteArtifactReadTool,
  SuiteArtifactWriteTool,
  SuiteArtifactDeleteTool,
);
