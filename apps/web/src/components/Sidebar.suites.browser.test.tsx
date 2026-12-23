import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@kcode/client-runtime/environment";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { ScopedThreadRef, ServerProvider, SuiteColor } from "@kcode/contracts";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AsyncResult } from "effect/reactivity";

import { act, render, stubGlobal, type Screen } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useEnvironmentIdentities } from "../state/environments";
import {
  readEnvironmentServerConfigLoaded,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../state/entities";
import { __setSuitesForTests } from "../state/suites";
import { setNewSuiteDialogOpen } from "./suites/newSuiteDialogState";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import {
  SIDEBAR_SUITES_EXPANDED_KEY,
  SIDEBAR_SUITES_SECTION_COLLAPSED_KEY,
} from "./sidebar/SidebarSuitesSection";
import { SidebarProvider } from "./ui/sidebar";
import { openCommandPalette } from "../commandPaletteBus";
import { __applySharedViewStateSnapshotForTests } from "../hooks/sharedViewState";

const commands = vi.hoisted(() => ({
  updateSuite: vi.fn(
    async (_args: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly suiteId: SuiteId } & Record<string, unknown>;
    }) => ({ _tag: "Success", value: {} }),
  ),
  removeSuiteThread: vi.fn(async () => ({ _tag: "Success", value: {} })),
  other: vi.fn(async () => ({ _tag: "Success", value: {} })),
}));
const settleThreadCommand = vi.fn();

vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly label?: string }) =>
    command.label === "environment-data:suites:update-suite"
      ? commands.updateSuite
      : command.label === "environment-data:suites:remove-suite-thread"
        ? commands.removeSuiteThread
        : commands.other,
}));
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useNowSecond", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
// The harness has no environment session, so the Suite commands grant their own scopes here.
vi.mock(import("../state/suites"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await original();
  const allowed = Atom.make(true);
  return {
    ...actual,
    suiteCommands: {
      ...actual.suiteCommands,
      createSuite: { ...actual.suiteCommands.createSuite, permissionAtom: () => allowed },
      updateSuite: { ...actual.suiteCommands.updateSuite, permissionAtom: () => allowed },
      removeSuiteThread: {
        ...actual.suiteCommands.removeSuiteThread,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@kcode/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
    { key: "mod+shift+]", command: "thread.next" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));

const presentationTestState = vi.hoisted(() => ({
  providersByEnvironmentAtom: null as unknown,
  serverConfigsAtom: null as unknown,
}));
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providersByEnvironmentAtom = Atom.make(new Map());
  const serverConfigsAtom = Atom.make(new Map());
  presentationTestState.providersByEnvironmentAtom = providersByEnvironmentAtom;
  presentationTestState.serverConfigsAtom = serverConfigsAtom;
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      providersByEnvironmentAtom,
      serverConfigsAtom,
    },
  };
});

const localEnvironmentId = EnvironmentId.make("local");
const linkedEnvironmentId = EnvironmentId.make("environment-linked");

function codexProvider(): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    accentColor: "#10a37f",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const WORKING_RUNTIME = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: localEnvironmentId,
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

function scopedSuite(input: {
  readonly id: string;
  readonly title: string;
  readonly archivedAt: string | null;
  readonly environmentId?: string;
  readonly members: ReadonlyArray<{
    readonly threadId: string;
    readonly environmentId?: string;
    readonly latestUserMessageAt?: string;
    readonly settled?: boolean;
  }>;
  readonly color?: SuiteColor;
  readonly icon?: string;
  readonly needsYou?: ScopedSuite["needsYou"];
  readonly wiki?: ScopedSuite["wiki"];
  readonly kanban?: ScopedSuite["kanban"];
}): ScopedSuite {
  return {
    id: SuiteId.make(input.id),
    title: input.title,
    slug: input.id,
    goal: "Get it done",
    instructions: "",
    color: input.color ?? "blue",
    icon: input.icon ?? null,
    coordinatorThreadId: ThreadId.make(`coordinator-${input.id}`),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: input.archivedAt,
    members: input.members.map((member) => ({
      environmentId:
        member.environmentId === undefined
          ? localEnvironmentId
          : EnvironmentId.make(member.environmentId),
      threadId: ThreadId.make(member.threadId),
      title: `Member ${member.threadId}`,
      source: "launched",
      addedAt: "2026-01-02T00:00:00.000Z",
      ...(member.settled === true ? { settled: true } : {}),
    })),
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: input.needsYou ?? [],
    ...(input.wiki === undefined ? {} : { wiki: input.wiki }),
    ...(input.kanban === undefined ? {} : { kanban: input.kanban }),
    environmentId:
      input.environmentId === undefined
        ? localEnvironmentId
        : EnvironmentId.make(input.environmentId),
  };
}

const threadItem = (screen: Screen, id: string) =>
  screen.container.querySelector<HTMLElement>(`[data-thread-item$="${id}"]`);

const settledMemberThreadIds = new Set<string>();

async function openMemberContextMenu(screen: Screen, id: string) {
  await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
  const row = threadItem(screen, id)?.querySelector<HTMLElement>("[data-sidebar-row]");
  if (!row) throw new Error(`No Suite member row for ${id}`);
  await act(async () => {
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    );
  });
}

