import type { ProjectKnowledgeSnapshot } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultProjectKnowledgeImportMode,
  isProjectKnowledgeTargetEmpty,
  parseProjectKnowledgeSnapshotText,
  projectKnowledgeSnapshotFilename,
  serializeProjectKnowledgeSnapshot,
  snapshotTableCounts,
} from "./projectKnowledgeTeleport.logic";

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

describe("projectKnowledgeSnapshotFilename", () => {
  it("slugifies the title and uses the UTC date", () => {
    expect(projectKnowledgeSnapshotFilename("Café Notes!", new Date("2026-12-17T23:30:00Z"))).toBe(
      "cafe-notes-knowledge-2026-12-17.json",
    );
  });

  it("falls back to project when the title has no usable characters", () => {
    expect(projectKnowledgeSnapshotFilename("...", new Date("2026-01-02T00:00:00Z"))).toBe(
      "project-knowledge-2026-01-02.json",
    );
  });
});

describe("parseProjectKnowledgeSnapshotText", () => {
  it("accepts a project knowledge snapshot", () => {
    const parsed = parseProjectKnowledgeSnapshotText(serializeProjectKnowledgeSnapshot(snapshot));
    expect(parsed).toEqual({ ok: true, snapshot });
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

describe("snapshot counts and default mode", () => {
  it("counts the portable tables", () => {
    expect(snapshotTableCounts(snapshot)).toEqual({ memories: 2, artifacts: 1, wikiPages: 3 });
  });

  it("defaults to replace on an empty target and merge otherwise", () => {
    expect(isProjectKnowledgeTargetEmpty({ memories: 0, artifacts: 0, wikiPages: 0 })).toBe(true);
    expect(defaultProjectKnowledgeImportMode({ memories: 0, artifacts: 0, wikiPages: 0 })).toBe(
      "replace",
    );
    expect(defaultProjectKnowledgeImportMode({ memories: 0, artifacts: 0, wikiPages: 1 })).toBe(
      "merge",
    );
  });
});
