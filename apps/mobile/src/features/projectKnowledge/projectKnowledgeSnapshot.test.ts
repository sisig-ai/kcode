import type { ProjectKnowledgeSnapshotInspection } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import {
  parseProjectKnowledgeSnapshotFile,
  projectKnowledgeSnapshotFileName,
  snapshotDefaultImportMode,
  snapshotErrorMessage,
  snapshotFileErrorMessage,
  snapshotImportConfirmation,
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
  it("names the file after the project title slug and export date", () => {
    expect(projectKnowledgeSnapshotFileName("My Project!", "2026-12-17T10:00:00.000Z")).toBe(
      "my-project-knowledge-2026-12-17.json",
    );
    expect(projectKnowledgeSnapshotFileName("Café 🚀", "2026-12-17T10:00:00.000Z")).toBe(
      "cafe-knowledge-2026-12-17.json",
    );
    expect(projectKnowledgeSnapshotFileName("🚀", "2026-12-17T10:00:00.000Z")).toBe(
      "project-knowledge-2026-12-17.json",
    );
  });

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

  it("explains an invalid JSON file and a non-snapshot file differently", () => {
    expect(snapshotFileErrorMessage("invalid-json", m)).toBe("That file is not valid JSON.");
    expect(snapshotFileErrorMessage("not-snapshot", m)).toBe(
      "That file is not a project knowledge snapshot.",
    );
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

describe("project knowledge snapshot errors", () => {
  it("picks a specific message for each server error code", () => {
    const messages = {
      "not-found": "That project no longer exists.",
      "malformed-snapshot": "This file is not a valid project knowledge snapshot.",
      "digest-mismatch":
        "This snapshot is damaged or was changed after it was exported, so nothing was imported.",
      "wiki-run-in-progress":
        "A wiki run is in progress for this project. Try again when it finishes.",
      "cap-exceeded": "This import would exceed this project's knowledge limits.",
    } as const;
    for (const [code, message] of Object.entries(messages)) {
      expect(snapshotErrorMessage({ code, message: "server text" }, m)).toBe(message);
    }
  });

  it("falls back to the error message, then to a retry hint", () => {
    expect(snapshotErrorMessage({ message: "The connection dropped." }, m)).toBe(
      "The connection dropped.",
    );
    expect(snapshotErrorMessage({}, m)).toBe("Try again in a moment.");
  });

  it("confirms the written counts and notes background indexing", () => {
    expect(snapshotImportConfirmation({ memories: 2, artifacts: 1, wikiPages: 3 }, m)).toBe(
      "Memory entries: 2. Artifacts: 1. Wiki pages: 3. Search indexing continues in the background.",
    );
  });
});
