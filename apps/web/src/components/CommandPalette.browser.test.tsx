import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProjectId,
  SuiteId,
  ThreadId,
  type WikiIndex,
} from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { __setSuitesForTests } from "../state/suites";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const EMPTY_WIKI_INDEX: WikiIndex = {
  enabled: true,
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

const entities = vi.hoisted(() => ({
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  suites: [] as ReadonlyArray<ScopedSuite>,
  wikiIndexResult: null as WikiIndex | null,
  wikiIndex: vi.fn(),
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@kcode/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@kcode/contracts");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});
vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
}));
vi.mock("../state/use-atom-command", async (original) => {
  const actual = await original<typeof import("../state/use-atom-command")>();
  return {
    ...actual,
    useAtomCommand: ((command: { readonly label?: string }, options: never) => {
      const runner = actual.useAtomCommand(command as never, options);
      return command.label === "environment-data:suites:wiki-index" ? entities.wikiIndex : runner;
    }) as never,
  };
});

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.suites = state.suites ?? [];
  entities.wikiIndexResult = state.wikiIndexResult ?? null;
  entities.wikiIndex.mockReset();
  entities.wikiIndex.mockImplementation(async () =>
    AsyncResult.success(entities.wikiIndexResult ?? EMPTY_WIKI_INDEX),
  );
  __setSuitesForTests(entities.suites);
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
}

function makeSuiteFixture(overrides: Partial<ScopedSuite> = {}): ScopedSuite {
  return {
    id: SuiteId.make("suite-1"),
    title: "Suite",
    slug: "suite-1",
    goal: "Ship the thing",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make("coordinator-1"),
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
    environmentId: EnvironmentId.make("local"),
    ...overrides,
  };
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("CommandPalette open intents", () => {
  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it("finds Suites, wiki pages, suite threads, standalone threads, and projects, and opens a wiki page with Enter", async () => {
    using stack = new DisposableStack();
    stack.defer(() => __setSuitesForTests(null));
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("apollo-project");
    const suiteThreadId = ThreadId.make("apollo-implementation");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Apollo Project",
          workspaceRoot: "/work/apollo",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: suiteThreadId,
          environmentId,
          projectId,
          title: "Apollo implementation",
        }),
        makeThreadFixture({
          id: ThreadId.make("apollo-exploration"),
          environmentId,
          projectId,
          title: "Apollo exploration",
        }),
      ],
      suites: [
        makeSuiteFixture({
          id: SuiteId.make("apollo-program"),
          title: "Apollo Program",
          slug: "apollo-program",
          environmentId,
          members: [
            {
              environmentId,
              threadId: suiteThreadId,
              title: "Apollo implementation",
              source: "launched",
              addedAt: "2026-03-01T00:00:00.000Z",
            },
          ],
          wiki: {
            enabled: true,
            pageCount: 1,
            lastRunAt: null,
            lastRunState: null,
            stamp: "stamp-apollo",
          },
        }),
      ],
      wikiIndexResult: {
        ...EMPTY_WIKI_INDEX,
        pages: [
          {
            pageId: "page-onboarding",
            slug: "onboarding",
            title: "Apollo onboarding",
            category: "Guides",
            summary: "How Apollo onboarding works",
            revision: 1,
            updatedAt: "2026-03-05T00:00:00.000Z",
            sourceCount: 1,
            generated: false,
          },
        ],
        categories: ["Guides"],
      },
    });
    await using screen = await render(
      <AppAtomRegistryProvider>
        <CommandPalette>{null}</CommandPalette>
      </AppAtomRegistryProvider>,
    );

    openCommandPalette();
    const input = page.getByPlaceholder(/Search threads/u);
    await expect.element(input).toBeVisible();
    await userEvent.fill(input, "Apollo");

    const suiteThread = page.getByRole("option", { name: /Apollo implementation/u });
    await expect.element(suiteThread).toBeVisible();
    await expect.element(suiteThread).toMatchTextContent("Apollo Program");
    await expect.element(suiteThread).toMatchTextContent("Apollo Project");

    const standaloneThread = page.getByRole("option", { name: /Apollo exploration/u });
    await expect.element(standaloneThread).toBeVisible();
    expect(standaloneThread.element().textContent).not.toContain("Apollo Program");

    await expect.element(page.getByRole("option", { name: /Wiki · 1 page/u })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Apollo onboarding/u })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /\/work\/apollo/u })).toBeVisible();

    await userEvent.fill(input, "onboarding");
    await expect.element(page.getByRole("option", { name: /Apollo onboarding/u })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");

    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(
        "/suites/local/apollo-program/wiki/onboarding",
      ),
    );
  });
});
