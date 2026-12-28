/** Per-project knowledge wire shapes, shared with the Suite ones, and the portable snapshot bundle. */
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { MaestroMemoryKey, MaestroMemoryKind, MaestroMemoryText } from "./maestro.ts";
import {
  SuiteArtifact,
  SuiteArtifactContent,
  SuiteArtifactName,
  SuiteArtifactSummary,
  SuiteMemoryEntry,
  SuiteMemoryOrigin,
} from "./suite.ts";
import {
  WikiFinding,
  type WikiIndex,
  type WikiPage,
  type WikiRunDetail,
  WikiRunSummary,
  WikiSchedule,
  WikiSearchHit,
} from "./suiteWiki.ts";

export const ProjectMemoryEntry = SuiteMemoryEntry;
export type ProjectMemoryEntry = SuiteMemoryEntry;

export const ProjectMemoryOrigin = SuiteMemoryOrigin;
export type ProjectMemoryOrigin = SuiteMemoryOrigin;

export const ProjectArtifact = SuiteArtifact;
export type ProjectArtifact = SuiteArtifact;

export const ProjectArtifactSummary = SuiteArtifactSummary;
export type ProjectArtifactSummary = SuiteArtifactSummary;

export const ProjectKnowledgeWikiSchedule = Schema.Literals(["off", "daily"]);
export type ProjectKnowledgeWikiSchedule = typeof ProjectKnowledgeWikiSchedule.Type;

/** The first event and every later event of the project knowledge subscription. */
export const ProjectKnowledgeSummary = Schema.Struct({
  projectId: ProjectId,
  memoryCount: Schema.Number,
  artifacts: Schema.Array(ProjectArtifactSummary),
  wikiEnabled: Schema.Boolean,
  wikiSchedule: ProjectKnowledgeWikiSchedule,
  wikiAutoApply: Schema.optionalKey(Schema.Boolean),
  /** Changes on every change to the project's knowledge. */
  revision: Schema.Number,
});
export type ProjectKnowledgeSummary = typeof ProjectKnowledgeSummary.Type;

export const ProjectKnowledgeSubscribeInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeSubscribeInput = typeof ProjectKnowledgeSubscribeInput.Type;

const PROJECT_MEMORY_FILTER_MAX_LENGTH = 200;
const PROJECT_MEMORY_PAGE_MAX = 200;

export const ProjectKnowledgeListMemoriesInput = Schema.Struct({
  projectId: ProjectId,
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(PROJECT_MEMORY_PAGE_MAX))),
  offset: Schema.optionalKey(NonNegativeInt),
  query: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(PROJECT_MEMORY_FILTER_MAX_LENGTH)),
  ),
});
export type ProjectKnowledgeListMemoriesInput = typeof ProjectKnowledgeListMemoriesInput.Type;

export const ProjectKnowledgeListMemoriesResult = Schema.Struct({
  entries: Schema.Array(ProjectMemoryEntry),
  total: Schema.Number,
  hasMore: Schema.Boolean,
});
export type ProjectKnowledgeListMemoriesResult = typeof ProjectKnowledgeListMemoriesResult.Type;

export const ProjectKnowledgeWriteMemoryInput = Schema.Struct({
  projectId: ProjectId,
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: Schema.optionalKey(MaestroMemoryKind),
});
export type ProjectKnowledgeWriteMemoryInput = typeof ProjectKnowledgeWriteMemoryInput.Type;

export const ProjectKnowledgeWriteMemoryResult = Schema.Struct({
  entry: ProjectMemoryEntry,
  total: Schema.Number,
});
export type ProjectKnowledgeWriteMemoryResult = typeof ProjectKnowledgeWriteMemoryResult.Type;

export const ProjectKnowledgeForgetMemoryInput = Schema.Struct({
  projectId: ProjectId,
  key: MaestroMemoryKey,
});
export type ProjectKnowledgeForgetMemoryInput = typeof ProjectKnowledgeForgetMemoryInput.Type;

export const ProjectKnowledgeForgetMemoryResult = Schema.Struct({
  removed: Schema.Boolean,
  total: Schema.Number,
});
export type ProjectKnowledgeForgetMemoryResult = typeof ProjectKnowledgeForgetMemoryResult.Type;

export const ProjectKnowledgeUndoMemoryInput = Schema.Struct({
  projectId: ProjectId,
  key: MaestroMemoryKey,
});
export type ProjectKnowledgeUndoMemoryInput = typeof ProjectKnowledgeUndoMemoryInput.Type;

export const ProjectKnowledgeUndoMemoryResult = Schema.Struct({
  entry: Schema.NullOr(ProjectMemoryEntry),
});
export type ProjectKnowledgeUndoMemoryResult = typeof ProjectKnowledgeUndoMemoryResult.Type;

export const ProjectKnowledgeListArtifactsInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeListArtifactsInput = typeof ProjectKnowledgeListArtifactsInput.Type;

export const ProjectKnowledgeListArtifactsResult = Schema.Struct({
  artifacts: Schema.Array(ProjectArtifactSummary),
});
export type ProjectKnowledgeListArtifactsResult = typeof ProjectKnowledgeListArtifactsResult.Type;

export const ProjectKnowledgeReadArtifactInput = Schema.Struct({
  projectId: ProjectId,
  name: SuiteArtifactName,
});
export type ProjectKnowledgeReadArtifactInput = typeof ProjectKnowledgeReadArtifactInput.Type;

export const ProjectKnowledgeWriteArtifactInput = Schema.Struct({
  projectId: ProjectId,
  name: SuiteArtifactName,
  content: SuiteArtifactContent,
  expectedRevision: Schema.optionalKey(Schema.Number),
});
export type ProjectKnowledgeWriteArtifactInput = typeof ProjectKnowledgeWriteArtifactInput.Type;

export const ProjectKnowledgeDeleteArtifactInput = Schema.Struct({
  projectId: ProjectId,
  name: SuiteArtifactName,
});
export type ProjectKnowledgeDeleteArtifactInput = typeof ProjectKnowledgeDeleteArtifactInput.Type;

export const ProjectKnowledgeDeleteArtifactResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProjectKnowledgeDeleteArtifactResult = typeof ProjectKnowledgeDeleteArtifactResult.Type;

export const ProjectKnowledgeWikiIndexInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeWikiIndexInput = typeof ProjectKnowledgeWikiIndexInput.Type;

export const ProjectKnowledgeWikiReadPageInput = Schema.Struct({
  projectId: ProjectId,
  slug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type ProjectKnowledgeWikiReadPageInput = typeof ProjectKnowledgeWikiReadPageInput.Type;

export const ProjectKnowledgeWikiSearchInput = Schema.Struct({
  projectId: ProjectId,
  query: TrimmedString.check(Schema.isMaxLength(200)),
});
export type ProjectKnowledgeWikiSearchInput = typeof ProjectKnowledgeWikiSearchInput.Type;

export const ProjectKnowledgeWikiSearchResult = Schema.Struct({
  hits: Schema.Array(WikiSearchHit),
});
export type ProjectKnowledgeWikiSearchResult = typeof ProjectKnowledgeWikiSearchResult.Type;

export const ProjectKnowledgeWikiListRunsInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeWikiListRunsInput = typeof ProjectKnowledgeWikiListRunsInput.Type;

export const ProjectKnowledgeWikiListRunsResult = Schema.Struct({
  runs: Schema.Array(WikiRunSummary),
});
export type ProjectKnowledgeWikiListRunsResult = typeof ProjectKnowledgeWikiListRunsResult.Type;

export const ProjectKnowledgeWikiReadRunInput = Schema.Struct({
  projectId: ProjectId,
  runId: Schema.String,
});
export type ProjectKnowledgeWikiReadRunInput = typeof ProjectKnowledgeWikiReadRunInput.Type;

export const ProjectKnowledgeWikiSetEnabledInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
});
export type ProjectKnowledgeWikiSetEnabledInput = typeof ProjectKnowledgeWikiSetEnabledInput.Type;

export const ProjectKnowledgeWikiSetEnabledResult = Schema.Struct({
  enabled: Schema.Boolean,
});
export type ProjectKnowledgeWikiSetEnabledResult = typeof ProjectKnowledgeWikiSetEnabledResult.Type;

export const ProjectKnowledgeWikiSetScheduleInput = Schema.Struct({
  projectId: ProjectId,
  /** Omitted leaves the stored schedule unchanged; auto-apply is independent of it. */
  schedule: Schema.optionalKey(WikiSchedule),
  /** Omitted keeps the saved auto-apply setting. */
  autoApply: Schema.optionalKey(Schema.Boolean),
});
export type ProjectKnowledgeWikiSetScheduleInput = typeof ProjectKnowledgeWikiSetScheduleInput.Type;

export const ProjectKnowledgeWikiSetScheduleResult = Schema.Struct({
  schedule: WikiSchedule,
  autoApply: Schema.optionalKey(Schema.Boolean),
});
export type ProjectKnowledgeWikiSetScheduleResult =
  typeof ProjectKnowledgeWikiSetScheduleResult.Type;

export const ProjectKnowledgeWikiSynthesizeInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeWikiSynthesizeInput = typeof ProjectKnowledgeWikiSynthesizeInput.Type;

