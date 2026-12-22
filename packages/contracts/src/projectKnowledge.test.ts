import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ProjectId, SuiteId, ThreadId } from "./baseSchemas.ts";
import {
  ProjectKnowledgeDeleteArtifactInput,
  ProjectKnowledgeDeleteArtifactResult,
  ProjectKnowledgeExportSnapshotInput,
  ProjectKnowledgeForgetMemoryInput,
  ProjectKnowledgeForgetMemoryResult,
  ProjectKnowledgeImportSnapshotInput,
  ProjectKnowledgeInspectSnapshotInput,
  ProjectKnowledgeListArtifactsInput,
  ProjectKnowledgeListArtifactsResult,
  ProjectKnowledgeListMemoriesInput,
  ProjectKnowledgeListMemoriesResult,
  ProjectKnowledgeReadArtifactInput,
  ProjectKnowledgeSnapshot,
  ProjectKnowledgeSnapshotImportResult,
  ProjectKnowledgeSnapshotInspection,
  ProjectKnowledgeSubscribeInput,
  ProjectKnowledgeSummary,
  ProjectKnowledgeUndoMemoryInput,
  ProjectKnowledgeUndoMemoryResult,
  ProjectKnowledgeWikiApplyRunInput,
  ProjectKnowledgeWikiIndexInput,
  ProjectKnowledgeWikiLintInput,
  ProjectKnowledgeWikiLintResult,
  ProjectKnowledgeWikiListRunsInput,
  ProjectKnowledgeWikiListRunsResult,
  ProjectKnowledgeWikiReadPageInput,
  ProjectKnowledgeWikiReadRunInput,
  ProjectKnowledgeWikiRejectRunInput,
  ProjectKnowledgeWikiRunStarted,
  ProjectKnowledgeWikiSearchInput,
  ProjectKnowledgeWikiSearchResult,
  ProjectKnowledgeWikiSetEnabledInput,
  ProjectKnowledgeWikiSetEnabledResult,
  ProjectKnowledgeWikiSetScheduleInput,
  ProjectKnowledgeWikiSetScheduleResult,
  ProjectKnowledgeWikiSynthesizeInput,
  ProjectKnowledgeWikiUndoRunInput,
  ProjectKnowledgeWriteArtifactInput,
  ProjectKnowledgeWriteMemoryInput,
  ProjectKnowledgeWriteMemoryResult,
  ProjectArtifact,
} from "./projectKnowledge.ts";
import {
  SuiteWikiSetScheduleInput,
  SuiteWikiSetScheduleResult,
  SuiteWikiSummary,
  WikiIndex,
  WikiPage,
  WikiPagePlanView,
  WikiRunDetail,
  WikiRunSummary,
} from "./suiteWiki.ts";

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

