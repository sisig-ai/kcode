import type { SuiteMemoryEntry, SuiteMemoryOrigin } from "@kcode/contracts";
import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, type Msg } from "gt-react";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ArtifactsPanel, type KnowledgeArtifactsSource } from "./ArtifactsPanel";
import { InlineProse } from "./InlineProse";
import { MemoriesPanel, type KnowledgeMemoriesSource } from "./MemoriesPanel";

const environmentId = EnvironmentId.make("environment-knowledge");
const projectId = ProjectId.make("project-knowledge");

const ENTRIES: ReadonlyArray<SuiteMemoryEntry> = [
  {
    key: "style",
    text: "Use tabs.",
    kind: "preference",
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: null,
    origin: "owner",
    versions: 2,
  },
  {
    key: "stack",
    text: "The stack is TypeScript and React.",
    kind: "fact",
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: null,
    origin: "coordinator",
    versions: 0,
  },
];

const ARTIFACTS = [
  {
    name: "plan.md",
    revision: 4,
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: null,
    size: 18,
  },
];

const ORIGIN_LABELS: Record<SuiteMemoryOrigin, string | Msg> = {
  owner: msg("You"),
  coordinator: msg("Maestro"),
  member: msg("Thread"),
};

it("renders and mutates memories through a source", async () => {
  const loadMemories = vi.fn(async () =>
    AsyncResult.success({ entries: ENTRIES, total: ENTRIES.length, hasMore: false }),
  );
  const writeMemory = vi.fn(async () => AsyncResult.success({ entry: ENTRIES[0], total: 2 }));
  const forgetMemory = vi.fn(async () => AsyncResult.success({ removed: true, total: 1 }));
  const undoMemory = vi.fn(async () => AsyncResult.success({ entry: ENTRIES[0] }));
  const source: KnowledgeMemoriesSource = {
    environmentId,
    scopeKey: projectId,
    memoryVersion: 1,
    filterPlaceholder: "Filter memories",
    emptyText: "No memories yet.",
    errorText: "Couldn't load memories.",
    originLabels: ORIGIN_LABELS,
    helperText: <p>Entries you wrote are protected.</p>,
    canCorrect: true,
    canUndo: true,
    canForget: true,
    loadMemories,
    writeMemory,
    forgetMemory,
    undoMemory,
  };

  await using screen = await render(<MemoriesPanel source={source} />);
  await expect.element(screen.getByText("The stack is TypeScript and React.")).toBeVisible();
  await expect.element(screen.getByText("Entries you wrote are protected.")).toBeVisible();
  await expect.element(screen.getByText("Maestro")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Forget style" }));
  expect(forgetMemory).toHaveBeenCalledWith({ key: "style" });

  await userEvent.click(screen.getByRole("button", { name: "Correct style" }));
  const correction = screen.getByRole("textbox", { name: "Correction for style" });
  await userEvent.clear(correction);
  await userEvent.fill(correction, "Use spaces.");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(writeMemory).toHaveBeenCalledWith({
    key: "style",
    text: "Use spaces.",
    kind: "preference",
  });

  await userEvent.click(screen.getByRole("button", { name: "Undo style" }));
  expect(undoMemory).toHaveBeenCalledWith({ key: "style" });
  await vi.waitFor(() => expect(loadMemories).toHaveBeenCalledTimes(4));
});

it("uses the source's copy and origin labels for the Suite scope", async () => {
  const source: KnowledgeMemoriesSource = {
    environmentId,
    scopeKey: "suite-one",
    memoryVersion: 1,
    filterPlaceholder: "Filter memories",
    emptyText: "No memories yet.",
    errorText: "Couldn't load memories.",
    originLabels: {
      owner: msg("You"),
      coordinator: msg("Suite agent"),
      member: msg("Thread"),
    },
    canCorrect: true,
    canUndo: true,
    canForget: true,
    loadMemories: async () => AsyncResult.success({ entries: ENTRIES, total: 2, hasMore: false }),
    writeMemory: async () => AsyncResult.success({}),
    forgetMemory: async () => AsyncResult.success({}),
    undoMemory: async () => AsyncResult.success({}),
  };
  await using screen = await render(<MemoriesPanel source={source} />);
  await expect.element(screen.getByText("Suite agent")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Entries you wrote are protected.");
});

function ArtifactsHarness({
  source: base,
}: {
  readonly source: Omit<KnowledgeArtifactsSource, "selected" | "onSelectedChange">;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  return <ArtifactsPanel source={{ ...base, selected, onSelectedChange: setSelected }} />;
}

it("renders and mutates artifacts through a source", async () => {
  const readArtifact = vi.fn(async ({ name }: { readonly name: string }) =>
    AsyncResult.success({
      ...ARTIFACTS[0]!,
      name,
      content: "Step one",
    }),
  );
  const writeArtifact = vi.fn(
    async ({ name, content }: { readonly name: string; readonly content: string }) =>
      AsyncResult.success({ ...ARTIFACTS[0]!, name, content }),
  );
  const deleteArtifact = vi.fn(async () => AsyncResult.success({ removed: true }));
  const source: Omit<KnowledgeArtifactsSource, "selected" | "onSelectedChange"> = {
    environmentId,
    scopeKey: projectId,
    artifacts: ARTIFACTS,
    emptyText: "No artifacts yet.",
    canWrite: true,
    canDelete: true,
    readArtifact,
    writeArtifact,
    deleteArtifact,
  };

  await using screen = await render(<ArtifactsHarness source={source} />);
  await userEvent.click(screen.getByRole("button", { name: /plan\.md/ }));
  await expect.element(screen.getByText("Step one")).toBeVisible();
  expect(readArtifact).toHaveBeenCalledWith({ name: "plan.md" });

  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const editor = screen.getByRole("textbox", { name: "Artifact content" });
  await userEvent.clear(editor);
  await userEvent.fill(editor, "Step two");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(writeArtifact).toHaveBeenCalledWith({
    name: "plan.md",
    content: "Step two",
    expectedRevision: 4,
  });

  await userEvent.click(screen.getByRole("button", { name: "Delete artifact" }));
  await userEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(deleteArtifact).toHaveBeenCalledWith({ name: "plan.md" });
  await expect.element(screen.getByRole("button", { name: /plan\.md/ })).toBeVisible();
});

it("renders inline code and bold and keeps other markers literal", async () => {
  await using screen = await render(
    <InlineProse text="Run `vp check` for **`PK-030`** and **all** *cards*, 2 ** 3" />,
  );
  const code = screen.container.querySelector("code");
  expect(code?.textContent).toBe("vp check");
  const strong = screen.container.querySelector("strong");
  expect(strong?.querySelector("code")?.textContent).toBe("PK-030");
  expect(screen.container.textContent).toContain("*cards*");
  expect(screen.container.textContent).toContain("2 ** 3");
});

it("filters artifacts and shows No matches", async () => {
  const artifacts = Array.from({ length: 6 }, (_, index) => ({
    ...ARTIFACTS[0]!,
    name: `artifact-${index + 1}.md`,
    revision: index + 1,
    size: 18 * (index + 1),
  }));
  const source: Omit<KnowledgeArtifactsSource, "selected" | "onSelectedChange"> = {
    environmentId,
    scopeKey: projectId,
    artifacts,
    emptyText: "No artifacts yet.",
    canWrite: true,
    canDelete: true,
    readArtifact: vi.fn(async ({ name }: { readonly name: string }) =>
      AsyncResult.success({ ...artifacts[0]!, name, content: "Body" }),
    ),
    writeArtifact: vi.fn(
      async ({ name, content }: { readonly name: string; readonly content: string }) =>
        AsyncResult.success({ ...artifacts[0]!, name, content }),
    ),
    deleteArtifact: vi.fn(async () => AsyncResult.success({ removed: true })),
  };
  const container = document.createElement("div");
  container.style.cssText = "display: flex; flex-direction: column; width: 400px; height: 600px;";
  await using screen = await render(<ArtifactsHarness source={source} />, { container });

  const filter = screen.getByRole("textbox", { name: "Filter artifacts" });
  await userEvent.type(filter, "artifact-2");
  await expect.element(screen.getByRole("button", { name: /artifact-2\.md/ })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /artifact-1\.md/ }))
    .not.toBeInTheDocument();

  await userEvent.clear(filter);
  await userEvent.type(filter, "no such artifact");
  await expect.element(screen.getByText("No matches")).toBeVisible();
});

it("keeps the artifact list beside the reader in a wide panel", async () => {
  const artifacts = [ARTIFACTS[0]!, { ...ARTIFACTS[0]!, name: "notes.md", revision: 2, size: 12 }];
  const readArtifact = vi.fn(async ({ name }: { readonly name: string }) =>
    AsyncResult.success({
      ...ARTIFACTS[0]!,
      name,
      content: name === "plan.md" ? "Step one" : "Notes body",
    }),
  );
  const source: Omit<KnowledgeArtifactsSource, "selected" | "onSelectedChange"> = {
    environmentId,
    scopeKey: projectId,
    artifacts,
    emptyText: "No artifacts yet.",
    canWrite: true,
    canDelete: true,
    readArtifact,
    writeArtifact: vi.fn(
      async ({ name, content }: { readonly name: string; readonly content: string }) =>
        AsyncResult.success({ ...ARTIFACTS[0]!, name, content }),
    ),
    deleteArtifact: vi.fn(async () => AsyncResult.success({ removed: true })),
  };
  const container = document.createElement("div");
  container.style.cssText = "display: flex; flex-direction: column; width: 900px; height: 600px;";
  await using screen = await render(<ArtifactsHarness source={source} />, { container });

  await expect.element(screen.getByText("Select an artifact")).toBeVisible();
  const planRow = screen.getByRole("button", { name: /plan\.md/ });
  const planRowElement = planRow.element();
  await userEvent.click(planRow);
  await expect.element(screen.getByText("Step one")).toBeVisible();
  const row = screen.getByRole("button", { name: /plan\.md/ });
  await expect.element(row).toBeVisible();
  expect(row.element().getAttribute("aria-current")).toBe("true");

  readArtifact.mockClear();
  await userEvent.click(planRow);
  expect(readArtifact).not.toHaveBeenCalled();
  await expect.element(screen.getByText("Step one")).toBeVisible();
  await expect.element(screen.getByText("Loading")).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Delete artifact" }));
  await expect.element(screen.getByText("Delete artifact?")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /notes\.md/ }));
  await expect.element(screen.getByText("Notes body")).toBeVisible();
  await expect.element(screen.getByText("Delete artifact?")).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Delete artifact" }));
  await expect.element(screen.getByText("Delete artifact?")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "New artifact" }));
  await expect.element(screen.getByRole("textbox", { name: "Artifact name" })).toBeVisible();
  await expect.element(screen.getByText("Delete artifact?")).not.toBeInTheDocument();
  expect(planRowElement.closest("[inert]")).not.toBeNull();
  expect(planRowElement.closest("[inert]")?.className).toMatch(/\bopacity-\d+\b/);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(planRowElement.closest("[inert]")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const editor = screen.getByRole("textbox", { name: "Artifact content" });
  await userEvent.type(editor, " draft");
  expect(planRowElement.closest("[inert]")).not.toBeNull();
  expect(planRowElement.closest("[inert]")?.className).toMatch(/\bopacity-\d+\b/);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(planRowElement.closest("[inert]")).toBeNull();
  await expect.element(screen.getByText("Notes body")).toBeVisible();
});
