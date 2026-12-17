import type { ProjectKnowledgeSnapshotInspection } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  parseProjectKnowledgeSnapshotFile,
  snapshotDefaultImportMode,
  snapshotMergeAddsNothing,
  snapshotTargetIsEmpty,
} from "./projectKnowledgeSnapshot";

function inspection(
  current: Partial<ProjectKnowledgeSnapshotInspection["current"]> = {},
  merge: Partial<ProjectKnowledgeSnapshotInspection["merge"]> = {},
): ProjectKnowledgeSnapshotInspection {
  return {
    title: "Source project",
    repository: null,
    exportedAt: "2026-12-17T10:00:00.000Z",
    incoming: { memories: 3, artifacts: 2, wikiPages: 4 },
    current: { memories: 0, artifacts: 0, wikiPages: 0, ...current },
    merge: { memories: 3, artifacts: 2, ...merge },
  };
}

describe("project knowledge snapshot file", () => {
  it("pre-validates JSON and the snapshot kind before inspecting", () => {
    expect(parseProjectKnowledgeSnapshotFile("{not json")).toEqual({
      ok: false,
      error: "invalid-json",
    });
    expect(parseProjectKnowledgeSnapshotFile("[]")).toEqual({
      ok: false,
      error: "not-snapshot",
    });
    expect(parseProjectKnowledgeSnapshotFile('{"kind":"suite"}')).toEqual({
      ok: false,
      error: "not-snapshot",
    });
    const snapshot = { version: 1, kind: "project-knowledge", title: "Source project" };
    expect(parseProjectKnowledgeSnapshotFile(JSON.stringify(snapshot))).toEqual({
      ok: true,
      snapshot,
    });
  });
});

describe("project knowledge snapshot import mode", () => {
  it("defaults to replace for an empty target and merge for a non-empty target", () => {
    expect(snapshotTargetIsEmpty(inspection())).toBe(true);
    expect(snapshotDefaultImportMode(inspection())).toBe("replace");
    expect(snapshotDefaultImportMode(inspection({ memories: 1 }))).toBe("merge");
    expect(snapshotDefaultImportMode(inspection({ wikiPages: 1 }))).toBe("merge");
  });

  it("marks a merge as adding nothing when every memory and artifact is already there", () => {
    expect(snapshotMergeAddsNothing(inspection({}, { memories: 0, artifacts: 0 }))).toBe(true);
    expect(snapshotMergeAddsNothing(inspection({}, { memories: 1, artifacts: 0 }))).toBe(false);
    expect(snapshotMergeAddsNothing(inspection({}, { memories: 0, artifacts: 1 }))).toBe(false);
  });
});