export const ProjectKnowledgeWikiRunStarted = Schema.Struct({
  runId: Schema.String,
});
export type ProjectKnowledgeWikiRunStarted = typeof ProjectKnowledgeWikiRunStarted.Type;

export const ProjectKnowledgeWikiLintInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeWikiLintInput = typeof ProjectKnowledgeWikiLintInput.Type;

export const ProjectKnowledgeWikiLintResult = Schema.Struct({
  runId: Schema.String,
  findings: Schema.Array(WikiFinding),
});
export type ProjectKnowledgeWikiLintResult = typeof ProjectKnowledgeWikiLintResult.Type;

export const ProjectKnowledgeWikiApplyRunInput = Schema.Struct({
  projectId: ProjectId,
  runId: Schema.String,
  slugs: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ProjectKnowledgeWikiApplyRunInput = typeof ProjectKnowledgeWikiApplyRunInput.Type;

export const ProjectKnowledgeWikiRejectRunInput = ProjectKnowledgeWikiApplyRunInput;
export type ProjectKnowledgeWikiRejectRunInput = typeof ProjectKnowledgeWikiRejectRunInput.Type;

export const ProjectKnowledgeWikiUndoRunInput = Schema.Struct({
  projectId: ProjectId,
  runId: Schema.String,
});
export type ProjectKnowledgeWikiUndoRunInput = typeof ProjectKnowledgeWikiUndoRunInput.Type;

export type ProjectKnowledgeWikiIndexResult = WikiIndex;
export type ProjectKnowledgeWikiReadPageResult = WikiPage;
export type ProjectKnowledgeWikiReadRunResult = WikiRunDetail;

export const ProjectKnowledgeSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("project-knowledge"),
  title: Schema.String,
  repository: Schema.NullOr(Schema.Struct({ canonicalKey: Schema.String })),
  exportedAt: Schema.String,
  tables: Schema.Record(Schema.String, Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  digest: Schema.String,
});
export type ProjectKnowledgeSnapshot = typeof ProjectKnowledgeSnapshot.Type;

export const ProjectKnowledgeImportMode = Schema.Literals(["replace", "merge"]);
export type ProjectKnowledgeImportMode = typeof ProjectKnowledgeImportMode.Type;

export const ProjectKnowledgeExportSnapshotInput = Schema.Struct({
  projectId: ProjectId,
});
export type ProjectKnowledgeExportSnapshotInput = typeof ProjectKnowledgeExportSnapshotInput.Type;

export const ProjectKnowledgeInspectSnapshotInput = Schema.Struct({
  projectId: ProjectId,
  snapshot: Schema.Unknown,
});
export type ProjectKnowledgeInspectSnapshotInput = typeof ProjectKnowledgeInspectSnapshotInput.Type;

export const ProjectKnowledgeImportSnapshotInput = Schema.Struct({
  projectId: ProjectId,
  snapshot: Schema.Unknown,
  mode: ProjectKnowledgeImportMode,
});
export type ProjectKnowledgeImportSnapshotInput = typeof ProjectKnowledgeImportSnapshotInput.Type;

export const ProjectKnowledgeSnapshotImportResult = Schema.Struct({
  mode: ProjectKnowledgeImportMode,
  memories: Schema.Number,
  artifacts: Schema.Number,
  wikiPages: Schema.Number,
});
export type ProjectKnowledgeSnapshotImportResult = typeof ProjectKnowledgeSnapshotImportResult.Type;

const ProjectKnowledgeSnapshotCounts = Schema.Struct({
  memories: Schema.Number,
  artifacts: Schema.Number,
  wikiPages: Schema.Number,
});

export const ProjectKnowledgeSnapshotInspection = Schema.Struct({
  title: Schema.String,
  repository: Schema.NullOr(Schema.Struct({ canonicalKey: Schema.String })),
  exportedAt: Schema.String,
  incoming: ProjectKnowledgeSnapshotCounts,
  current: ProjectKnowledgeSnapshotCounts,
  merge: Schema.Struct({ memories: Schema.Number, artifacts: Schema.Number }),
});
export type ProjectKnowledgeSnapshotInspection = typeof ProjectKnowledgeSnapshotInspection.Type;

export const ProjectKnowledgeErrorCode = Schema.Literals([
  "not-found",
  "malformed-snapshot",
  "digest-mismatch",
  "wiki-run-in-progress",
  "cap-exceeded",
]);
export type ProjectKnowledgeErrorCode = typeof ProjectKnowledgeErrorCode.Type;

export class ProjectKnowledgeError extends Schema.TaggedError<ProjectKnowledgeError>()(
  "ProjectKnowledgeError",
  {
    message: TrimmedNonEmptyString,
    code: Schema.optional(ProjectKnowledgeErrorCode),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
