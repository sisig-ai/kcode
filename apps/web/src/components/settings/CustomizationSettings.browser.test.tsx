import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  EnvironmentId,
  type AgentInstructions,
  type GlobalSkill,
  type GlobalSkillListResult,
} from "@kcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { CustomizationSettings } from "./CustomizationSettings";

const environmentId = EnvironmentId.make("laptop");

const instructions: AgentInstructions = {
  content: "Answer in plain English.",
  replaceGlobal: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
};

const skill: GlobalSkill = {
  slug: "deploy-check",
  name: "Deploy check",
  description: "Verify the deploy before shipping",
  content: "1. Run the checks",
  enabled: true,
  revision: 3,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  createdByThreadId: null,
  updatedByThreadId: null,
  sourceEnvironmentId: environmentId,
  useCount: 2,
  lastUsedAt: null,
};

const secondSkill: GlobalSkill = {
  ...skill,
  slug: "release-notes",
  name: "Release notes",
  description: "Draft the release notes",
  revision: 1,
  useCount: 0,
};

const state = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  saveInstructions: vi.fn(),
}));

let skillsAtom: Atom.Writable<AsyncResult.AsyncResult<GlobalSkillListResult>>;
let instructionsAtom: Atom.Writable<AsyncResult.AsyncResult<AgentInstructions>>;
let permissionAtom: Atom.Writable<boolean>;

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      globalSkillsLive: (() => skillsAtom) as never,
      agentInstructionsLive: (() => instructionsAtom) as never,
      createGlobalSkill: {
        ...actual.serverEnvironment.createGlobalSkill,
        run: state.create,
        permissionAtom: () => permissionAtom,
      },
      updateGlobalSkill: {
        ...actual.serverEnvironment.updateGlobalSkill,
        run: state.update,
        permissionAtom: () => permissionAtom,
      },
      deleteGlobalSkill: {
        ...actual.serverEnvironment.deleteGlobalSkill,
        run: state.remove,
        permissionAtom: () => permissionAtom,
      },
      updateAgentInstructions: {
        ...actual.serverEnvironment.updateAgentInstructions,
        run: state.saveInstructions,
        permissionAtom: () => permissionAtom,
      },
    },
  };
});

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    target: { environmentId },
    targets: [{ environmentId }],
  })) as never,
}));

function setup(skills: ReadonlyArray<GlobalSkill> = [skill]) {
  state.create.mockReset().mockReturnValue(Effect.succeed({ skill }));
  state.update.mockReset().mockReturnValue(Effect.succeed({ skill }));
  state.remove.mockReset().mockReturnValue(Effect.succeed({ slug: skill.slug, deleted: true }));
  state.saveInstructions.mockReset().mockReturnValue(Effect.succeed({ instructions }));
  skillsAtom = Atom.make<AsyncResult.AsyncResult<GlobalSkillListResult>>(
    AsyncResult.success({ skills: [...skills] }),
  );
  instructionsAtom = Atom.make<AsyncResult.AsyncResult<AgentInstructions>>(
    AsyncResult.success(instructions),
  );
  permissionAtom = Atom.make(true);
}

async function renderPage() {
  const registry = AtomRegistry.make();
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <CustomizationSettings />
      <ConfirmDialogHost />
    </RegistryContext.Provider>,
  );
  return { registry, screen };
}

