import { ProjectKnowledgeError, type ProjectKnowledgeSnapshot } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultProjectKnowledgeImportMode,
  formatSnapshotFileDate,
  importProjectKnowledgeSnapshotErrorMessage,
  inspectProjectKnowledgeSnapshotErrorMessage,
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

  it("formats the date as an ISO day", () => {
    expect(formatSnapshotFileDate(new Date("2026-03-04T12:00:00Z"))).toBe("2026-03-04");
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

describe("snapshot error messages", () => {
  it("maps inspection error codes", () => {
    expect(
      inspectProjectKnowledgeSnapshotErrorMessage(
        new ProjectKnowledgeError({ message: "x", code: "digest-mismatch" }),
      ),
    ).toContain("damaged or was edited");
    expect(
      inspectProjectKnowledgeSnapshotErrorMessage(
        new ProjectKnowledgeError({ message: "x", code: "malformed-snapshot" }),
      ),
    ).toContain("not a valid project knowledge snapshot");
    expect(
      inspectProjectKnowledgeSnapshotErrorMessage(
        new ProjectKnowledgeError({ message: "x", code: "not-found" }),
      ),
    ).toContain("no longer exists");
    expect(inspectProjectKnowledgeSnapshotErrorMessage(new Error("server said no"))).toBe(
      "server said no",
    );
  });

  it("maps import error codes", () => {
    expect(
      importProjectKnowledgeSnapshotErrorMessage(
        new ProjectKnowledgeError({ message: "x", code: "wiki-run-in-progress" }),
      ),
    ).toContain("wiki run is in progress");
    expect(
      importProjectKnowledgeSnapshotErrorMessage(
        new ProjectKnowledgeError({ message: "x", code: "cap-exceeded" }),
      ),
    ).toContain("200 memory entries or 100 Artifacts");
    expect(importProjectKnowledgeSnapshotErrorMessage(new Error("server said no"))).toBe(
      "server said no",
    );
  });
});
