import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@kcode/client-runtime/environment";
import * as ThreadUndo from "@kcode/client-runtime/state/thread-undo";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type ScopedThreadRef,
} from "@kcode/contracts";
import { isMacPlatform } from "@kcode/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import type { ReactNode } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import { useEnvironmentIdentities } from "../state/environments";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useProjectSnapshotReadyEnvironmentIds,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { NESTED_ROW_HEIGHT_REM, SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useNowSecond", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@kcode/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  // The missing-scope gate reads this atom; the ready-set hook is mocked per test.
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      projectConfigsReadyAtom: Atom.make(true),
    },
  };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: (props: { projects?: ReactNode }) => props.projects ?? null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it("opens the project picker with two projects", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const projects = [project("active"), project("idle")];
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }));

    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
    expect(startThread).not.toHaveBeenCalled();
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

const runningRuntime = (startedAt?: string) => ({
  status: "running" as const,
  activeRunId: null,
  ...(startedAt === undefined ? {} : { activityStartedAt: startedAt }),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

async function renderSidebar(
  projects: Project[],
  threads: EnvironmentThreadShell[],
  routeThreadRef: ScopedThreadRef | null = null,
) {
  const primary = projects[0]!;
  vi.mocked(useProjects).mockReturnValue(projects);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef === null ? null : { kind: "server", threadRef: routeThreadRef },
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId: primary.environmentId, projectId: primary.id },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  return render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
}

const threadItem = (screen: { container: HTMLElement }, id: string) =>
  screen.container.querySelector<HTMLElement>(`[data-thread-item$="${id}"]`);

function preserveShowSettledThreads(stack: DisposableStack): string {
  const key = "kcode:sidebar:settled-expanded";
  const previous = localStorage.getItem(key);
  stack.defer(() => {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  });
  return key;
}

const nestedThreadPair = (web: Project) => {
  const parentId = ThreadId.make("thread-parent");
  return {
    parent: makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: parentId,
      title: "Parent thread",
    }),
    child: makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: ThreadId.make("thread-child"),
      title: "Child thread",
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      runtime: runningRuntime(),
    }),
  };
};

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigs).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    using stack = new DisposableStack();
    const showSettledKey = preserveShowSettledThreads(stack);
    localStorage.removeItem(showSettledKey);
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Projects options" }));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Show settled threads" }));
    await userEvent.keyboard("{Escape}");
    const settledRows = () =>
      screen.container.querySelectorAll('[data-testid="sidebar-row-folder"]').length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", {
      name: "Show 25 more settled threads",
      exact: true,
    });

    await expect.element(moreButton).toBeInTheDocument();
    // The folder preview holds 6 of the loaded page; showing the rest lists all 10.
    await userEvent.click(screen.getByRole("button", { name: "Show 4 more", exact: true }));
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    using stack = new DisposableStack();
    const showSettledKey = preserveShowSettledThreads(stack);
    localStorage.setItem(showSettledKey, "false");
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Projects options" }));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Show settled threads" }));
    await userEvent.keyboard("{Escape}");
    const settledRows = () =>
      screen.container.querySelectorAll('[data-testid="sidebar-row-folder"]').length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await userEvent.click(screen.getByRole("button", { name: "Show 4 more", exact: true }));
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
  });
});

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    using stack = new DisposableStack();
    const showSettledKey = preserveShowSettledThreads(stack);
    localStorage.setItem(showSettledKey, "false");
    const activeProject = project("active");
    vi.mocked(useServerConfigs).mockReturnValue(new Map());
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
    await using screen = await renderSidebar(
      [activeProject],
      [
        makeThreadFixture({
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
          id: ThreadId.make("settled-thread"),
          title: "Settled thread",
          settledOverride: "settled",
          settledAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
    );
    await expect.element(screen.getByText("No threads yet")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Settled thread");

    await userEvent.click(
      screen.getByRole("button", { name: "Show settled threads", exact: true }),
    );

    await expect.element(screen.getByText("Settled thread")).toBeVisible();
  });
});