describe("CustomizationSettings", () => {
  it("renders the live list and filters it by search", async () => {
    setup([skill, secondSkill]);
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await expect.element(screen.getByText("Deploy check")).toBeVisible();
    await expect.element(screen.getByText("deploy-check")).toBeVisible();
    await expect.element(screen.getByText("Used 2 times")).toBeVisible();

    const search = screen.getByRole("searchbox", { name: "Search Global Skills" });
    await userEvent.fill(search, "release");
    await expect.element(screen.getByText("Release notes")).toBeVisible();
    expect(screen.getByText("Deploy check").query()).toBeNull();

    await userEvent.fill(search, "nothing matches");
    await expect.element(page.getByText("No Global Skills match your search.")).toBeVisible();
  });

  it("creates a skill with a slug derived from its name", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.click(screen.getByRole("button", { name: "New skill" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Deploy check 2");
    await expect.element(page.getByRole("textbox", { name: "Slug" })).toHaveValue("deploy-check-2");
    await userEvent.fill(page.getByRole("textbox", { name: "Instructions" }), "Run the checks");
    await userEvent.click(page.getByRole("button", { name: "Create skill" }));
    await vi.waitFor(() =>
      expect(state.create).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          slug: "deploy-check-2",
          name: "Deploy check 2",
          description: "",
          content: "Run the checks",
          enabled: true,
        },
      }),
    );
  });

  it("saves an edit with the revision it loaded", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.click(screen.getByRole("button", { name: "Actions for Deploy check" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Edit", exact: true }));
    await expect.element(page.getByRole("textbox", { name: "Slug" })).toHaveValue("deploy-check");
    await userEvent.fill(page.getByRole("textbox", { name: "Description" }), "Verify the release");
    await userEvent.click(page.getByRole("button", { name: "Save skill" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          slug: "deploy-check",
          name: "Deploy check",
          description: "Verify the release",
          content: "1. Run the checks",
          enabled: true,
          expectedRevision: 3,
        },
      }),
    );
  });

  it("toggles a skill off with its revision", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.click(screen.getByRole("switch", { name: "Enable Deploy check" }));
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { slug: "deploy-check", enabled: false, expectedRevision: 3 },
      }),
    );
  });

  it("deletes only after confirmation, including after cancelling", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.click(screen.getByRole("button", { name: "Actions for Deploy check" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Deploy check" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Deploy check" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { slug: "deploy-check", expectedRevision: 3 },
      }),
    );
  });

  it("shows a skill that the live stream adds", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await expect.element(screen.getByText("Deploy check")).toBeVisible();
    expect(screen.getByText("Release notes").query()).toBeNull();
    await act(() =>
      registry.set(skillsAtom, AsyncResult.success({ skills: [skill, secondSkill] })),
    );
    await expect.element(screen.getByText("Release notes")).toBeVisible();
  });

  it("shows the empty state with the New skill button", async () => {
    setup([]);
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await expect.element(page.getByText("No Global Skills yet.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "New skill" })).toBeVisible();
  });
});

describe("Agent Instructions", () => {
  it("shows the saved instructions", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await expect.element(page.getByText("Agent Instructions", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("textbox", { name: "Agent Instructions" }))
      .toHaveValue("Answer in plain English.");
    await expect
      .element(
        screen.getByRole("checkbox", {
          name: "Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers",
        }),
      )
      .not.toBeChecked();
  });

  it("saves typed instructions when the field loses focus", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Agent Instructions" }),
      "Run the tests before you finish.",
    );
    await userEvent.tab();
    await vi.waitFor(() =>
      expect(state.saveInstructions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { content: "Run the tests before you finish.", replaceGlobal: false },
      }),
    );
  });

  it("saves the replace flag immediately with the current instructions", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers",
      }),
    );
    await vi.waitFor(() =>
      expect(state.saveInstructions).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { content: "Answer in plain English.", replaceGlobal: true },
      }),
    );
  });

  it("shows instructions that another client saves", async () => {
    setup();
    const { registry, screen } = await renderPage();
    await using _screen = screen;
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await expect
      .element(screen.getByRole("textbox", { name: "Agent Instructions" }))
      .toHaveValue("Answer in plain English.");
    await act(() =>
      registry.set(
        instructionsAtom,
        AsyncResult.success({ ...instructions, content: "Answer in Spanish." }),
      ),
    );
    await expect
      .element(screen.getByRole("textbox", { name: "Agent Instructions" }))
      .toHaveValue("Answer in Spanish.");
  });
});
