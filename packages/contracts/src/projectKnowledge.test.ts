import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  ProjectKnowledgeDeleteArtifactInput,
  ProjectKnowledgeDeleteArtifactResult,
  ProjectKnowledgeForgetMemoryInput,
  ProjectKnowledgeForgetMemoryResult,
  ProjectKnowledgeListArtifactsInput,
  ProjectKnowledgeListArtifactsResult,
  ProjectKnowledgeListMemoriesInput,
  ProjectKnowledgeListMemoriesResult,
  ProjectKnowledgeReadArtifactInput,
  ProjectKnowledgeSnapshot,
  ProjectKnowledgeSubscribeInput,
  ProjectKnowledgeSummary,
  ProjectKnowledgeUndoMemoryInput,
  ProjectKnowledgeUndoMemoryResult,
  ProjectKnowledgeWriteArtifactInput,
  ProjectKnowledgeWriteMemoryInput,
  ProjectKnowledgeWriteMemoryResult,
  ProjectArtifact,
} from "./projectKnowledge.ts";

const projectId = ProjectId.make("project-one");
const threadId = ThreadId.make("thread-one");

const memoryEntry = {
  key: "merge-policy",
  text: "Never merge on Fridays.",
  kind: "preference" as const,
  origin: "owner" as const,
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedByThreadId: threadId,
  versions: 2,
};

const artifactSummary = {
  name: "plan.md",
  revision: 2,
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedByThreadId: null,
  size: 6,
};

const artifact = {
  ...artifactSummary,
  content: "# Plan",
};

const roundTrip = <A>(schema: Schema.Codec<A>, value: A): A => {
  const codec = Schema.toCodecJson(schema);
  const encoded = Schema.encodeSync(codec)(value);
  return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(encoded)));
};

describe("project knowledge RPC schemas", () => {
  it("round-trips the subscription summary without memory text or artifact content", () => {
    const summary = {
      projectId,
      memoryCount: 2,
      artifacts: [artifactSummary],
      wikiEnabled: true,
      wikiSchedule: "daily" as const,
      revision: 4,
    };
    const decoded = roundTrip(ProjectKnowledgeSummary, summary);
    expect(decoded).toEqual(summary);
    expect(JSON.stringify(decoded)).not.toContain("Never merge");
    expect(JSON.stringify(decoded)).not.toContain("# Plan");
  });

  it("round-trips every request and result payload", () => {
    expect(roundTrip(ProjectKnowledgeSubscribeInput, { projectId })).toEqual({ projectId });
    expect(
      roundTrip(ProjectKnowledgeListMemoriesInput, {
        projectId,
        limit: 20,
        offset: 1,
        query: "merge",
      }),
    ).toEqual({ projectId, limit: 20, offset: 1, query: "merge" });
    expect(
      roundTrip(ProjectKnowledgeListMemoriesResult, {
        entries: [memoryEntry],
        total: 1,
        hasMore: false,
      }),
    ).toEqual({ entries: [memoryEntry], total: 1, hasMore: false });
    expect(
      roundTrip(ProjectKnowledgeWriteMemoryInput, {
        projectId,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
      }),
    ).toEqual({
      projectId,
      key: "merge-policy",
      text: "Never merge on Fridays.",
      kind: "preference",
    });
    expect(roundTrip(ProjectKnowledgeWriteMemoryResult, { entry: memoryEntry, total: 3 })).toEqual({
      entry: memoryEntry,
      total: 3,
    });
    expect(
      roundTrip(ProjectKnowledgeForgetMemoryInput, { projectId, key: "merge-policy" }),
    ).toEqual({ projectId, key: "merge-policy" });
    expect(roundTrip(ProjectKnowledgeForgetMemoryResult, { removed: true, total: 2 })).toEqual({
      removed: true,
      total: 2,
    });
    expect(roundTrip(ProjectKnowledgeUndoMemoryInput, { projectId, key: "merge-policy" })).toEqual({
      projectId,
      key: "merge-policy",
    });
    expect(roundTrip(ProjectKnowledgeUndoMemoryResult, { entry: memoryEntry })).toEqual({
      entry: memoryEntry,
    });
    expect(roundTrip(ProjectKnowledgeUndoMemoryResult, { entry: null })).toEqual({ entry: null });
    expect(roundTrip(ProjectKnowledgeListArtifactsInput, { projectId })).toEqual({ projectId });
    expect(
      roundTrip(ProjectKnowledgeListArtifactsResult, { artifacts: [artifactSummary] }),
    ).toEqual({ artifacts: [artifactSummary] });
    expect(roundTrip(ProjectKnowledgeReadArtifactInput, { projectId, name: "plan.md" })).toEqual({
      projectId,
      name: "plan.md",
    });
    expect(
      roundTrip(ProjectKnowledgeWriteArtifactInput, {
        projectId,
        name: "plan.md",
        content: "# Plan",
        expectedRevision: 1,
      }),
    ).toEqual({ projectId, name: "plan.md", content: "# Plan", expectedRevision: 1 });
    expect(roundTrip(ProjectArtifact, artifact)).toEqual(artifact);
    expect(roundTrip(ProjectKnowledgeDeleteArtifactInput, { projectId, name: "plan.md" })).toEqual({
      projectId,
      name: "plan.md",
    });
    expect(roundTrip(ProjectKnowledgeDeleteArtifactResult, { removed: true })).toEqual({
      removed: true,
    });
  });

  it("round-trips a snapshot with only the repository canonical key", () => {
    const snapshot = {
      version: 1 as const,
      kind: "project-knowledge" as const,
      title: "Alpha",
      repository: { canonicalKey: "github.com/acme/alpha" },
      exportedAt: "2026-01-01T00:00:00.000Z",
      tables: { project_memories: [{ key: "a", text: "b" }] },
      digest: "abc",
    };
    expect(roundTrip(ProjectKnowledgeSnapshot, snapshot)).toEqual(snapshot);
  });
});
