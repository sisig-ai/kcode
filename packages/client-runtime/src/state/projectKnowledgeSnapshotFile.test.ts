// oxlint-disable effecttsgo/global-date -- Fixed instants keep file-name date assertions deterministic.
import type { ProjectKnowledgeSnapshot } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultProjectKnowledgeImportMode,
  parseProjectKnowledgeSnapshotText,
  projectKnowledgeErrorCode,
  projectKnowledgeMergeAddsNothing,
  projectKnowledgeSnapshotFileName,
  projectKnowledgeSnapshotFileTooLarge,
  projectKnowledgeTargetIsEmpty,
  snapshotTableCounts,
} from "./projectKnowledgeSnapshotFile.ts";

const snapshot: ProjectKnowledgeSnapshot = {
  version: 1,
  kind: "project-knowledge",
  title: "Web App",
  repository: { canonicalKey: "github.com/example/web-app" },
  exportedAt: "2026-12-17T10:00:00.000Z",
  tables: {
    project_memories: [{ key: "style" }, { key: "stack" }],
    project_artifacts: [{ name: "plan.md" }],
    project_wiki_pages: [{ slug: "index" }, { slug: "setup" }, { slug: "faq" }],
  },
  digest: "abc",
};

describe("projectKnowledgeSnapshotFileName", () => {
  it("slugifies the title and uses the UTC date", () => {
    expect(projectKnowledgeSnapshotFileName("Café Notes!", new Date("2026-12-17T23:30:00Z"))).toBe(
      "cafe-notes-knowledge-2026-12-17.json",
    );
    expect(projectKnowledgeSnapshotFileName("Проект знаний", "2026-12-17T10:00:00.000Z")).toBe(
      "проект-знаний-knowledge-2026-12-17.json",
    );
  });

  it("falls back to project when the title has no usable characters", () => {
    expect(projectKnowledgeSnapshotFileName("...", "2026-01-02T00:00:00Z")).toBe(
      "project-knowledge-2026-01-02.json",
    );
  });

  it("falls back to the zero date when the exported date is unparseable", () => {
    expect(projectKnowledgeSnapshotFileName("Notes", "not a date")).toBe(
      "notes-knowledge-0000-00-00.json",
    );
  });
});

describe("parseProjectKnowledgeSnapshotText", () => {
  it("accepts a project knowledge snapshot", () => {
    expect(parseProjectKnowledgeSnapshotText(JSON.stringify(snapshot))).toEqual({
      ok: true,
      snapshot,
    });
  });

  it("rejects invalid JSON and other JSON values", () => {
    expect(parseProjectKnowledgeSnapshotText("{")).toEqual({
      ok: false,
      reason: "invalid-json",
    });
    expect(parseProjectKnowledgeSnapshotText('{"kind":"theme"}')).toEqual({
      ok: false,
      reason: "not-snapshot",
    });
    expect(parseProjectKnowledgeSnapshotText("[]")).toEqual({
      ok: false,
      reason: "not-snapshot",
    });
  });
});

describe("snapshot counts and import mode", () => {
  it("counts the portable tables", () => {
    expect(snapshotTableCounts(snapshot)).toEqual({ memories: 2, artifacts: 1, wikiPages: 3 });
  });

  it("defaults to replace on an empty target and merge otherwise", () => {
    expect(projectKnowledgeTargetIsEmpty({ memories: 0, artifacts: 0, wikiPages: 0 })).toBe(true);
    expect(projectKnowledgeTargetIsEmpty({ memories: 1, artifacts: 0, wikiPages: 0 })).toBe(false);
    expect(defaultProjectKnowledgeImportMode({ memories: 0, artifacts: 0, wikiPages: 0 })).toBe(
      "replace",
    );
    expect(defaultProjectKnowledgeImportMode({ memories: 0, artifacts: 0, wikiPages: 1 })).toBe(
      "merge",
    );
  });

  it("marks a merge as adding nothing when every memory and artifact is already there", () => {
    expect(projectKnowledgeMergeAddsNothing({ memories: 0, artifacts: 0 })).toBe(true);
    expect(projectKnowledgeMergeAddsNothing({ memories: 1, artifacts: 0 })).toBe(false);
    expect(projectKnowledgeMergeAddsNothing({ memories: 0, artifacts: 1 })).toBe(false);
  });
});

describe("projectKnowledgeSnapshotFileTooLarge", () => {
  it("accepts files up to 64 MB and rejects larger ones", () => {
    const limit = 64 * 1024 * 1024;
    expect(projectKnowledgeSnapshotFileTooLarge(limit)).toBe(false);
    expect(projectKnowledgeSnapshotFileTooLarge(limit + 1)).toBe(true);
  });
});

describe("projectKnowledgeErrorCode", () => {
  it("extracts a known ProjectKnowledgeError code", () => {
    expect(projectKnowledgeErrorCode({ code: "digest-mismatch", message: "bad" })).toBe(
      "digest-mismatch",
    );
    expect(projectKnowledgeErrorCode({ code: "unknown" })).toBeNull();
    expect(projectKnowledgeErrorCode(null)).toBeNull();
  });
});