const decodeProjectKnowledgeSummary = Schema.decodeUnknownSync(
  Schema.toCodecJson(ProjectKnowledgeSummary),
);
const decodeWikiIndex = Schema.decodeUnknownSync(Schema.toCodecJson(WikiIndex));
const decodeSuiteWikiSummary = Schema.decodeUnknownSync(Schema.toCodecJson(SuiteWikiSummary));
const decodeWikiRunSummary = Schema.decodeUnknownSync(Schema.toCodecJson(WikiRunSummary));
const decodeWikiPagePlanView = Schema.decodeUnknownSync(Schema.toCodecJson(WikiPagePlanView));
const decodeProjectKnowledgeWikiSetScheduleInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(ProjectKnowledgeWikiSetScheduleInput),
);
const decodeSuiteWikiSetScheduleInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(SuiteWikiSetScheduleInput),
);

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

  it("decodes payloads without the auto-apply fields and round-trips payloads with them", () => {
    const at = "2026-01-01T00:00:00.000Z";

    const summary = {
      projectId,
      memoryCount: 0,
      artifacts: [],
      wikiEnabled: true,
      wikiSchedule: "daily" as const,
      revision: 1,
    };
    expect(decodeProjectKnowledgeSummary(summary)).toEqual(summary);
    const autoSummary = { ...summary, wikiAutoApply: true };
    expect(roundTrip(ProjectKnowledgeSummary, autoSummary)).toEqual(autoSummary);

    const index = {
      enabled: true,
      schedule: "daily" as const,
      indexMarkdown: "",
      logMarkdown: "",
      pages: [],
      categories: [],
      pendingClaims: 0,
      openConflicts: 0,
      compiledThrough: null,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    };
    expect(decodeWikiIndex(index)).toEqual(index);
    const autoIndex = { ...index, autoApply: true };
    expect(roundTrip(WikiIndex, autoIndex)).toEqual(autoIndex);

    const suiteSummary = {
      enabled: true,
      schedule: "daily" as const,
      pageCount: 2,
      lastRunAt: null,
      lastRunState: null,
      stamp: "stamp",
    };
    expect(decodeSuiteWikiSummary(suiteSummary)).toEqual(suiteSummary);
    const autoSuiteSummary = { ...suiteSummary, autoApply: true };
    expect(roundTrip(SuiteWikiSummary, autoSuiteSummary)).toEqual(autoSuiteSummary);

    const runSummary = {
      runId: "run-1",
      kind: "ingest" as const,
      trigger: "daily" as const,
      state: "applied" as const,
      localDate: "2026-01-01",
      calls: 1,
      createdAt: at,
      appliedAt: at,
      summary: null,
      undoesRunId: null,
      counts: {
        sources: 1,
        pagesPlanned: 0,
        pagesApplied: 1,
        pagesRejected: 0,
        pagesRestored: 0,
        claimsWaiting: 0,
      },
    };
    expect(decodeWikiRunSummary(runSummary)).toEqual(runSummary);
    const autoRun = {
      ...runSummary,
      autoApplied: true,
      counts: { ...runSummary.counts, pagesHeld: 1 },
    };
    expect(roundTrip(WikiRunSummary, autoRun)).toEqual(autoRun);

    const plan = {
      slug: "build-and-test",
      title: "Build and test",
      category: "guide",
      pageId: null,
      isNew: true,
      baseRevision: 0,
      beforeBody: "",
      afterBody: "Body. [^c1]",
      summary: "Summary.",
      citations: [],
      outcome: "pending" as const,
      problems: [],
    };
    expect(decodeWikiPagePlanView(plan)).toEqual(plan);
    const heldPlan = { ...plan, heldReason: "contradiction" as const };
    expect(roundTrip(WikiPagePlanView, heldPlan)).toEqual(heldPlan);
    expect(roundTrip(WikiPagePlanView, { ...plan, heldReason: "owner" as const })).toEqual({
      ...plan,
      heldReason: "owner",
    });
    expect(roundTrip(WikiPagePlanView, { ...plan, heldReason: "checks" as const })).toEqual({
      ...plan,
      heldReason: "checks",
    });

    const suiteId = SuiteId.make("suite-one");
    expect(decodeProjectKnowledgeWikiSetScheduleInput({ projectId, schedule: "daily" })).toEqual({
      projectId,
      schedule: "daily",
    });
    expect(
      roundTrip(ProjectKnowledgeWikiSetScheduleInput, {
        projectId,
        schedule: "daily",
        autoApply: true,
      }),
    ).toEqual({ projectId, schedule: "daily", autoApply: true });
    expect(
      roundTrip(ProjectKnowledgeWikiSetScheduleResult, { schedule: "daily", autoApply: true }),
    ).toEqual({ schedule: "daily", autoApply: true });
    expect(decodeSuiteWikiSetScheduleInput({ suiteId, schedule: "off" })).toEqual({
      suiteId,
      schedule: "off",
    });
    expect(
      roundTrip(SuiteWikiSetScheduleInput, { suiteId, schedule: "daily", autoApply: true }),
    ).toEqual({ suiteId, schedule: "daily", autoApply: true });
    expect(roundTrip(SuiteWikiSetScheduleResult, { schedule: "daily", autoApply: true })).toEqual({
      schedule: "daily",
      autoApply: true,
    });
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

  it("round-trips every project wiki request and result payload", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const citation = {
      marker: "s1",
      claimId: "claim-1",
      sourceKind: "memory" as const,
      sourceRef: "merge-policy",
      sourceVersion: "v1",
      sourceOrigin: "owner" as const,
      sourceAt: at,
      unit: null,
      quote: "Never merge on Fridays.",
      text: "Never merge on Fridays.",
      quoteState: "valid" as const,
    };
    const pageSummary = {
      pageId: "page-1",
      slug: "build-and-test",
      title: "Build and test",
      category: "guide",
      summary: "Run the test suite.",
      revision: 1,
      updatedAt: at,
      sourceCount: 1,
      generated: false,
    };
    const page = {
      ...pageSummary,
      body: "Run the test suite. [^s1]",
      compiledThrough: at,
      updatedBy: "seed",
      citations: [citation],
      linksTo: [],
      linkedFrom: [],
    };
    const runSummary = {
      runId: "run-1",
      kind: "ingest" as const,
      trigger: "user" as const,
      state: "planned" as const,
      localDate: "2026-01-01",
      calls: 1,
      createdAt: at,
      appliedAt: null,
      summary: "1 source, 1 page planned",
      undoesRunId: null,
    };
    const runDetail = {
      run: runSummary,
      pages: [
        {
          slug: "build-and-test",
          title: "Build and test",
          category: "guide",
          pageId: null,
          isNew: true,
          baseRevision: 0,
          beforeBody: "",
          afterBody: "Run the test suite. [^c1]",
          summary: "Run the test suite.",
          citations: [],
          outcome: "pending" as const,
          problems: [],
        },
      ],
      dropped: [],
      findings: [{ kind: "gap" as const, slug: "build-and-test", detail: "No test facts." }],
      pendingClaims: 1,
      pendingUnits: 0,
    };
    const wikiIndex = {
      enabled: true,
      schedule: "daily" as const,
      indexMarkdown: "# Index",
      logMarkdown: "# Log",
      pages: [pageSummary],
      categories: ["guide"],
      pendingClaims: 0,
      openConflicts: 0,
      compiledThrough: at,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    };
    const hit = { slug: "build-and-test", title: "Build and test", snippet: "Run tests." };
    const finding = { kind: "gap" as const, slug: "build-and-test", detail: "No test facts." };

    expect(roundTrip(ProjectKnowledgeWikiIndexInput, { projectId })).toEqual({ projectId });
    expect(roundTrip(WikiIndex, wikiIndex)).toEqual(wikiIndex);
    expect(
      roundTrip(ProjectKnowledgeWikiReadPageInput, { projectId, slug: "build-and-test" }),
    ).toEqual({ projectId, slug: "build-and-test" });
    expect(roundTrip(WikiPage, page)).toEqual(page);
    expect(roundTrip(ProjectKnowledgeWikiSearchInput, { projectId, query: "test setup" })).toEqual({
      projectId,
      query: "test setup",
    });
    expect(roundTrip(ProjectKnowledgeWikiSearchResult, { hits: [hit] })).toEqual({
      hits: [hit],
    });
    expect(roundTrip(ProjectKnowledgeWikiListRunsInput, { projectId })).toEqual({ projectId });
    expect(roundTrip(ProjectKnowledgeWikiListRunsResult, { runs: [runSummary] })).toEqual({
      runs: [runSummary],
    });
    expect(roundTrip(ProjectKnowledgeWikiReadRunInput, { projectId, runId: "run-1" })).toEqual({
      projectId,
      runId: "run-1",
    });
    expect(roundTrip(WikiRunDetail, runDetail)).toEqual(runDetail);
    expect(roundTrip(ProjectKnowledgeWikiSetEnabledInput, { projectId, enabled: true })).toEqual({
      projectId,
      enabled: true,
    });
    expect(roundTrip(ProjectKnowledgeWikiSetEnabledResult, { enabled: true })).toEqual({
      enabled: true,
    });
    expect(
      roundTrip(ProjectKnowledgeWikiSetScheduleInput, { projectId, schedule: "daily" }),
    ).toEqual({ projectId, schedule: "daily" });
    expect(roundTrip(ProjectKnowledgeWikiSetScheduleResult, { schedule: "daily" })).toEqual({
      schedule: "daily",
    });
    expect(roundTrip(ProjectKnowledgeWikiSynthesizeInput, { projectId })).toEqual({ projectId });
    expect(roundTrip(ProjectKnowledgeWikiRunStarted, { runId: "run-1" })).toEqual({
      runId: "run-1",
    });
    expect(roundTrip(ProjectKnowledgeWikiLintInput, { projectId })).toEqual({ projectId });
    expect(
      roundTrip(ProjectKnowledgeWikiLintResult, { runId: "run-1", findings: [finding] }),
    ).toEqual({
      runId: "run-1",
      findings: [finding],
    });
    expect(
      roundTrip(ProjectKnowledgeWikiApplyRunInput, {
        projectId,
        runId: "run-1",
        slugs: ["build-and-test"],
      }),
    ).toEqual({ projectId, runId: "run-1", slugs: ["build-and-test"] });
    expect(roundTrip(ProjectKnowledgeWikiRejectRunInput, { projectId, runId: "run-1" })).toEqual({
      projectId,
      runId: "run-1",
    });
    expect(roundTrip(ProjectKnowledgeWikiUndoRunInput, { projectId, runId: "run-1" })).toEqual({
      projectId,
      runId: "run-1",
    });
    const suiteId = SuiteId.make("suite-one");
    expect(roundTrip(SuiteWikiSetScheduleInput, { suiteId, schedule: "daily" })).toEqual({
      suiteId,
      schedule: "daily",
    });
    expect(roundTrip(SuiteWikiSetScheduleResult, { schedule: "daily" })).toEqual({
      schedule: "daily",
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
    expect(roundTrip(ProjectKnowledgeExportSnapshotInput, { projectId })).toEqual({ projectId });
    expect(roundTrip(ProjectKnowledgeInspectSnapshotInput, { projectId, snapshot })).toEqual({
      projectId,
      snapshot,
    });
    expect(
      roundTrip(ProjectKnowledgeImportSnapshotInput, {
        projectId,
        snapshot,
        mode: "merge",
      }),
    ).toEqual({ projectId, snapshot, mode: "merge" });
    const imported = { mode: "merge" as const, memories: 2, artifacts: 1, wikiPages: 0 };
    expect(roundTrip(ProjectKnowledgeSnapshotImportResult, imported)).toEqual(imported);
    const inspection = {
      title: "Alpha",
      repository: { canonicalKey: "github.com/acme/alpha" },
      exportedAt: "2026-01-01T00:00:00.000Z",
      incoming: { memories: 1, artifacts: 0, wikiPages: 0 },
      current: { memories: 2, artifacts: 1, wikiPages: 3 },
      merge: { memories: 1, artifacts: 0 },
    };
    expect(roundTrip(ProjectKnowledgeSnapshotInspection, inspection)).toEqual(inspection);
  });
});
