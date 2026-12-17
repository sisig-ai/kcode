/** Per-project knowledge wire shapes, shared with the Suite ones, and the portable snapshot bundle. */
import * as Schema from "effect/Schema";

import {
  SuiteArtifact,
  SuiteArtifactSummary,
  SuiteMemoryEntry,
  SuiteMemoryOrigin,
} from "./suite.ts";

export const ProjectMemoryEntry = SuiteMemoryEntry;
export type ProjectMemoryEntry = SuiteMemoryEntry;

export const ProjectMemoryOrigin = SuiteMemoryOrigin;
export type ProjectMemoryOrigin = SuiteMemoryOrigin;

export const ProjectArtifact = SuiteArtifact;
export type ProjectArtifact = SuiteArtifact;

export const ProjectArtifactSummary = SuiteArtifactSummary;
export type ProjectArtifactSummary = SuiteArtifactSummary;

export const ProjectKnowledgeSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("project-knowledge"),
  sourceProjectId: Schema.String,
  title: Schema.String,
  repository: Schema.NullOr(Schema.Struct({ remoteUrl: Schema.String })),
  exportedAt: Schema.String,
  tables: Schema.Record(Schema.String, Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  digest: Schema.String,
});
export type ProjectKnowledgeSnapshot = typeof ProjectKnowledgeSnapshot.Type;