describe("sidebar nested threads", () => {
  it("nests a live child thread under its parent with an arrow marker", async () => {
    const web = project("web");
    const parentId = ThreadId.make("thread-parent");
    const parent = makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: parentId,
      title: "Parent thread",
    });
    const child = makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: ThreadId.make("thread-child"),
      title: "Child thread",
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
      runtime: runningRuntime(),
    });
    await using screen = await renderSidebar([web], [parent, child]);
    await expect.element(screen.getByText("Child thread")).toBeVisible();
    const parentItem = threadItem(screen, "thread-parent")!;
    const childItem = threadItem(screen, "thread-child")!;
    expect(parentItem.nextElementSibling).toBe(childItem);
    expect(childItem.querySelector('[data-testid="sidebar-row-nested-marker"]')).not.toBeNull();
    expect(parentItem.querySelector('[data-testid="sidebar-row-nested-marker"]')).toBeNull();
  });

  it("renders a nested child as one compact line with its provider icon", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const web = project("web");
    const { parent, child } = nestedThreadPair(web);
    await using screen = await renderSidebar([web], [parent, child]);
    const nestedItem = threadItem(screen, "thread-child")!;
    const nestedRow = nestedItem.querySelector<HTMLElement>('[data-testid="sidebar-row-nested"]')!;
    const parentRow = threadItem(screen, "thread-parent")!.querySelector<HTMLElement>(
      "[data-testid=sidebar-row-folder]",
    )!;
    expect(nestedRow.textContent).toContain("Child thread");
    // The nested marker leads the line, then the provider icon slot; this harness has no
    // provider entries to draw into it.
    const providerSlot = nestedRow.children[1];
    expect(nestedRow.firstElementChild?.getAttribute("data-testid")).toBe(
      "sidebar-row-nested-marker",
    );
    expect(providerSlot?.getAttribute("aria-hidden")).toBe("true");
    expect(providerSlot?.className).toContain("shrink-0");
    // Marker, provider slot, working cue and title; no metadata row, status slot or time.
    expect(nestedRow.children).toHaveLength(4);
    expect(nestedRow.getBoundingClientRect().height).toBe(28);
    expect(Math.round(nestedItem.getBoundingClientRect().height)).toBe(NESTED_ROW_HEIGHT_REM * 16);
    expect(parentRow.getBoundingClientRect().height).toBe(28);
  });

  it("collapses and expands a parent's nested children without navigating", async () => {
    const web = project("web");
    const { parent, child } = nestedThreadPair(web);
    const parentRef = scopeThreadRef(parent.environmentId, parent.id);
    await using screen = await renderSidebar([web], [parent, child], parentRef);
    const parentItem = () => threadItem(screen, "thread-parent")!;
    const toggle = () =>
      parentItem().querySelector<HTMLElement>('[data-testid="sidebar-row-nested-toggle"]')!;
    const parentRow = () => parentItem().querySelector<HTMLElement>("[data-sidebar-row]")!;
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await expect.element(screen.getByText("Child thread")).toBeVisible();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(parentRow().getAttribute("aria-current")).toBe("page");

    await userEvent.click(toggle());
    expect(threadItem(screen, "thread-child")).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.router!.state.location.pathname).toBe("/");
    // The parent stands in for the open child it now hides.
    expect(parentRow().getAttribute("aria-current")).toBe("page");

    await userEvent.click(toggle());
    await expect.element(screen.getByText("Child thread")).toBeVisible();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("skips a collapsed parent's hidden child when stepping to the previous thread", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    const { parent, child } = nestedThreadPair(web);
    const next = makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: ThreadId.make("thread-next"),
      title: "Next thread",
    });
    const parentRef = scopeThreadRef(parent.environmentId, parent.id);
    await using screen = await renderSidebar([web], [parent, child, next], parentRef);
    await userEvent.click(
      threadItem(screen, "thread-parent")!.querySelector<HTMLElement>(
        '[data-testid="sidebar-row-nested-toggle"]',
      )!,
    );
    expect(threadItem(screen, "thread-child")).toBeNull();

    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/local/thread-next"),
    );
  });

  it("keeps a thread with no parent pointer at the top level", async () => {
    const web = project("web");
    const first = makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: ThreadId.make("thread-first"),
      title: "First thread",
    });
    const second = makeThreadFixture({
      environmentId: web.environmentId,
      projectId: web.id,
      id: ThreadId.make("thread-second"),
      title: "Second thread",
    });
    const maestro = project(MAESTRO_PROJECT_ID);
    const maestroParentId = ThreadId.make("thread-maestro-parent");
    const maestroParent = makeThreadFixture({
      environmentId: maestro.environmentId,
      projectId: maestro.id,
      id: maestroParentId,
      title: "Maestro chat",
    });
    const maestroChild = makeThreadFixture({
      environmentId: maestro.environmentId,
      projectId: maestro.id,
      id: ThreadId.make("thread-maestro-child"),
      title: "Maestro child",
      lineage: {
        rootThreadId: maestroParentId,
        parentThreadId: maestroParentId,
        relationshipToParent: "subagent",
      },
      runtime: runningRuntime(),
    });
    await using screen = await renderSidebar(
      [web, maestro],
      [first, second, maestroParent, maestroChild],
    );
    await expect.element(screen.getByText("First thread")).toBeVisible();
    for (const id of ["thread-first", "thread-second", "thread-maestro-parent"]) {
      expect(
        threadItem(screen, id)!.querySelector('[data-testid="sidebar-row-nested-marker"]'),
        id,
      ).toBeNull();
    }
    expect(screen.container.querySelector('[data-thread-item$="thread-maestro-child"]')).toBeNull();
  });
});

