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
  ThreadId,
  type ScopedThreadRef,
} from "@kcode/contracts";
import { isMacPlatform } from "@kcode/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readThreadShell,
  useAllEnvironmentProjectSnapshotsReady,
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
  // The Other folder gate reads this atom; the snapshots hook is mocked per test.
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
  SidebarChromeFooter: () => null,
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
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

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
    // Marker, provider slot and title; no metadata row, status slot or time.
    expect(nestedRow.children).toHaveLength(3);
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
      expect(Math.round(item.getBoundingClientRect().height), title).toBe(32);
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
    expect(parentItem.style.paddingInlineStart).toBe("1.375rem");
    expect(childItem.style.paddingInlineStart).toBe("2.75rem");
  });

  it("collects a thread in no project under Other and gives empty projects no folder", async () => {
    using stack = new DisposableStack();
    vi.mocked(useAllEnvironmentProjectSnapshotsReady).mockReturnValue(true);
    stack.defer(() => vi.mocked(useAllEnvironmentProjectSnapshotsReady).mockReturnValue(false));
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

  it("shows a working status dot and no dot for an idle read thread", async () => {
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

    const workingDot = threadItem(screen, "thread-working-folder")!.querySelector<HTMLElement>(
      '[data-testid="sidebar-row-status-dot"]',
    )!;
    expect(workingDot.dataset.status).toBe("working");
    expect(
      threadItem(screen, "thread-idle-folder")!.querySelector(
        '[data-testid="sidebar-row-status-dot"]',
      ),
    ).toBeNull();
  });
});
