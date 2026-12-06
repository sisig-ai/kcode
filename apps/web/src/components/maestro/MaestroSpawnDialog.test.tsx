import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  MAESTRO_SPAWN_AUTO_MODEL,
  MaestroSpawnFields,
  initialMaestroSpawnFormState,
  resolveMaestroSpawnMessage,
} from "./MaestroSpawnDialog";
import type { ProviderInstanceEntry } from "~/providerInstances";

vi.mock("gt-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react")>();
  const format = (value: unknown) =>
    typeof value === "object" && value !== null ? Object.values(value).join(" ") : String(value);
  const gt = (strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) =>
    strings.reduce(
      (out, part, index) => `${out}${part}${index < values.length ? format(values[index]) : ""}`,
      "",
    );
  return {
    ...actual,
    T: ({ children }: { readonly children?: React.ReactNode }) => children,
    useGT: () => gt,
    useMessages: () => actual.mFallback,
  };
});

const env = "env-local" as EnvironmentId;

const projects: ReadonlyArray<EnvironmentProject> = [
  {
    environmentId: env,
    id: "flappy" as ProjectId,
    title: "Flappy",
    workspaceRoot: "/work/flappy",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    environmentId: env,
    id: "kcode" as ProjectId,
    title: "KCode",
    workspaceRoot: "/work/kcode",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const entries = [
  { instanceId: "claudeAgent", displayName: "Claude Code" },
] as unknown as ReadonlyArray<ProviderInstanceEntry>;

const modelOptionsByInstance = new Map([
  ["claudeAgent", [{ slug: "claude-opus-4-6", name: "Opus 4.6" }]],
]) as unknown as ReadonlyMap<
  import("@kcode/contracts").ProviderInstanceId,
  ReadonlyArray<import("../chat/providerIconUtils").ModelEsque>
>;

describe("MaestroSpawnFields", () => {
  it("defaults to the first project, Maestro-chosen model and supervised mode", () => {
    const state = initialMaestroSpawnFormState(projects);
    const markup = renderToStaticMarkup(
      <MaestroSpawnFields
        state={state}
        onChange={vi.fn()}
        projects={projects}
        entries={entries}
        modelOptionsByInstance={modelOptionsByInstance}
      />,
    );

    expect(state.model).toBe(MAESTRO_SPAWN_AUTO_MODEL);
    expect(state.runtimeMode).toBe("approval-required");
    expect(markup).toContain("Flappy");
    expect(markup).toContain("Maestro decides");
    expect(markup).toContain("Supervised");
    expect(markup).toContain('placeholder="Fix the failing test in the sidebar suite"');
  });

  it("points at adding a project when the machine has none", () => {
    const markup = renderToStaticMarkup(
      <MaestroSpawnFields
        state={initialMaestroSpawnFormState([])}
        onChange={vi.fn()}
        projects={[]}
        entries={entries}
        modelOptionsByInstance={modelOptionsByInstance}
      />,
    );

    expect(markup).toContain("No projects on this machine yet");
  });
});

describe("resolveMaestroSpawnMessage", () => {
  it("composes one instruction for Maestro from the form state", () => {
    const message = resolveMaestroSpawnMessage({
      state: {
        projectId: "kcode",
        model: "claudeAgent|claude-opus-4-6",
        runtimeMode: "approval-required",
        prompt: "Split the sidebar into two panels.",
      },
      projects,
      entries,
      modelOptionsByInstance,
    });

    expect(message).toBe(
      'Spawn a thread in the "KCode" project (kcode) using Claude Code / Opus 4.6 with runtime mode approval-required, then report its thread link.\n\nSplit the sidebar into two panels.',
    );
  });

  it("lets Maestro choose the model when the picker stays on auto", () => {
    const message = resolveMaestroSpawnMessage({
      state: {
        projectId: "flappy",
        model: MAESTRO_SPAWN_AUTO_MODEL,
        runtimeMode: "auto-accept-edits",
        prompt: "Build the game.",
      },
      projects,
      entries,
      modelOptionsByInstance,
    });

    expect(message).toBe(
      'Spawn a thread in the "Flappy" project (flappy) with runtime mode auto-accept-edits, then report its thread link.\n\nBuild the game.',
    );
  });

  it("refuses to compose without a prompt", () => {
    expect(
      resolveMaestroSpawnMessage({
        state: { ...initialMaestroSpawnFormState(projects), prompt: "   " },
        projects,
        entries,
        modelOptionsByInstance,
      }),
    ).toBeNull();
  });

  it("refuses to compose with no project to spawn into", () => {
    expect(
      resolveMaestroSpawnMessage({
        state: { ...initialMaestroSpawnFormState([]), prompt: "Something" },
        projects: [],
        entries,
        modelOptionsByInstance,
      }),
    ).toBeNull();
  });
});