describe("sidebar project folders", () => {
  const folderHeaders = (container: HTMLElement) => [
    ...container.querySelectorAll<HTMLElement>('[data-testid="sidebar-project-folder"]'),
  ];

  it("groups each thread under its project as a one-line folder row", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const alpha = project("alpha");
    const beta = project("beta");
    const alphaThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha"),
      title: "Alpha thread",
    });
    const betaThread = makeThreadFixture({
      environmentId: beta.environmentId,
      projectId: beta.id,
      id: ThreadId.make("thread-beta"),
      title: "Beta thread",
    });
    await using screen = await renderSidebar([alpha, beta], [alphaThread, betaThread]);
    await expect.element(screen.getByText("Alpha thread")).toBeVisible();

    const headers = folderHeaders(screen.container);
    expect(headers).toHaveLength(2);
    expect(headers[0]!.textContent).toContain("alpha");
    expect(headers[1]!.textContent).toContain("beta");
    const alphaItem = threadItem(screen, "thread-alpha")!;
    const betaItem = threadItem(screen, "thread-beta")!;
    expect(
      headers[0]!.compareDocumentPosition(alphaItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      alphaItem.compareDocumentPosition(headers[1]!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      headers[1]!.compareDocumentPosition(betaItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    for (const [item, title] of [
      [alphaItem, "Alpha thread"],
      [betaItem, "Beta thread"],
    ] as const) {
      const row = item.querySelector<HTMLElement>('[data-testid="sidebar-row-folder"]')!;
      expect(row.querySelector('span[aria-hidden="true"]'), title).not.toBeNull();
      expect(row.textContent, title).toBe(title);
    }
  });

  it("toggles a folder with its Toggle button and records the closed state", async () => {
    using stack = new DisposableStack();
    const initialExpanded = useUiStateStore.getState().projectExpandedById;
    stack.defer(() => useUiStateStore.setState({ projectExpandedById: initialExpanded }));
    const alpha = project("alpha");
    const beta = project("beta");
    const alphaThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha"),
      title: "Alpha thread",
    });
    const betaThread = makeThreadFixture({
      environmentId: beta.environmentId,
      projectId: beta.id,
      id: ThreadId.make("thread-beta"),
      title: "Beta thread",
    });
    await using screen = await renderSidebar([alpha, beta], [alphaThread, betaThread]);
    await expect.element(screen.getByText("Alpha thread")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Toggle alpha", exact: true }));
    expect(threadItem(screen, "thread-alpha")).toBeNull();
    expect(threadItem(screen, "thread-beta")).not.toBeNull();
    expect(Object.values(useUiStateStore.getState().projectExpandedById)).toContain(false);

    await userEvent.click(screen.getByRole("button", { name: "Toggle alpha", exact: true }));
    await expect.element(screen.getByText("Alpha thread")).toBeVisible();
    expect(Object.values(useUiStateStore.getState().projectExpandedById)).toContain(true);
  });

  it("renders a nested child deeper than its folder parent row", async () => {
    const web = project("web");
    const { parent, child } = nestedThreadPair(web);
    await using screen = await renderSidebar([web], [parent, child]);
    await expect.element(screen.getByText("Child thread")).toBeVisible();

    const parentItem = threadItem(screen, "thread-parent")!;
    const childItem = threadItem(screen, "thread-child")!;
    expect(parentItem.querySelector('[data-testid="sidebar-row-folder"]')).not.toBeNull();
    expect(childItem.querySelector('[data-testid="sidebar-row-nested"]')).not.toBeNull();
    expect(childItem.querySelector('[data-testid="sidebar-row-nested-marker"]')).not.toBeNull();
  });

  it("collects a thread in no project under Other and gives empty projects no folder", async () => {
    using stack = new DisposableStack();
    vi.mocked(useProjectSnapshotReadyEnvironmentIds).mockReturnValue(
      new Set([EnvironmentId.make("local")]),
    );
    stack.defer(() => vi.mocked(useProjectSnapshotReadyEnvironmentIds).mockReturnValue(new Set()));
    const alpha = project("alpha");
    const beta = project("beta");
    const alphaThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha"),
      title: "Alpha thread",
    });
    const orphanThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: ProjectId.make("deleted-project"),
      id: ThreadId.make("thread-orphan"),
      title: "Orphan thread",
    });
    await using screen = await renderSidebar([alpha, beta], [alphaThread, orphanThread]);
    await expect.element(screen.getByText("Orphan thread")).toBeVisible();

    const headers = folderHeaders(screen.container);
    expect(headers).toHaveLength(2);
    expect(headers[0]!.textContent).toContain("alpha");
    expect(headers[1]!.textContent).toContain("Other");
    expect(headers.map((header) => header.textContent).join("\n")).not.toContain("beta");
    const orphanItem = threadItem(screen, "thread-orphan")!;
    expect(
      headers[1]!.compareDocumentPosition(orphanItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shimmers a working thread title and shows no dot for working or idle rows", async () => {
    const alpha = project("alpha");
    const workingThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-working-folder"),
      title: "Working thread",
      runtime: runningRuntime(),
    });
    const idleThread = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-idle-folder"),
      title: "Idle thread",
    });
    await using screen = await renderSidebar([alpha], [workingThread, idleThread]);
    await expect.element(screen.getByText("Working thread")).toBeVisible();

    const workingItem = threadItem(screen, "thread-working-folder")!;
    expect(workingItem.querySelector('[data-testid="sidebar-row-status-dot"]')).toBeNull();
    expect(workingItem.querySelector(".live-activity-focus")).not.toBeNull();
    const workingRow = workingItem.querySelector<HTMLElement>("[data-sidebar-row]")!;
    expect(workingRow.getAttribute("aria-label")).toContain("Working");

    const idleItem = threadItem(screen, "thread-idle-folder")!;
    expect(idleItem.querySelector('[data-testid="sidebar-row-status-dot"]')).toBeNull();
    expect(idleItem.querySelector(".live-activity-focus")).toBeNull();
  });

  it("shows settled threads inline in their folder only while the Threads option is on", async () => {
    using stack = new DisposableStack();
    const showSettledKey = preserveShowSettledThreads(stack);
    localStorage.setItem(showSettledKey, "false");
    const alpha = project("alpha");
    const beta = project("beta");
    const alphaActive = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha-active"),
      title: "Alpha active",
    });
    const alphaSettled = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha-settled"),
      title: "Alpha settled",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const betaSettled = makeThreadFixture({
      environmentId: beta.environmentId,
      projectId: beta.id,
      id: ThreadId.make("thread-beta-settled"),
      title: "Beta settled",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          alpha.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    stack.defer(() => vi.mocked(useServerConfigs).mockReset());
    await using screen = await renderSidebar(
      [alpha, beta],
      [alphaActive, alphaSettled, betaSettled],
    );
    await expect.element(screen.getByText("Alpha active")).toBeVisible();

    expect(screen.container.querySelector('[data-testid="sidebar-settled-header"]')).toBeNull();
    expect(screen.container.querySelector('[data-sidebar-row="shelf:settled"]')).toBeNull();
    expect(screen.container.textContent).not.toContain("Alpha settled");
    expect(screen.container.textContent).not.toContain("Beta settled");
    expect(folderHeaders(screen.container)).toHaveLength(1);
    expect(folderHeaders(screen.container)[0]!.textContent).toContain("alpha");

    await userEvent.click(screen.getByRole("button", { name: "Projects options" }));
    await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Show settled threads" }));
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("Beta settled")).toBeVisible();
    expect(localStorage.getItem(showSettledKey)).toBe("true");

    const headers = folderHeaders(screen.container);
    expect(headers).toHaveLength(2);
    const betaHeader = headers.find((header) => header.textContent?.includes("beta"))!;
    const betaItem = threadItem(screen, "thread-beta-settled")!;
    expect(
      betaHeader.compareDocumentPosition(betaItem) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const betaRow = betaItem.querySelector<HTMLElement>('[data-testid="sidebar-row-folder"]')!;
    expect(betaRow).not.toBeNull();
    expect(betaItem.querySelector('[data-testid="sidebar-row-slim"]')).toBeNull();
    expect(betaRow.getAttribute("data-sidebar-parent")).toContain("folder:");
    expect(betaRow.querySelector('button[aria-label="Un-settle thread"]')).not.toBeNull();
    expect(betaRow.querySelector('[data-testid="sidebar-row-status-dot"]')).toBeNull();
    expect(
      threadItem(screen, "thread-alpha-settled")!.querySelector(
        '[data-testid="sidebar-row-folder"]',
      ),
    ).not.toBeNull();
  });

  it("shows the empty state with a settled action when every thread is settled and settled threads are hidden", async () => {
    using stack = new DisposableStack();
    const showSettledKey = preserveShowSettledThreads(stack);
    localStorage.setItem(showSettledKey, "false");
    const alpha = project("alpha");
    const settled = makeThreadFixture({
      environmentId: alpha.environmentId,
      projectId: alpha.id,
      id: ThreadId.make("thread-alpha-settled-only"),
      title: "Alpha settled only",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    await using screen = await renderSidebar([alpha], [settled]);
    await expect.element(screen.getByText("No threads yet")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Alpha settled only");
    await userEvent.click(
      screen.getByRole("button", { name: "Show settled threads", exact: true }),
    );
    await expect.element(screen.getByText("Alpha settled only")).toBeVisible();
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
      // A single environment's name stays out of the card, so a second one keeps the line present.
      { environmentId: EnvironmentId.make("other"), label: "Other" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});

describe("sidebar thread project name", () => {
  // regression: #57096 a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});