const suiteRowOf = (screen: Screen, title: string) =>
  screen
    .getByText(title, { exact: true })
    .element()
    .closest<HTMLElement>("[data-testid=sidebar-suite-row]");

async function withSidebar(
  testBody: (screen: Screen, suites: ReadonlyArray<ScopedSuite>) => Promise<void>,
  path = "/",
  options: {
    readonly routeThreadRef?: ScopedThreadRef;
    readonly suiteIcon?: string;
    readonly needsYou?: ScopedSuite["needsYou"];
    readonly wiki?: ScopedSuite["wiki"];
    readonly kanban?: ScopedSuite["kanban"];
    readonly nestedMemberThreads?: boolean;
    readonly linkedEnvironment?: boolean;
    readonly showSettledSuiteThreads?: boolean;
  } = {},
): Promise<void> {
  using stack = new DisposableStack();
  const web = project("web");
  const linked = options.linkedEnvironment === true ? project("linked") : null;
  const linkedProject = linked === null ? null : { ...linked, environmentId: linkedEnvironmentId };
  const suites = [
    scopedSuite({
      id: "suite-active",
      title: "Ship billing",
      archivedAt: null,
      members: [
        { threadId: "thread-member-active", latestUserMessageAt: "2026-01-04T00:00:00.000Z" },
        { threadId: "thread-member-older", latestUserMessageAt: "2026-01-03T00:00:00.000Z" },
        { threadId: "thread-member-working", latestUserMessageAt: "2026-01-03T12:00:00.000Z" },
        {
          threadId: "thread-member-settled",
          latestUserMessageAt: "2026-01-05T00:00:00.000Z",
          settled: true,
        },
        // Settled on the server, but its shell is older than the loaded page of 25.
        { threadId: "thread-member-settled-unloaded", settled: true },
        // On a linked machine, with no shell on this client.
        { threadId: "thread-member-linked", environmentId: "environment-linked" },
      ],
      color: "teal",
      ...(options.suiteIcon === undefined ? {} : { icon: options.suiteIcon }),
      ...(options.needsYou === undefined ? {} : { needsYou: options.needsYou }),
      ...(options.wiki === undefined ? {} : { wiki: options.wiki }),
      ...(options.kanban === undefined ? {} : { kanban: options.kanban }),
    }),
    scopedSuite({
      id: "suite-archived",
      title: "Old research",
      archivedAt: "2026-02-01T00:00:00.000Z",
      members: [{ threadId: "thread-member-archived" }],
    }),
    ...(linkedProject === null
      ? []
      : [
          scopedSuite({
            id: "suite-linked",
            title: "Linked suite",
            archivedAt: null,
            environmentId: linkedEnvironmentId,
            members: [],
          }),
        ]),
  ];
  const threads = [
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-member-active"),
      title: "Active member thread",
      latestUserMessageAt: "2026-01-04T00:00:00.000Z",
    }),
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-member-older"),
      title: "Older member thread",
      latestUserMessageAt: "2026-01-03T00:00:00.000Z",
    }),
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-member-working"),
      title: "Working member thread",
      latestUserMessageAt: "2026-01-03T12:00:00.000Z",
      runtime: WORKING_RUNTIME,
    }),
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-member-settled"),
      title: "Settled member thread",
      latestUserMessageAt: "2026-01-05T00:00:00.000Z",
      settledOverride: "settled",
    }),
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-member-archived"),
      title: "Archived member thread",
      runtime: WORKING_RUNTIME,
    }),
    makeThreadFixture({
      environmentId: localEnvironmentId,
      projectId: web.id,
      id: ThreadId.make("thread-ordinary"),
      title: "Ordinary thread",
    }),
    ...(linkedProject === null
      ? []
      : [
          makeThreadFixture({
            environmentId: linkedEnvironmentId,
            projectId: linkedProject.id,
            id: ThreadId.make("thread-linked"),
            title: "Linked thread",
          }),
        ]),
    ...(options.nestedMemberThreads === true
      ? [
          makeThreadFixture({
            environmentId: localEnvironmentId,
            projectId: web.id,
            id: ThreadId.make("thread-member-child"),
            title: "Child of member thread",
            runtime: WORKING_RUNTIME,
            lineage: {
              rootThreadId: ThreadId.make("thread-member-active"),
              parentThreadId: ThreadId.make("thread-member-active"),
              relationshipToParent: "subagent",
            },
          }),
          makeThreadFixture({
            environmentId: localEnvironmentId,
            projectId: web.id,
            id: ThreadId.make("thread-member-grandchild"),
            title: "Grandchild of member thread",
            runtime: WORKING_RUNTIME,
            lineage: {
              rootThreadId: ThreadId.make("thread-member-active"),
              parentThreadId: ThreadId.make("thread-member-child"),
              relationshipToParent: "subagent",
            },
          }),
          makeThreadFixture({
            environmentId: localEnvironmentId,
            projectId: web.id,
            id: ThreadId.make("thread-member-settled-child"),
            title: "Child of settled member thread",
            runtime: WORKING_RUNTIME,
            lineage: {
              rootThreadId: ThreadId.make("thread-member-settled"),
              parentThreadId: ThreadId.make("thread-member-settled"),
              relationshipToParent: "subagent",
            },
          }),
        ]
      : []),
  ];
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  commands.updateSuite.mockClear();
  // Suites arrive from the server, so echo a successful update back into the seeded snapshot.
  commands.updateSuite.mockImplementation(async ({ input }) => {
    __setSuitesForTests(
      suites.map((suite) => (suite.id === input.suiteId ? { ...suite, ...input } : suite)),
    );
    return { _tag: "Success", value: {} };
  });
  commands.removeSuiteThread.mockClear();
  commands.other.mockClear();
  settleThreadCommand.mockReset();
  settleThreadCommand.mockResolvedValue(AsyncResult.success(undefined));
  settledMemberThreadIds.clear();
  stack.defer(() => settledMemberThreadIds.clear());
  // The New Suite dialog outlives a render, and a modal hides the sidebar from role queries.
  stack.defer(() => setNewSuiteDialogOpen(false));
  setNewSuiteDialogOpen(false);
  // Expansion is persisted, so one test's chevron must not decide the next one's rows.
  const persistedSidebarKeys = [
    SIDEBAR_SUITES_EXPANDED_KEY,
    SIDEBAR_SUITES_SECTION_COLLAPSED_KEY,
    "kcode:sidebar:threads-section-collapsed",
  ];
  const previousPersistedSidebarValues = persistedSidebarKeys.map((key) =>
    localStorage.getItem(key),
  );
  stack.defer(() =>
    persistedSidebarKeys.forEach((key, index) => {
      const previous = previousPersistedSidebarValues[index]!;
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }),
  );
  for (const key of persistedSidebarKeys) localStorage.removeItem(key);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    showArchivedSuites: false,
    showSettledSuiteThreads: options.showSettledSuiteThreads === true,
  });
  stack.defer(() => __setSuitesForTests(null));
  __setSuitesForTests(suites);
  if (linkedProject !== null) {
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: localEnvironmentId, label: "Laptop" },
      { environmentId: linkedEnvironmentId, label: "Studio" },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const providersAtom = presentationTestState.providersByEnvironmentAtom as never;
    const configsAtom = presentationTestState.serverConfigsAtom as never;
    const previousProviders = appAtomRegistry.get(providersAtom);
    const previousConfigs = appAtomRegistry.get(configsAtom);
    stack.defer(() => {
      appAtomRegistry.set(providersAtom, previousProviders);
      appAtomRegistry.set(configsAtom, previousConfigs);
    });
    appAtomRegistry.set(
      providersAtom,
      new Map([
        [localEnvironmentId, [codexProvider()]],
        [linkedEnvironmentId, [codexProvider()]],
      ]) as never,
    );
    const config = {
      environment: { capabilities: {} },
      settings: DEFAULT_SERVER_SETTINGS,
    } as unknown as EnvironmentServerConfig;
    appAtomRegistry.set(
      configsAtom,
      new Map([
        [localEnvironmentId, config],
        [linkedEnvironmentId, config],
      ]) as never,
    );
  }
  vi.mocked(useProjects).mockReturnValue(linkedProject === null ? [web] : [web, linkedProject]);
  vi.mocked(useQuietThreadShells).mockImplementation(() =>
    settledMemberThreadIds.size === 0
      ? threads
      : threads.map((thread) =>
          settledMemberThreadIds.has(thread.id)
            ? { ...thread, settledOverride: "settled" as const }
            : thread,
        ),
  );
  vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map<EnvironmentId, EnvironmentServerConfig>([
      [
        localEnvironmentId,
        { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
      ],
      ...(linkedProject === null
        ? []
        : [
            [
              linkedEnvironmentId,
              { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
            ] as const,
          ]),
    ]),
  );
  vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
  vi.mocked(useOrchestrationCommand).mockReturnValue(settleThreadCommand);
  const routeThreadRef = options.routeThreadRef ?? null;
  vi.mocked(useThreadRouteTarget).mockReturnValue(
    routeThreadRef === null ? null : { kind: "server", threadRef: routeThreadRef },
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: scopeProjectRef(web.environmentId, web.id),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  vi.mocked(useThreadRunningTerminalIds).mockReturnValue([]);
  stack.defer(() => {
    for (const mocked of [
      useProjects,
      useQuietThreadShells,
      useNowMinute,
      useServerConfigs,
      readEnvironmentServerConfigLoaded,
      useOrchestrationCommand,
      useThreadRouteTarget,
      useHandleNewThread,
      useThreadRunningTerminalIds,
    ]) {
      vi.mocked(mocked).mockReset();
    }
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: path },
  );
  await testBody(screen, suites);
}

describe("sidebar Suites section", () => {
  it("lists the section first and keeps a Suite's member out until it is expanded", async () => {
    await withSidebar(async (screen) => {
      const header = screen.container.querySelector<HTMLElement>(
        '[data-testid="sidebar-suites-header"]',
      )!;
      const ordinary = threadItem(screen, "thread-ordinary")!;
      expect(
        header.compareDocumentPosition(ordinary) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.container.querySelector('[data-testid="sidebar-settled-header"]')).toBeNull();

      // A Suite row carries its title and nothing else.
      expect(suiteRowOf(screen, "Ship billing")?.textContent).toBe("Ship billing");
      const suiteTitleButton = screen
        .getByText("Ship billing", { exact: true })
        .element()
        .closest("button");
      expect(suiteTitleButton?.className).toContain("text-sidebar-foreground");
      expect(suiteTitleButton?.className).not.toContain("text-sidebar-muted-foreground");
      expect(threadItem(screen, "thread-member-active")).toBeNull();
      await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();
    });
  });

  it("reveals a member under its Suite when the chevron is clicked", async () => {
    await withSidebar(async (screen) => {
      const suiteRow = suiteRowOf(screen, "Ship billing")!;

      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      const member = threadItem(screen, "thread-member-active");
      expect(member).not.toBeNull();
      expect(suiteRow.nextElementSibling).toBe(member);
      expect(member!.querySelector('[data-testid="sidebar-row-nested"]')).not.toBeNull();
      expect(
        screen.container.querySelectorAll('[data-thread-item$="thread-member-active"]'),
      ).toHaveLength(1);
      await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      expect(threadItem(screen, "thread-member-active")).toBeNull();
    });
  });

  it("lists an expanded Suite's members by most recent activity and hides settled ones", async () => {
    await withSidebar(async (screen) => {
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      const active = threadItem(screen, "thread-member-active")!;
      const older = threadItem(screen, "thread-member-older")!;
      expect(active.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(threadItem(screen, "thread-member-settled")).toBeNull();

      __setClientSettingsForTests({ ...getClientSettings(), showSettledSuiteThreads: true });
      // The test settings helper swaps the snapshot without notifying, so remount the rows.
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      await expect.element(screen.getByText("Settled member thread")).toBeVisible();
      const settled = threadItem(screen, "thread-member-settled")!;
      const rerenderedActive = threadItem(screen, "thread-member-active")!;
      expect(
        settled.compareDocumentPosition(rerenderedActive) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  it("shows a Suite options checkbox for settled threads and saves the setting", async () => {
    await withSidebar(async (screen) => {
      await userEvent.click(screen.getByRole("button", { name: "Suite options" }));

      const item = page.getByRole("menuitemcheckbox", {
        name: "Show settled threads in a suite",
      });
      await expect.element(item).toBeVisible();
      await userEvent.click(item);
      await vi.waitFor(() => expect(getClientSettings().showSettledSuiteThreads).toBe(true));
    });
  });

  it("hides a settled member whose shell has not loaded", async () => {
    await withSidebar(async (screen) => {
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      expect(screen.container.textContent).not.toContain("Member thread-member-settled-unloaded");

      __setClientSettingsForTests({ ...getClientSettings(), showSettledSuiteThreads: true });
      // The test settings helper swaps the snapshot without notifying, so remount the rows.
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      await expect.element(screen.getByText("Member thread-member-settled-unloaded")).toBeVisible();
    });
  });

  it("hides a settled linked member from the snapshot, and shows it again unsettled", async () => {
    const linkedTitle = "Member thread-member-linked";
    const withLinkedSettled = (suites: ReadonlyArray<ScopedSuite>, settled: boolean) =>
      suites.map((suite) =>
        suite.id !== SuiteId.make("suite-active")
          ? suite
          : {
              ...suite,
              members: suite.members.map((member) => {
                if (member.threadId !== ThreadId.make("thread-member-linked")) return member;
                if (settled) return { ...member, settled: true };
                const { settled: _settled, ...rest } = member;
                return rest;
              }),
            },
      );
    const remountRows = async (screen: Screen) => {
      // The test settings helper swaps the snapshot without notifying, so remount the rows.
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
    };

    await withSidebar(async (screen, suites) => {
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      await expect.element(screen.getByText(linkedTitle, { exact: true })).toBeVisible();
      expect(
        screen.getByText(linkedTitle, { exact: true }).element().closest("button")?.className,
      ).not.toContain("opacity-70");

      await act(async () => {
        __setSuitesForTests(withLinkedSettled(suites, true));
      });
      expect(screen.container.textContent).not.toContain(linkedTitle);

      __setClientSettingsForTests({ ...getClientSettings(), showSettledSuiteThreads: true });
      await remountRows(screen);
      await expect.element(screen.getByText(linkedTitle, { exact: true })).toBeVisible();
      expect(
        screen.getByText(linkedTitle, { exact: true }).element().closest("button")?.className,
      ).toContain("opacity-70");

      const settledRow = threadItem(screen, "thread-member-settled")!;
      expect(settledRow.querySelector("[data-sidebar-row]")?.className).toContain(
        "text-secondary-label/70",
      );
      const settledMenuRow = settledRow.querySelector<HTMLElement>("[data-sidebar-row]");
      expect(settledMenuRow).not.toBeNull();
      await act(async () => {
        settledMenuRow!.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      });
      await expect.element(page.getByRole("menuitem", { name: "Un-settle thread" })).toBeVisible();
      await userEvent.keyboard("{Escape}");

      __setClientSettingsForTests({ ...getClientSettings(), showSettledSuiteThreads: false });
      await remountRows(screen);
      expect(screen.container.textContent).not.toContain(linkedTitle);

      await act(async () => {
        __setSuitesForTests(withLinkedSettled(suites, false));
      });
      await expect.element(screen.getByText(linkedTitle, { exact: true })).toBeVisible();
    });
  });

  it("gives an expanded Suite's member the standard thread menu plus Remove from Suite", async () => {
    await withSidebar(async (screen) => {
      await openMemberContextMenu(screen, "thread-member-active");

      await expect.element(page.getByRole("menuitem", { name: "Settle thread" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Remove from Suite" })).toBeVisible();
      await userEvent.keyboard("{Escape}");
    });
  });

  it("settles a member from its expanded Suite menu and hides it while settled threads are hidden", async () => {
    await withSidebar(async (screen) => {
      await openMemberContextMenu(screen, "thread-member-active");
      await userEvent.click(page.getByRole("menuitem", { name: "Settle thread" }));

      await vi.waitFor(() =>
        expect(settleThreadCommand).toHaveBeenCalledWith({
          environmentId: localEnvironmentId,
          input: { threadId: ThreadId.make("thread-member-active") },
        }),
      );

      settledMemberThreadIds.add("thread-member-active");
      // Re-expanding re-reads the shells, as the settings swap in the test above needs too.
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      expect(threadItem(screen, "thread-member-active")).toBeNull();
      await expect.element(screen.getByText("Older member thread", { exact: true })).toBeVisible();
    });
  });

  it("removes a member from its expanded Suite menu", async () => {
    await withSidebar(async (screen) => {
      await openMemberContextMenu(screen, "thread-member-active");
      await userEvent.click(page.getByRole("menuitem", { name: "Remove from Suite" }));

      await vi.waitFor(() =>
        expect(commands.removeSuiteThread).toHaveBeenCalledWith({
          environmentId: localEnvironmentId,
          input: {
            suiteId: SuiteId.make("suite-active"),
            environmentId: localEnvironmentId,
            threadId: ThreadId.make("thread-member-active"),
          },
        }),
      );
    });
  });

  it("shows a Suite's color dot and changes the color from its context menu", async () => {
    await withSidebar(async (screen) => {
      const row = suiteRowOf(screen, "Ship billing")!;
      const dot = row.querySelector<HTMLElement>('[data-testid="sidebar-suite-color-dot"]')!;
      expect(dot.getAttribute("data-color")).toBe("teal");
      expect(dot.className).toContain("bg-teal-500");

      await act(async () => {
        dot.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      });
      await userEvent.click(page.getByRole("menuitem", { name: "Color" }));
      await userEvent.click(page.getByRole("menuitemradio", { name: "Purple" }));

      await vi.waitFor(() =>
        expect(commands.updateSuite).toHaveBeenCalledWith({
          environmentId: localEnvironmentId,
          input: { suiteId: SuiteId.make("suite-active"), color: "purple" },
        }),
      );
    });
  });

  it("marks a Suite's mark for attention only while the Suite needs you", async () => {
    const markOf = (screen: Screen, title: string) =>
      suiteRowOf(screen, title)!.querySelector<HTMLElement>(
        '[data-testid="suite-icon"], [data-testid="sidebar-suite-color-dot"]',
      )!;
    const needsYou: ScopedSuite["needsYou"] = [
      {
        id: "needs-approval",
        kind: "approval",
        title: "Approve the release",
        detail: null,
        threadEnvironmentId: null,
        threadId: null,
        commitmentId: null,
        activityId: null,
        since: "2026-01-06T00:00:00.000Z",
        notifiedAt: null,
      },
    ];

    await withSidebar(async (screen) => {
      expect(markOf(screen, "Ship billing").hasAttribute("data-suite-attention")).toBe(false);
    });
    await withSidebar(
      async (screen) => {
        expect(markOf(screen, "Ship billing").hasAttribute("data-suite-attention")).toBe(true);
      },
      "/",
      { suiteIcon: "rocket", needsYou },
    );
  });

  it("shows a Suite's icon instead of the dot and recolors it with the Suite", async () => {
    await withSidebar(
      async (screen) => {
        const row = suiteRowOf(screen, "Ship billing")!;
        const icon = row.querySelector<HTMLElement>('[data-testid="suite-icon"]')!;
        expect(icon.getAttribute("data-icon")).toBe("rocket");
        expect(icon.getAttribute("data-color")).toBe("teal");
        expect(icon.getAttribute("class")).toContain("text-teal-600");
        expect(row.querySelector('[data-testid="sidebar-suite-color-dot"]')).toBeNull();

        await act(async () => {
          icon.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 10,
              clientY: 10,
            }),
          );
        });
        await userEvent.click(page.getByRole("menuitem", { name: "Color" }));
        await userEvent.click(page.getByRole("menuitemradio", { name: "Purple" }));

        await vi.waitFor(() => {
          const recolored = suiteRowOf(screen, "Ship billing")!.querySelector<HTMLElement>(
            '[data-testid="suite-icon"]',
          )!;
          expect(recolored.getAttribute("data-color")).toBe("purple");
          expect(recolored.getAttribute("class")).toContain("text-purple-600");
        });
      },
      "/",
      { suiteIcon: "rocket" },
    );
  });

  it("changes a Suite's icon from its context menu and clears it back to the dot", async () => {
    await withSidebar(async (screen) => {
      const openMenu = async () => {
        const mark = suiteRowOf(screen, "Ship billing")!.querySelector<HTMLElement>(
          '[data-testid="suite-icon"], [data-testid="sidebar-suite-color-dot"]',
        )!;
        await act(async () => {
          mark.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: 10,
              clientY: 10,
            }),
          );
        });
      };

      await openMenu();
      await userEvent.click(page.getByRole("menuitem", { name: "Icon…" }));
      await expect.element(page.getByText("Suite icon", { exact: true })).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Rocket" }));
      await vi.waitFor(() =>
        expect(commands.updateSuite).toHaveBeenCalledWith({
          environmentId: localEnvironmentId,
          input: { suiteId: SuiteId.make("suite-active"), icon: "rocket" },
        }),
      );
      await vi.waitFor(() =>
        expect(
          suiteRowOf(screen, "Ship billing")!.querySelector('[data-testid="suite-icon"]'),
        ).not.toBeNull(),
      );

      commands.updateSuite.mockClear();
      await openMenu();
      await userEvent.click(page.getByRole("menuitem", { name: "Icon…" }));
      await userEvent.click(page.getByRole("button", { name: "Dot (default)" }));
      await vi.waitFor(() =>
        expect(commands.updateSuite).toHaveBeenCalledWith({
          environmentId: localEnvironmentId,
          input: { suiteId: SuiteId.make("suite-active"), icon: null },
        }),
      );
    });
  });

  it("shimmers a working member of an expanded Suite and shows no working dot", async () => {
    await withSidebar(async (screen) => {
      await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

      const workingItem = threadItem(screen, "thread-member-working")!;
      expect(
        workingItem.querySelector('[data-testid="sidebar-suite-member-working-dot"]'),
      ).toBeNull();
      expect(workingItem.querySelector(".live-activity-focus")).not.toBeNull();
      expect(
        threadItem(screen, "thread-member-active")!.querySelector(".live-activity-focus"),
      ).toBeNull();

      await userEvent.click(screen.getByRole("button", { name: "Suite options" }));
      await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Show archived suites" }));
      await userEvent.keyboard("{Escape}");
      await userEvent.click(screen.getByRole("button", { name: "Toggle Old research" }));

      const archivedItem = threadItem(screen, "thread-member-archived")!;
      expect(
        archivedItem.querySelector('[data-testid="sidebar-suite-member-working-dot"]'),
      ).toBeNull();
      expect(archivedItem.querySelector(".live-activity-focus")).not.toBeNull();
    });
  });

  it("shows an archived Suite and its member only while archived Suites are shown", async () => {
    await withSidebar(async (screen) => {
      expect(screen.container.textContent).not.toContain("Old research");

      await userEvent.click(screen.getByRole("button", { name: "Suite options" }));
      await expect.element(page.getByText("Show archived suites", { exact: true })).toBeVisible();
      await userEvent.click(page.getByRole("menuitemcheckbox", { name: "Show archived suites" }));

      expect(suiteRowOf(screen, "Old research")?.textContent).toContain("Archived");
      await userEvent.keyboard("{Escape}");
      await userEvent.click(screen.getByRole("button", { name: "Toggle Old research" }));
      expect(threadItem(screen, "thread-member-archived")).not.toBeNull();
    });
  });

  it("opens the New Suite dialog from the header", async () => {
    await withSidebar(async (screen) => {
      await userEvent.click(screen.getByRole("button", { name: "New Suite" }));

      await expect.element(page.getByRole("dialog")).toBeVisible();
      await expect.element(page.getByText("Create a Suite", { exact: true })).toBeVisible();
    });
  });

  it("marks an expanded Suite's open member and not the Suite row", async () => {
    const memberRef = scopeThreadRef(localEnvironmentId, ThreadId.make("thread-member-active"));
    await withSidebar(
      async (screen) => {
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));

        const member = threadItem(screen, "thread-member-active")!;
        expect(member.querySelector('[data-sidebar-row][aria-current="page"]')).not.toBeNull();
        expect(
          suiteRowOf(screen, "Ship billing")!.querySelector('[aria-current="page"]'),
        ).toBeNull();
      },
      "/local/thread-member-active",
      { routeThreadRef: memberRef },
    );
  });

  it("marks a collapsed Suite row current while one of its members is open", async () => {
    const memberRef = scopeThreadRef(localEnvironmentId, ThreadId.make("thread-member-active"));
    await withSidebar(
      async (screen) => {
        const suiteRow = suiteRowOf(screen, "Ship billing")!;
        expect(suiteRow.firstElementChild?.className).toContain("bg-sidebar-row-active");
        expect(suiteRow.firstElementChild?.querySelector('[aria-current="page"]')).not.toBeNull();
        // The member stays hidden: the row says where the open thread lives, nothing expands.
        expect(threadItem(screen, "thread-member-active")).toBeNull();
      },
      "/local/thread-member-active",
      { routeThreadRef: memberRef },
    );
  });

  it("moves to the thread below a collapsed Suite's open member", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const memberRef = scopeThreadRef(localEnvironmentId, ThreadId.make("thread-member-active"));
    await withSidebar(
      async (screen) => {
        await userEvent.keyboard("{Control>}{Shift>}{BracketRight}{/Shift}{/Control}");
        await vi.waitFor(() =>
          expect(screen.router!.state.location.pathname).toBe("/local/thread-ordinary"),
        );
      },
      "/local/thread-member-active",
      { routeThreadRef: memberRef },
    );
  });

  it("reaches an expanded Suite's member from the thread below it", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const memberRef = scopeThreadRef(localEnvironmentId, ThreadId.make("thread-member-older"));
    const ordinaryRef = scopeThreadRef(localEnvironmentId, ThreadId.make("thread-ordinary"));
    await withSidebar(
      async (screen) => {
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
        await vi.waitFor(() =>
          expect(screen.router!.state.location.pathname).toBe("/local/thread-member-older"),
        );
      },
      "/local/thread-ordinary",
      { routeThreadRef: ordinaryRef },
    );
    expect(memberRef.threadId).toBe("thread-member-older");
  });

  it("marks the open Suite row current and no thread row active", async () => {
    await withSidebar(async (screen) => {
      const suiteRow = suiteRowOf(screen, "Ship billing")!;
      expect(suiteRow.firstElementChild?.className).toContain("bg-sidebar-row-active");
      expect(suiteRow.querySelector('button[aria-current="page"]')?.textContent).toContain(
        "Ship billing",
      );
      expect(
        screen.container.querySelectorAll('[data-sidebar-row][aria-current="page"]'),
      ).toHaveLength(0);
    }, "/suites/local/suite-active");
  });

  it("shows Search and Home rows and opens the command palette from Search", async () => {
    await withSidebar(async (screen) => {
      const search = screen.container.querySelector<HTMLElement>(
        '[data-testid="sidebar-search-row"]',
      )!;
      const home = screen.container.querySelector<HTMLElement>('[data-testid="sidebar-home-row"]')!;
      expect(search.textContent).toContain("Search");
      expect(home.textContent).toContain("Home");
      expect(home.getAttribute("aria-current")).toBe("page");
      vi.mocked(openCommandPalette).mockClear();
      await userEvent.click(search);
      expect(openCommandPalette).toHaveBeenCalledTimes(1);
    });
  });

  it("collapses the Suites section from its header", async () => {
    await withSidebar(async (screen) => {
      expect(screen.container.querySelector('[data-testid="sidebar-suite-row"]')).not.toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Suites" }));
      expect(screen.container.querySelector('[data-testid="sidebar-suite-row"]')).toBeNull();
      await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Suites" }));
      expect(screen.container.querySelector('[data-testid="sidebar-suite-row"]')).not.toBeNull();
    });
  });

  it("shows the Wiki row for an expanded Suite with a wiki", async () => {
    await withSidebar(
      async (screen) => {
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        const wiki = screen.container.querySelector<HTMLElement>(
          '[data-testid="sidebar-suite-wiki-row"]',
        )!;
        expect(wiki.textContent).toContain("Wiki");
        expect(wiki.textContent).toContain("12");
        const member = threadItem(screen, "thread-member-active")!;
        expect(
          wiki.compareDocumentPosition(member) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      },
      "/",
      {
        wiki: {
          enabled: true,
          pageCount: 12,
          lastRunAt: null,
          lastRunState: null,
          stamp: "stamp-1",
        },
      },
    );
  });

  it("shows the Kanban row for an expanded Suite next to the Wiki row", async () => {
    await withSidebar(
      async (screen) => {
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        const kanban = screen.container.querySelector<HTMLElement>(
          '[data-testid="sidebar-suite-kanban-row"]',
        )!;
        expect(kanban.textContent).toContain("Kanban");
        expect(kanban.textContent).toContain("6");
        const wiki = screen.container.querySelector<HTMLElement>(
          '[data-testid="sidebar-suite-wiki-row"]',
        )!;
        expect(
          kanban.compareDocumentPosition(wiki) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      },
      "/",
      {
        wiki: {
          enabled: true,
          pageCount: 12,
          lastRunAt: null,
          lastRunState: null,
          stamp: "stamp-1",
        },
        kanban: {
          prefix: "PK",
          stamp: "stamp-1",
          counts: { todo: 2, in_progress: 1, blocked: 3, done: 4 },
        },
      },
    );
  });

  it("renders a Suite member's child and grandchild", async () => {
    await withSidebar(
      async (screen) => {
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        const member = threadItem(screen, "thread-member-active")!;
        const child = threadItem(screen, "thread-member-child")!;
        const grandchild = threadItem(screen, "thread-member-grandchild")!;
        expect(
          member.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
          child.compareDocumentPosition(grandchild) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(member.querySelector('[data-testid="sidebar-row-nested-marker"]')).toBeNull();
        expect(
          child.querySelector(
            '[data-testid="sidebar-row-nested"] [data-testid="sidebar-row-nested-marker"]',
          ),
        ).not.toBeNull();
        expect(
          grandchild.querySelector(
            '[data-testid="sidebar-row-nested"] [data-testid="sidebar-row-nested-marker"]',
          ),
        ).not.toBeNull();
      },
      "/",
      { nestedMemberThreads: true },
    );
  });

  it("does not dim an unsettled child under a settled Suite member", async () => {
    await withSidebar(
      async (screen) => {
        __setClientSettingsForTests({ ...getClientSettings(), showSettledSuiteThreads: true });
        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        await expect.element(screen.getByText("Child of settled member thread")).toBeVisible();

        const member = threadItem(screen, "thread-member-settled")!;
        const child = threadItem(screen, "thread-member-settled-child")!;
        expect(member.querySelector("[data-sidebar-row]")?.className).toContain(
          "text-secondary-label/70",
        );
        expect(child.querySelector("[data-sidebar-row]")?.className).not.toContain(
          "text-secondary-label/70",
        );
      },
      "/",
      { nestedMemberThreads: true },
    );
  });

  it("shows standalone threads under the Projects header and collapses them", async () => {
    await withSidebar(async (screen) => {
      expect(
        screen.container.querySelector('[data-testid="sidebar-threads-header"]'),
      ).not.toBeNull();
      await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Projects", exact: true }));
      expect(threadItem(screen, "thread-ordinary")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Projects", exact: true }));
      await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();
    });
  });

  it("exposes Projects, Archived, Environments and Settings in the footer", async () => {
    await withSidebar(async (screen) => {
      await expect.element(screen.getByRole("combobox", { name: "Projects" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Archived" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Environments" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Settings" })).toBeVisible();
    });
  });

  it("shows the real provider icon for primary and linked environment threads in a browser", async () => {
    expect(window.desktopBridge).toBeUndefined();
    await withSidebar(
      async (screen) => {
        await expect.element(screen.getByText("Ship billing", { exact: true })).toBeVisible();
        await expect.element(screen.getByText("Linked suite", { exact: true })).toBeVisible();
        await expect.element(screen.getByText("Ordinary thread", { exact: true })).toBeVisible();
        await expect.element(screen.getByText("Linked thread", { exact: true })).toBeVisible();
        for (const id of ["thread-ordinary", "thread-linked"]) {
          const icon = threadItem(screen, id)?.querySelector(
            '[data-provider-accent-color="#10a37f"]',
          );
          expect(icon).not.toBeNull();
          expect(icon?.querySelector("svg")).not.toBeNull();
        }

        await userEvent.click(screen.getByRole("button", { name: "Toggle Ship billing" }));
        await expect.element(screen.getByText("Member thread-member-linked")).toBeVisible();
        expect(
          screen
            .getByText("Member thread-member-linked", { exact: true })
            .element()
            .closest("button")
            ?.querySelector("svg"),
        ).toBeNull();

        await userEvent.click(screen.getByText("Member thread-member-linked", { exact: true }));
        await vi.waitFor(() =>
          expect(screen.router!.state.location.pathname).toBe(
            "/linked/local/environment-linked/thread-member-linked",
          ),
        );
        await expect
          .element(screen.getByText("Member thread-member-settled-unloaded", { exact: true }))
          .toBeVisible();
      },
      "/",
      { linkedEnvironment: true, showSettledSuiteThreads: true },
    );
  });

  it("follows a shared view snapshot with an expanded Suite and a collapsed section", async () => {
    await withSidebar(async (screen) => {
      expect(window.desktopBridge).toBeUndefined();
      await act(async () => {
        __applySharedViewStateSnapshotForTests([
          {
            key: "suitesExpanded",
            value: JSON.stringify([`${localEnvironmentId}:suite-active`]),
            rev: 1,
          },
          { key: "threadsSectionCollapsed", value: "true", rev: 2 },
        ]);
      });

      await expect.element(screen.getByText("Active member thread", { exact: true })).toBeVisible();
      expect(threadItem(screen, "thread-ordinary")).toBeNull();
      expect(
        screen
          .getByRole("button", { name: "Projects", exact: true })
          .element()
          .getAttribute("aria-expanded"),
      ).toBe("false");
    });
  });

  it("shows Back and Forward in a browser and navigates history without the Navigation API", async () => {
    expect(window.desktopBridge).toBeUndefined();
    using _navigation = stubGlobal("navigation", undefined);
    using backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    using forwardSpy = vi.spyOn(window.history, "forward").mockImplementation(() => {});
    await withSidebar(async (screen) => {
      const back = screen.getByRole("button", { name: "Go back" });
      const forward = screen.getByRole("button", { name: "Go forward" });
      await expect.element(back).toBeVisible();
      await expect.element(forward).toBeVisible();
      expect(back.element().hasAttribute("disabled")).toBe(false);
      expect(forward.element().hasAttribute("disabled")).toBe(false);
      await userEvent.click(back);
      await userEvent.click(forward);
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(forwardSpy).toHaveBeenCalledTimes(1);
    });
  });
});
