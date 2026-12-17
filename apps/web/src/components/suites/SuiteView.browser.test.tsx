import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProjectId,
  ProjectKnowledgeError,
  type ProjectKnowledgeSnapshot,
  type ProjectKnowledgeSnapshotInspection,
  type ProjectKnowledgeSummary,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";
import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");
const COORDINATOR_THREAD_ID = "suite-coordinator";

const state = vi.hoisted(() => ({
  suiteAtom: null as unknown as Atom.Writable<ScopedSuite | null>,
  received: true,
  unreachable: false,
  itemCount: 4,
  updateSuite: vi.fn(),
  removeSuiteThread: vi.fn(),
  kanbanList: vi.fn(),
  kanbanSetArtifactLink: vi.fn(),
  readSuiteArtifact: vi.fn(),
  writeSuiteArtifact: vi.fn(),
  deleteSuiteArtifact: vi.fn(),
  listSuiteMemories: vi.fn(),
  forgetSuiteMemory: vi.fn(),
  writeSuiteMemory: vi.fn(),
  undoSuiteMemory: vi.fn(),
  updateSuiteCommitment: vi.fn(),
  dismissSuiteNeedsYou: vi.fn(),
  listMemoryConsolidationRuns: vi.fn(),
  interruptTurn: vi.fn(),
  canOperate: true,
  canImport: true,
  runs: [] as ReadonlyArray<unknown>,
  chatViewProps: null as unknown,
  project: null as unknown,
  projects: null as unknown as ReadonlyArray<unknown> | null,
  projectServerConfig: null as unknown,
  serverConfigs: null as unknown as ReadonlyMap<EnvironmentId, unknown> | null,
  environments: null as unknown as ReadonlyArray<unknown> | null,
  readyEnvironmentIds: null as unknown as ReadonlyArray<EnvironmentId> | null,
  linkedEnvironmentsByHost: null as unknown as ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<EnvironmentId, string>
  > | null,
  projectSummary: null as unknown as ProjectKnowledgeSummary,
  projectSummaryAtom: null as unknown as Atom.Writable<ProjectKnowledgeSummary | null>,
  projectCommands: null as unknown as {
    writeProjectMemory: unknown;
    forgetProjectMemory: unknown;
    undoProjectMemory: unknown;
    writeProjectArtifact: unknown;
    deleteProjectArtifact: unknown;
    exportProjectSnapshot: unknown;
    inspectProjectSnapshot: unknown;
    importProjectSnapshot: unknown;
  },
  listProjectMemories: vi.fn(),
  readProjectArtifact: vi.fn(),
  writeProjectMemory: vi.fn(),
  forgetProjectMemory: vi.fn(),
  undoProjectMemory: vi.fn(),
  writeProjectArtifact: vi.fn(),
  deleteProjectArtifact: vi.fn(),
  exportProjectSnapshot: vi.fn(),
  inspectProjectSnapshot: vi.fn(),
  importProjectSnapshot: vi.fn(),
  queryCache: new Map<string, unknown>(),
}));

vi.mock(import("../../state/projectKnowledge"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const allowed = Atom.make(true);
  const command = () => ({ permissionAtom: () => allowed });
  const importCommand = { permissionAtom: () => Atom.make(state.canImport) };
  const summaryAtom = Atom.make<ProjectKnowledgeSummary | null>(null).pipe(Atom.keepAlive);
  state.projectSummaryAtom = summaryAtom;
  const projectCommands = {
    writeProjectMemory: command(),
    forgetProjectMemory: command(),
    undoProjectMemory: command(),
    writeProjectArtifact: command(),
    deleteProjectArtifact: command(),
    exportProjectSnapshot: command(),
    inspectProjectSnapshot: command(),
    importProjectSnapshot: importCommand,
  };
  state.projectCommands = projectCommands;
  return {
    ...actual,
    projectKnowledgeQueries: {
      listMemories: "project-list-memories",
      listArtifacts: "project-list-artifacts",
      readArtifact: "project-read-artifact",
    } as never,
    projectKnowledgeCommands: projectCommands as never,
    useProjectKnowledgeSummary: (() => useAtomValue(summaryAtom)) as never,
  };
});

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const allowed = Atom.make(true);
  const command = () => ({ permissionAtom: () => allowed });
  const suite = Atom.make<ScopedSuite | null>(null).pipe(Atom.keepAlive);
  state.suiteAtom = suite;
  return {
    useSuite: (() => useAtomValue(suite)) as never,
    useSuites: (() => {
      const current = useAtomValue(suite);
      return current === null ? [] : [current];
    }) as never,
    useSuiteSnapshotReceived: (() => state.received) as never,
    useSuiteEnvironmentUnreachable: (() => state.unreachable) as never,
    suiteCommands: {
      createSuite: command(),
      updateSuite: command(),
      removeSuiteThread: command(),
      kanbanList: command(),
      kanbanSetArtifactLink: command(),
      readSuiteArtifact: command(),
      writeSuiteArtifact: command(),
      deleteSuiteArtifact: command(),
      listSuiteMemories: command(),
      forgetSuiteMemory: command(),
      writeSuiteMemory: command(),
      undoSuiteMemory: command(),
      updateSuiteCommitment: command(),
      dismissSuiteNeedsYou: command(),
      listMemoryConsolidationRuns: command(),
      getMemoryConsolidationRun: command(),
      listMemoryConsolidationProposals: command(),
      applyMemoryConsolidationLosslessSet: command(),
      approveMemoryConsolidationProposal: command(),
      dismissMemoryConsolidationProposal: command(),
      approveAllMemoryConsolidationProposals: command(),
      undoMemoryConsolidationRun: command(),
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../state/suites");
  const byCommand = new Map<unknown, unknown>([
    [suiteCommands.updateSuite, state.updateSuite],
    [suiteCommands.removeSuiteThread, state.removeSuiteThread],
    [suiteCommands.kanbanList, state.kanbanList],
    [suiteCommands.kanbanSetArtifactLink, state.kanbanSetArtifactLink],
    [suiteCommands.readSuiteArtifact, state.readSuiteArtifact],
    [suiteCommands.writeSuiteArtifact, state.writeSuiteArtifact],
    [suiteCommands.deleteSuiteArtifact, state.deleteSuiteArtifact],
    [suiteCommands.listSuiteMemories, state.listSuiteMemories],
    [suiteCommands.forgetSuiteMemory, state.forgetSuiteMemory],
    [suiteCommands.writeSuiteMemory, state.writeSuiteMemory],
    [suiteCommands.undoSuiteMemory, state.undoSuiteMemory],
    [suiteCommands.updateSuiteCommitment, state.updateSuiteCommitment],
    [suiteCommands.dismissSuiteNeedsYou, state.dismissSuiteNeedsYou],
    [suiteCommands.listMemoryConsolidationRuns, state.listMemoryConsolidationRuns],
    [suiteCommands.getMemoryConsolidationRun, vi.fn()],
    [suiteCommands.listMemoryConsolidationProposals, vi.fn()],
    [suiteCommands.applyMemoryConsolidationLosslessSet, vi.fn()],
    [suiteCommands.approveMemoryConsolidationProposal, vi.fn()],
    [suiteCommands.dismissMemoryConsolidationProposal, vi.fn()],
    [suiteCommands.approveAllMemoryConsolidationProposals, vi.fn()],
    [suiteCommands.undoMemoryConsolidationRun, vi.fn()],
  ]);
  return {
    useAtomCommand: ((command: unknown) => {
      const known = byCommand.get(command);
      if (known !== undefined) return known;
      if (command === state.projectCommands?.writeProjectMemory) return state.writeProjectMemory;
      if (command === state.projectCommands?.forgetProjectMemory) return state.forgetProjectMemory;
      if (command === state.projectCommands?.undoProjectMemory) return state.undoProjectMemory;
      if (command === state.projectCommands?.writeProjectArtifact)
        return state.writeProjectArtifact;
      if (command === state.projectCommands?.deleteProjectArtifact) {
        return state.deleteProjectArtifact;
      }
      if (command === state.projectCommands?.exportProjectSnapshot) {
        return state.exportProjectSnapshot;
      }
      if (command === state.projectCommands?.inspectProjectSnapshot) {
        return state.inspectProjectSnapshot;
      }
      if (command === state.projectCommands?.importProjectSnapshot) {
        return state.importProjectSnapshot;
      }
      return vi.fn();
    }) as never,
  };
});

vi.mock(import("../../state/use-atom-query-runner"), () => ({
  useAtomQueryRunner: ((family: unknown, options?: { readonly refresh?: boolean }) => {
    if (family !== "project-list-memories" && family !== "project-read-artifact") {
      return vi.fn();
    }
    const execute =
      family === "project-list-memories" ? state.listProjectMemories : state.readProjectArtifact;
    return async (target: unknown) => {
      const key = `${String(family)}:${JSON.stringify(target)}`;
      if (options?.refresh !== true && state.queryCache.has(key)) {
        return state.queryCache.get(key);
      }
      const result = await execute(target);
      state.queryCache.set(key, result);
      return result;
    };
  }) as never,
}));

// The Suite agent's own chat and the sidebar's status indicators have their own tests.
vi.mock(import("../ChatView"), () => ({
  default: ((props: unknown) => {
    state.chatViewProps = props;
    return <div data-testid="suite-chat">Suite chat</div>;
  }) as never,
}));
vi.mock(import("../ThreadStatusIndicators"), () => ({
  ThreadRowLeadingStatus: (() => null) as never,
}));
vi.mock(import("../ChatMarkdown"), () => ({
  default: (({ text }: { readonly text: string }) => (
    <div data-testid="artifact-markdown">{text}</div>
  )) as never,
}));
vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShells: (() => []) as never,
  useQuietThreadShell: ((ref: { readonly threadId: string } | null) =>
    ref !== null && String(ref.threadId) === "suite-coordinator"
      ? { id: ref.threadId, title: "Suite agent", itemCount: state.itemCount, latestRun: null }
      : null) as never,
  useQuietThreadProjection: ((ref: { readonly threadId: string } | null) =>
    ref !== null && String(ref.threadId) === COORDINATOR_THREAD_ID
      ? { environmentId, projection: { runs: state.runs } }
      : null) as never,
  useProject: (() => state.project) as never,
  useProjects: (() => state.projects ?? (state.project === null ? [] : [state.project])) as never,
  useProjectSnapshotReadyEnvironmentIds: (() =>
    new Set(state.readyEnvironmentIds ?? [environmentId])) as never,
  useServerConfigs: (() =>
    state.serverConfigs ??
    new Map(
      state.projectServerConfig === null ? [] : [[environmentId, state.projectServerConfig]],
    )) as never,
}));
vi.mock(import("../../state/environments"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironments: (() => {
      if (state.environments !== null) {
        return {
          isReady: true,
          networkStatus: "online",
          environments: state.environments,
          presentationById: new Map(),
        };
      }
      return actual.useEnvironments();
    }) as never,
  };
});
vi.mock(import("../../state/peerLinks"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useLinkedEnvironmentsFor: ((_ids: unknown, enabled: boolean) =>
      enabled && state.linkedEnvironmentsByHost !== null
        ? { byHost: state.linkedEnvironmentsByHost, loading: false }
        : { byHost: new Map(), loading: false }) as never,
  };
});
vi.mock(import("../../state/session"), async (original) => {
  const actual = await original();
  return { ...actual, useEnvironmentScope: (() => state.canOperate) as never };
});
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => state.interruptTurn) as never,
}));

import { ProjectKnowledgeView } from "../projects/ProjectKnowledgeView";
import { SuiteView } from "./SuiteView";

const ARTIFACTS = [
  {
    name: "plan.md",
    revision: 4,
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: null,
    size: 18,
  },
  {
    name: "notes.md",
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    updatedByThreadId: null,
    size: 6,
  },
];

const MEMORIES = [
  {
    key: "workspace",
    text: "Everything happens in the monorepo worktree.",
    kind: "fact" as const,
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: ThreadId.make(COORDINATOR_THREAD_ID),
    origin: "coordinator" as const,
    versions: 2,
  },
];

const COMMITMENTS = [
  {
    id: "commitment-review",
    outcome: "Beta build is on the desktop channel",
    doneWhen: "The signed build installs from the beta channel.",
    owner: "coordinator" as const,
    threadEnvironmentId: environmentId,
    threadId: ThreadId.make(COORDINATOR_THREAD_ID),
    runId: null,
    state: "ready_for_review" as const,
    dueAt: "2026-02-10T09:00:00.000Z",
    retryAt: null,
    resolution: null,
    evidence: "Build 4021 is on the beta channel.",
    reliesOn: ["workspace"],
    flag: null,
    source: "agent" as const,
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-02T00:00:00.000Z",
    closedAt: null,
  },
  {
    id: "commitment-decision",
    outcome: "Release notes need a decision",
    doneWhen: "You pick the release date.",
    owner: "user" as const,
    threadEnvironmentId: null,
    threadId: null,
    runId: null,
    state: "waiting_user" as const,
    dueAt: null,
    retryAt: null,
    resolution: null,
    evidence: null,
    reliesOn: [],
    flag: "workspace changed after this opened",
    source: "user_intent" as const,
    createdAt: "2026-02-03T00:00:00.000Z",
    updatedAt: "2026-02-03T00:00:00.000Z",
    closedAt: null,
  },
  {
    id: "commitment-done",
    outcome: "Onboarding doc written",
    doneWhen: "docs/onboarding.md exists.",
    owner: "coordinator" as const,
    threadEnvironmentId: null,
    threadId: null,
    runId: null,
    state: "done" as const,
    dueAt: null,
    retryAt: null,
    resolution: "Wrote it with the Suite agent.",
    evidence: null,
    reliesOn: [],
    flag: null,
    source: "agent" as const,
    createdAt: "2026-01-20T00:00:00.000Z",
    updatedAt: "2026-01-25T00:00:00.000Z",
    closedAt: "2026-01-25T00:00:00.000Z",
  },
];

const NEEDS_YOU = [
  {
    id: "needs-approval",
    kind: "approval" as const,
    title: "Approve the beta release",
    detail: "The Suite agent wants to publish build 4021.",
    threadEnvironmentId: environmentId,
    threadId: ThreadId.make("worker-thread"),
    commitmentId: "commitment-review",
    activityId: null,
    since: "2026-02-02T00:00:00.000Z",
    notifiedAt: null,
  },
  {
    id: "needs-decision",
    kind: "needs_user" as const,
    title: "Pick the release date",
    detail: null,
    threadEnvironmentId: null,
    threadId: null,
    commitmentId: null,
    activityId: "turn-1",
    since: "2026-02-03T00:00:00.000Z",
    notifiedAt: null,
  },
];

const ACTIVITY = [
  {
    id: "turn-1",
    messageId: "message:suite-wake:turn-1",
    reasons: ["A commitment came due", "A member thread needs a decision"],
    catchUp: false,
    dispatchedAt: "2026-02-04T00:00:00.000Z",
    outcome: "nothing" as const,
    summary: "It found nothing to do.",
    checked: ["Checked the beta channel"],
    recordedAt: "2026-02-04T00:01:00.000Z",
  },
  {
    id: "turn-2",
    messageId: "message:suite-wake:turn-2",
    reasons: [],
    catchUp: true,
    dispatchedAt: "2026-02-05T00:00:00.000Z",
    outcome: null,
    summary: null,
    checked: [],
    recordedAt: null,
  },
];

function makeSuite(overrides: Partial<ScopedSuite> = {}): ScopedSuite {
  return {
    id: suiteId,
    title: "Ship the beta",
    slug: "ship-the-beta",
    goal: "Ship the Suites beta to the desktop app",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make(COORDINATOR_THREAD_ID),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    members: [
      {
        environmentId,
        threadId: ThreadId.make("worker-thread"),
        title: "Worker thread",
        source: "launched",
        addedAt: "2026-01-02T00:00:00.000Z",
      },
    ],
    artifacts: ARTIFACTS,
    memoryCount: 1,
    memoryStamp: "1:2026-02-01T00:00:00.000Z:2",
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
    environmentId,
    ...overrides,
  };
}

function artifact(name: string, content: string) {
  const summary = ARTIFACTS.find((entry) => entry.name === name) ?? ARTIFACTS[0]!;
  return { ...summary, name, content };
}

function failure(error: unknown) {
  return { _tag: "Failure" as const, cause: Cause.fail(error) };
}

function buttonsMatching(container: HTMLElement, name: string | RegExp) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter((button) => {
    const label = button.textContent?.trim() ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
}

function reset(
  overrides: Partial<ScopedSuite> = {},
  options: {
    readonly missing?: boolean;
    readonly received?: boolean;
    readonly unreachable?: boolean;
    readonly runs?: ReadonlyArray<unknown>;
    readonly canOperate?: boolean;
  } = {},
) {
  vi.clearAllMocks();
  appAtomRegistry.set(state.suiteAtom, options.missing ? null : makeSuite(overrides));
  state.chatViewProps = null;
  state.received = options.received ?? true;
  state.unreachable = options.unreachable ?? false;
  state.itemCount = 4;
  state.runs = options.runs ?? [];
  state.canOperate = options.canOperate ?? true;
  state.interruptTurn.mockResolvedValue(AsyncResult.success({ sequence: 1 }));
  state.updateSuite.mockImplementation(async ({ input }) =>
    AsyncResult.success({ ...makeSuite(), ...input }),
  );
  state.removeSuiteThread.mockResolvedValue(AsyncResult.success(makeSuite()));
  const kanbanCard = {
    id: "card-001",
    suiteId,
    cardKey: "PK-001",
    seq: 1,
    title: "Beta launch card",
    status: "todo",
    position: 0,
    archivedAt: null,
    commentCount: 0,
    artifactCount: 1,
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
  state.kanbanList.mockImplementation(async ({ input }: { input: Record<string, unknown> }) => {
    const cards = input.artifact === undefined ? [kanbanCard] : [kanbanCard];
    return AsyncResult.success({ cards, total: cards.length });
  });
  state.kanbanSetArtifactLink.mockResolvedValue(
    AsyncResult.success({
      ...kanbanCard,
      artifacts: ["plan.md"],
      comments: [],
      description: "",
      commentOffset: 0,
    }),
  );
  state.readSuiteArtifact.mockImplementation(async ({ input }: { input: { name: string } }) =>
    AsyncResult.success(artifact(input.name, "Step one\n\nDo the thing.")),
  );
  state.writeSuiteArtifact.mockImplementation(
    async ({ input }: { input: { name: string; content: string; expectedRevision?: number } }) =>
      AsyncResult.success({
        ...artifact(input.name, input.content),
        revision: (input.expectedRevision ?? 0) + 1,
      }),
  );
  state.deleteSuiteArtifact.mockResolvedValue(AsyncResult.success({ removed: true }));
  state.listSuiteMemories.mockResolvedValue(AsyncResult.success({ entries: MEMORIES }));
  state.forgetSuiteMemory.mockResolvedValue(AsyncResult.success({ removed: true, total: 0 }));
  state.writeSuiteMemory.mockImplementation(async ({ input }) =>
    AsyncResult.success({
      entry: { ...MEMORIES[0]!, key: input.key, text: input.text },
      total: 1,
    }),
  );
  state.undoSuiteMemory.mockResolvedValue(AsyncResult.success({ entry: MEMORIES[0] }));
  state.updateSuiteCommitment.mockImplementation(async ({ input }) =>
    AsyncResult.success({
      ...COMMITMENTS[0]!,
      id: input.commitmentId,
      state: input.state,
    }),
  );
  state.dismissSuiteNeedsYou.mockResolvedValue(AsyncResult.success({ removed: true }));
  state.listMemoryConsolidationRuns.mockResolvedValue(AsyncResult.success({ runs: [] }));
}

async function mountSuite(
  overrides: Partial<ScopedSuite> = {},
  options: {
    readonly missing?: boolean;
    readonly received?: boolean;
    readonly unreachable?: boolean;
    readonly runs?: ReadonlyArray<unknown>;
    readonly canOperate?: boolean;
    readonly width?: number;
  } = {},
) {
  reset(overrides, options);
  const container = document.createElement("div");
  container.style.width = `${options.width ?? 1400}px`;
  container.style.height = "900px";
  const screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteView environmentId={environmentId} suiteId={suiteId} />
    </RegistryContext.Provider>,
    { container },
  );
  return screen;
}

const DETAILS_WIDTH_STORAGE_KEY = "kcode.suiteDetailsWidth";

/** The resize behaviour depends on the app's container-query width classes. */
function appendStylesheet() {
  const styles = document.createElement("style");
  styles.textContent = stylesheet;
  document.head.append(styles);
  return styles;
}

function clearDetailsWidth(): Disposable {
  const previous = localStorage.getItem(DETAILS_WIDTH_STORAGE_KEY);
  localStorage.removeItem(DETAILS_WIDTH_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(DETAILS_WIDTH_STORAGE_KEY);
      else localStorage.setItem(DETAILS_WIDTH_STORAGE_KEY, previous);
    },
  };
}

/** Synthetic pointer events have no active browser pointer to capture. */
async function dragDetailsHandle(handle: HTMLElement, fromX: number, toX: number) {
  using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  const pointer = { bubbles: true, pointerId: 1, button: 0 };
  await act(() => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: fromX }));
    handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: toX }));
  });
  await act(() => {
    handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: toX }));
  });
}

function detailsPane(screen: Screen) {
  return screen.container.querySelector<HTMLElement>("[data-suite-details]")!;
}

function detailsHandle(screen: Screen) {
  return screen.getByRole("separator", { name: "Resize Suite details" }).element() as HTMLElement;
}

function storedDetailsWidth() {
  const value = localStorage.getItem(DETAILS_WIDTH_STORAGE_KEY);
  return value === null ? null : (JSON.parse(value) as number);
}

it("says a Suite does not exist on an environment this client cannot reach", async () => {
  await using screen = await mountSuite({}, { missing: true, received: false, unreachable: true });

  await expect.element(screen.getByText("This Suite does not exist.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back to chats" })).toBeVisible();
  expect(screen.container.querySelector("[aria-busy]")).toBeNull();
});

it("keeps the loading skeleton while a reachable environment has not answered yet", async () => {
  await using screen = await mountSuite({}, { missing: true, received: false, unreachable: false });

  expect(screen.container.querySelector("[aria-busy]")).not.toBeNull();
  expect(screen.container.textContent).not.toContain("This Suite does not exist.");
});

it("shows the Suite title and tab counts", async () => {
  await using screen = await mountSuite();

  await expect.element(screen.getByText("Ship the beta")).toBeVisible();
  await expect.element(screen.getByText("Suites")).toBeVisible();
  const breadcrumb = screen.container.querySelector('nav[aria-label="Suite breadcrumb"]');
  expect(breadcrumb?.textContent).toContain("Suites");
  expect(breadcrumb?.textContent).toContain("Ship the beta");
  const header = screen.container.querySelector("header")!;
  const heading = header.querySelector("h1")!;
  expect(heading.textContent).not.toContain("Ship the Suites beta to the desktop app");
  const goalDescriptionId = heading.getAttribute("aria-describedby");
  expect(goalDescriptionId).toBeTruthy();
  expect(heading.ownerDocument.getElementById(goalDescriptionId!)?.textContent).toBe(
    "Ship the Suites beta to the desktop app",
  );
  expect(screen.getByRole("button", { name: /Artifacts/ }).element().textContent).toContain("2");
  expect(screen.getByRole("button", { name: /Memories/ }).element().textContent).toContain("1");
  expect(screen.getByRole("button", { name: /Threads/ }).element().textContent).toContain("1");
  // The tab strip is the pane's own top bar, and a zero count shows no number.
  expect(
    screen.container
      .querySelector("[data-suite-details]")!
      .contains(screen.getByRole("button", { name: /Threads/ }).element()),
  ).toBe(true);
  expect(screen.getByRole("button", { name: /Needs you/ }).element().textContent).toBe("Needs you");
  await expect.element(screen.getByTestId("suite-chat")).toBeVisible();
});

it("shows the Suite's icon in the header", async () => {
  await using screen = await mountSuite({ icon: "rocket" });

  const header = screen.container.querySelector("header")!;
  const icon = header.querySelector<HTMLElement>('[data-testid="suite-icon"]')!;
  expect(icon.getAttribute("data-icon")).toBe("rocket");
  expect(icon.getAttribute("data-color")).toBe("blue");
  expect(icon.getAttribute("class")).toContain("text-blue-600");
  expect(header.querySelector('[data-testid="sidebar-suite-color-dot"]')).toBeNull();
  await expect.element(screen.getByText("Ship the beta")).toBeVisible();
});

it("edits the Suite's standing instructions beside its title and goal", async () => {
  await using screen = await mountSuite({ instructions: "Never merge on Fridays." });

  await userEvent.click(screen.getByRole("button", { name: "Suite actions" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Edit suite" }));
  const editor = screen.getByRole("textbox", { name: "Instructions" });
  await expect.element(editor).toHaveValue("Never merge on Fridays.");
  await userEvent.clear(editor);
  await userEvent.fill(editor, "  Ask before any release.  ");
  // The test viewport is shorter than the dialog, so the button is clicked directly.
  (screen.getByRole("button", { name: "Save" }).element() as HTMLButtonElement).click();
  await vi.waitFor(() => expect(state.updateSuite).toHaveBeenCalled());

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: {
      suiteId,
      title: "Ship the beta",
      goal: "Ship the Suites beta to the desktop app",
      instructions: "Ask before any release.",
    },
  });
});

it("gives the Suite agent's chat the model picker without the permissions control", async () => {
  await using screen = await mountSuite();

  await expect.element(screen.getByTestId("suite-chat")).toBeVisible();
  expect(state.chatViewProps).toMatchObject({
    presentation: "panel",
    panelModelPicker: true,
  });
});

it("opens an artifact, renders it, and saves an edit at the loaded revision", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /plan\.md/ }));
  expect(state.readSuiteArtifact).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, name: "plan.md" },
  });
  await expect.element(screen.getByTestId("artifact-markdown")).toBeVisible();
  expect(screen.getByTestId("artifact-markdown").element().textContent).toContain("Step one");

  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const editor = screen.getByRole("textbox", { name: "Artifact content" });
  await userEvent.clear(editor);
  await userEvent.fill(editor, "Step two");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));

  expect(state.writeSuiteArtifact).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, name: "plan.md", content: "Step two", expectedRevision: 4 },
  });
});

it("shows an artifact's linked Kanban card chip", async () => {
  await using screen = await mountSuite({
    kanban: {
      prefix: "PK",
      stamp: "stamp-1",
      counts: { todo: 1, in_progress: 0, blocked: 0, done: 0 },
    },
  });

  await userEvent.click(screen.getByRole("button", { name: /plan\.md/ }));
  await expect.element(screen.getByText("Beta launch card")).toBeVisible();
  expect(state.kanbanList).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, artifact: "plan.md", includeArchived: true, limit: 500 },
  });
  expect(screen.container.textContent).toContain("PK-001");
  expect(screen.container.textContent).toContain("Linked Kanban cards");
});

it("shows a conflict message inline with a reload action", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /plan\.md/ }));
  await expect.element(screen.getByTestId("artifact-markdown")).toBeVisible();
  expect(screen.getByTestId("artifact-markdown").element().textContent).toContain("Step one");

  state.writeSuiteArtifact.mockResolvedValueOnce(
    failure(new Error("This artifact changed. Reload to see the new version.")),
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await userEvent.click(screen.getByRole("button", { name: "Save" }));

  await expect
    .element(screen.getByText("This artifact changed. Reload to see the new version."))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reload" })).toBeVisible();
});

it("deletes an artifact after confirmation", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /notes\.md/ }));
  await expect.element(screen.getByTestId("artifact-markdown")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Delete artifact" }));
  await expect.element(screen.getByText("Delete artifact?")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Delete" }));

  expect(state.deleteSuiteArtifact).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, name: "notes.md" },
  });
});

it("lists memories and forgets one", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /Memories/ }));
  expect(state.listSuiteMemories).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, limit: 10 },
  });
  await expect
    .element(screen.getByText("Everything happens in the monorepo worktree."))
    .toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Forget workspace" }));
  expect(state.forgetSuiteMemory).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, key: "workspace" },
  });
});

it("refetches the memories when the snapshot's memory stamp moves", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /Memories/ }));
  expect(state.listSuiteMemories).toHaveBeenCalledTimes(1);

  await act(() =>
    appAtomRegistry.set(
      state.suiteAtom,
      makeSuite({ memoryStamp: "1:2026-02-01T00:00:00.000Z:7" }),
    ),
  );

  await vi.waitFor(() => expect(state.listSuiteMemories).toHaveBeenCalledTimes(2));
});

it("lists commitments with the open ones first and marks one done", async () => {
  await using screen = await mountSuite({ commitments: COMMITMENTS });

  expect(screen.getByRole("button", { name: /Commitments/ }).element().textContent).toContain("2");
  await userEvent.click(screen.getByRole("button", { name: /Commitments/ }));
  expect(state.listSuiteMemories).toHaveBeenCalledWith({ environmentId, input: { suiteId } });

  await expect.element(screen.getByText("Beta build is on the desktop channel")).toBeVisible();
  await expect.element(screen.getByText("Ready for review")).toBeVisible();
  await expect.element(screen.getByText("Release notes need a decision")).toBeVisible();
  await expect.element(screen.getByText("Waiting on you")).toBeVisible();
  await expect.element(screen.getByText("workspace changed after this opened")).toBeVisible();
  await expect.element(screen.getByText("Closed")).toBeVisible();
  await expect.element(screen.getByText("Onboarding doc written")).toBeVisible();

  const rows = [...screen.container.querySelectorAll("[data-suite-commitment]")];
  expect(rows[0]?.textContent).toContain("Release notes need a decision");

  // The decision the review waits on is one Correct away, right on the row.
  await expect.element(screen.getByRole("button", { name: "Correct workspace" })).toBeVisible();

  const reviewRow = screen
    .getByText("Beta build is on the desktop channel")
    .element()
    .closest("li")!;
  const markDone = [...reviewRow.querySelectorAll("button")].find(
    (button) => button.textContent === "Mark done",
  )!;
  await userEvent.click(markDone);

  expect(state.updateSuiteCommitment).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, commitmentId: "commitment-review", state: "done" },
  });
});

it("lists what needs you first and dismisses only what the user can close", async () => {
  await using screen = await mountSuite({ needsYou: NEEDS_YOU });

  const strip = screen.container.querySelector('[aria-label="Suite details"]')!;
  const tabs = [...strip.querySelectorAll("button")].map((button) => button.textContent ?? "");
  expect(tabs[0]).toContain("Needs you");
  expect(screen.getByRole("button", { name: /Needs you/ }).element().textContent).toContain("2");
  // A Suite with open decisions opens on them.
  await expect.element(screen.getByText("Approve the beta release")).toBeVisible();
  await expect.element(screen.getByText("Approval")).toBeVisible();
  await expect.element(screen.getByText("Pick the release date")).toBeVisible();
  // Only the approval names a thread; only the needs_user item can be dismissed.
  expect(buttonsMatching(screen.container, "Open thread")).toHaveLength(1);
  expect(buttonsMatching(screen.container, "Dismiss")).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(state.dismissSuiteNeedsYou).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, itemId: "needs-decision" },
  });
});

it("says nothing needs you when the Suite has no open decisions", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: /Needs you/ }));
  await expect.element(screen.getByText("Nothing needs you.")).toBeVisible();
  await expect.element(screen.getByText("No background checks yet.")).toBeVisible();
});

it("expands a background check to its summary, reasons, and what it checked", async () => {
  await using screen = await mountSuite({ activity: ACTIVITY });

  await userEvent.click(screen.getByRole("button", { name: /Needs you/ }));
  const checks = buttonsMatching(screen.container, /Background check/);
  expect(checks).toHaveLength(2);
  expect(screen.container.textContent).toContain("Nothing to do");
  expect(screen.container.textContent).toContain("Running");
  await expect.element(screen.getByText("Catch-up")).toBeVisible();
  expect(screen.container.textContent).not.toContain("A commitment came due");

  await userEvent.click(checks[0]!);
  expect(checks[0]!.getAttribute("aria-expanded")).toBe("true");
  await expect.element(screen.getByText("It found nothing to do.")).toBeVisible();
  await expect.element(screen.getByText("Why it woke")).toBeVisible();
  await expect.element(screen.getByText("A commitment came due")).toBeVisible();
  await expect.element(screen.getByText("What it checked")).toBeVisible();
  await expect.element(screen.getByText("Checked the beta channel")).toBeVisible();
});

it("lists member threads with their source and removes one", async () => {
  await using screen = await mountSuite({
    members: [
      {
        environmentId,
        threadId: ThreadId.make("worker-thread"),
        title: "Worker thread",
        source: "launched",
        addedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        environmentId: EnvironmentId.make("linked-machine"),
        threadId: ThreadId.make("outside-thread"),
        title: "Outside thread",
        source: "adopted",
        addedAt: "2026-01-03T00:00:00.000Z",
      },
    ],
  });

  await userEvent.click(screen.getByRole("button", { name: /Threads/ }));
  await expect.element(screen.getByText("Worker thread")).toBeVisible();
  await expect.element(screen.getByText("Launched")).toBeVisible();
  await expect.element(screen.getByText("Outside thread")).toBeVisible();
  await expect.element(screen.getByText("Adopted")).toBeVisible();
  await expect.element(screen.getByText("Linked machine")).toBeVisible();

  const workerRow = screen.getByText("Worker thread").element().closest("li")!;
  await userEvent.click(
    workerRow.querySelector<HTMLButtonElement>('button[aria-label="Remove from suite"]')!,
  );
  expect(state.removeSuiteThread).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, environmentId, threadId: ThreadId.make("worker-thread") },
  });
});

it("archives the Suite from the header menu", async () => {
  await using screen = await mountSuite();

  await userEvent.click(screen.getByRole("button", { name: "Suite actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Archive suite" }));

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, archived: true },
  });
});

it("marks an archived Suite and offers to unarchive it", async () => {
  await using screen = await mountSuite({ archivedAt: "2026-02-01T00:00:00.000Z" });

  await expect.element(screen.getByText("Archived")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Suite actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Unarchive suite" }));

  expect(state.updateSuite).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, archived: false },
  });
});

const BACKGROUND_CHECK_RUN = {
  id: "run:background-check",
  userMessageId: "message:suite-wake:turn-2",
  status: "running",
};

it("stops the run behind the background check", async () => {
  await using screen = await mountSuite({}, { runs: [BACKGROUND_CHECK_RUN] });

  const stop = screen.getByRole("button", { name: "Stop background check" });
  await expect.element(stop).toBeVisible();
  await userEvent.click(stop);

  await vi.waitFor(() =>
    expect(state.interruptTurn).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId: ThreadId.make(COORDINATOR_THREAD_ID),
        runId: "run:background-check",
        holdQueue: false,
      },
    }),
  );
});

it("offers no Stop while nothing is running in the background", async () => {
  await using screen = await mountSuite();

  expect(screen.container.querySelector("[data-suite-background-check]")).toBeNull();
});

it("shows the running check but no usable Stop without the operate scope", async () => {
  await using screen = await mountSuite({}, { runs: [BACKGROUND_CHECK_RUN], canOperate: false });

  await expect.element(screen.getByText("Checking…")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Stop background check" }))
    .toBeDisabled();
});

it("resizes the details pane by drag and restores the saved width on mount", async () => {
  const styles = appendStylesheet();
  using _storage = clearDetailsWidth();
  try {
    await using screen = await mountSuite();
    const aside = detailsPane(screen);
    expect(aside.getBoundingClientRect().width).toBe(380);

    // Dragging the left edge left widens the pane.
    await dragDetailsHandle(detailsHandle(screen), 500, 400);

    expect(aside.getBoundingClientRect().width).toBe(480);
    expect(storedDetailsWidth()).toBe(480);

    await screen.unmount();
    await using restored = await mountSuite();
    expect(detailsPane(restored).getBoundingClientRect().width).toBe(480);
  } finally {
    styles.remove();
  }
});

it("clamps the details pane to the row and follows the keyboard and double-click reset", async () => {
  const styles = appendStylesheet();
  using _storage = clearDetailsWidth();
  try {
    await using screen = await mountSuite({}, { width: 1000 });
    const aside = detailsPane(screen);
    const row = aside.parentElement!;
    const maxWidth = Math.max(320, Math.min(720, row.clientWidth - 480));
    const handle = detailsHandle(screen);

    await dragDetailsHandle(handle, 500, -1000);
    expect(aside.getBoundingClientRect().width).toBe(maxWidth);

    await dragDetailsHandle(handle, 500, 5000);
    expect(aside.getBoundingClientRect().width).toBe(320);

    await act(() => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(aside.getBoundingClientRect().width).toBe(336);

    await act(() => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(aside.getBoundingClientRect().width).toBe(maxWidth);

    await act(() => {
      handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(aside.getBoundingClientRect().width).toBe(320);

    await act(() => {
      handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(aside.getBoundingClientRect().width).toBe(380);
    expect(localStorage.getItem(DETAILS_WIDTH_STORAGE_KEY)).toBeNull();
  } finally {
    styles.remove();
  }
});

const knowledgeProjectId = ProjectId.make("project-knowledge");
const knowledgeProject = {
  id: knowledgeProjectId,
  environmentId,
  title: "Web App",
  hasCustomTitle: true,
  workspaceRoot: "/work/web-app",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

function resetProjectKnowledge(enabled = true) {
  vi.clearAllMocks();
  state.queryCache.clear();
  state.canImport = true;
  state.exportProjectSnapshot.mockReset();
  state.inspectProjectSnapshot.mockReset();
  state.importProjectSnapshot.mockReset();
  state.project = knowledgeProject;
  state.projects = null;
  state.serverConfigs = null;
  state.environments = null;
  state.readyEnvironmentIds = null;
  state.linkedEnvironmentsByHost = null;
  state.projectServerConfig = {
    scratchWorkspaceRoot: null,
    settings: { projectKnowledge: { enabled } },
    environment: { platform: {} },
  };
  state.projectSummary = {
    projectId: knowledgeProjectId,
    memoryCount: 1,
    artifacts: [
      {
        name: "plan.md",
        revision: 4,
        updatedAt: "2026-02-01T00:00:00.000Z",
        updatedByThreadId: null,
        size: 18,
      },
    ],
    wikiEnabled: false,
    wikiSchedule: "off",
    revision: 1,
  };
  appAtomRegistry.set(state.projectSummaryAtom, state.projectSummary);
  state.listProjectMemories.mockResolvedValue(
    AsyncResult.success({
      entries: [
        {
          key: "workspace",
          text: "This project keeps its plan in an Artifact.",
          kind: "fact",
          updatedAt: "2026-02-01T00:00:00.000Z",
          updatedByThreadId: null,
          origin: "owner",
          versions: 0,
        },
      ],
      total: 1,
      hasMore: false,
    }),
  );
  state.readProjectArtifact.mockImplementation(async ({ input }: { input: { name: string } }) =>
    AsyncResult.success({
      ...state.projectSummary.artifacts[0]!,
      name: input.name,
      content: "The project plan.",
    }),
  );
  state.writeProjectMemory.mockResolvedValue(AsyncResult.success({ entry: null, total: 1 }));
  state.forgetProjectMemory.mockResolvedValue(AsyncResult.success({ removed: true, total: 0 }));
  state.undoProjectMemory.mockResolvedValue(AsyncResult.success({ entry: null }));
  state.writeProjectArtifact.mockResolvedValue(AsyncResult.success(null));
  state.deleteProjectArtifact.mockResolvedValue(AsyncResult.success({ removed: true }));
}

async function mountProjectKnowledge(
  tab: "memory" | "artifacts",
  artifact: string | null = null,
  target?: {
    readonly environmentId?: EnvironmentId;
    readonly projectId?: ProjectId;
  },
) {
  const container = document.createElement("div");
  container.style.width = "900px";
  container.style.height = "900px";
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ProjectKnowledgeView
        environmentId={target?.environmentId ?? environmentId}
        projectId={target?.projectId ?? knowledgeProjectId}
        tab={tab}
        artifact={artifact}
      />
    </RegistryContext.Provider>,
    { container },
  );
}

it("shows the project's memory entries and Artifacts", async () => {
  resetProjectKnowledge();
  await using memoryScreen = await mountProjectKnowledge("memory");
  await expect
    .element(memoryScreen.getByText("This project keeps its plan in an Artifact."))
    .toBeVisible();
  await expect.element(memoryScreen.getByText("Web App").first()).toBeVisible();
  expect(state.listProjectMemories).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId, limit: 10 },
  });

  await using artifactsScreen = await mountProjectKnowledge("artifacts", "plan.md");
  await expect.element(artifactsScreen.getByTestId("artifact-markdown")).toBeVisible();
  expect(state.readProjectArtifact).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId, name: "plan.md" },
  });
  expect(artifactsScreen.getByTestId("artifact-markdown").element().textContent).toContain(
    "The project plan.",
  );
});

it("shows the off state for an ineligible project", async () => {
  resetProjectKnowledge(false);
  await using screen = await mountProjectKnowledge("memory");
  await expect
    .element(screen.getByText("Project knowledge is off for this project."))
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open settings" })).toBeVisible();
  expect(state.listProjectMemories).not.toHaveBeenCalled();
});

it("shows the not-found state for a missing project", async () => {
  resetProjectKnowledge();
  state.project = null;
  await using screen = await mountProjectKnowledge("memory");
  await expect.element(screen.getByText("This project does not exist.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Back to chats" })).toBeVisible();
  expect(screen.getByText("Project knowledge is off for this project.").query()).toBeNull();
});

it("rereads project memories after a correction", async () => {
  resetProjectKnowledge();
  const entry = {
    key: "workspace",
    text: "This project keeps its plan in an Artifact.",
    kind: "fact" as const,
    updatedAt: "2026-02-01T00:00:00.000Z",
    updatedByThreadId: null,
    origin: "owner" as const,
    versions: 0,
  };
  let text = entry.text;
  state.listProjectMemories.mockImplementation(async () =>
    AsyncResult.success({ entries: [{ ...entry, text }], total: 1, hasMore: false }),
  );
  state.writeProjectMemory.mockImplementation(async ({ input }: { input: { text: string } }) => {
    text = input.text;
    return AsyncResult.success({ entry: { ...entry, text }, total: 1 });
  });
  await using screen = await mountProjectKnowledge("memory");
  await expect.element(screen.getByText(entry.text)).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Correct workspace" }));
  const input = screen.getByRole("textbox", { name: "Correction for workspace" });
  await userEvent.clear(input);
  await userEvent.fill(input, "Updated project memory.");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await expect.element(screen.getByText("Updated project memory.")).toBeVisible();
});

it("rereads a project Artifact revision after saving", async () => {
  resetProjectKnowledge();
  let artifact = { ...state.projectSummary.artifacts[0]!, content: "The project plan." };
  state.readProjectArtifact.mockImplementation(async ({ input }: { input: { name: string } }) =>
    AsyncResult.success({ ...artifact, name: input.name }),
  );
  state.writeProjectArtifact.mockImplementation(
    async ({ input }: { input: { name: string; content: string } }) => {
      artifact = {
        ...artifact,
        content: input.content,
        revision: artifact.revision + 1,
      };
      return AsyncResult.success({ ...artifact, name: input.name });
    },
  );
  await using screen = await mountProjectKnowledge("artifacts", "plan.md");
  await expect
    .element(screen.getByTestId("artifact-markdown"))
    .toHaveTextContent("The project plan.");

  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const editor = screen.getByRole("textbox", { name: "Artifact content" });
  await userEvent.clear(editor);
  await userEvent.fill(editor, "Updated plan.");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await expect.element(screen.getByTestId("artifact-markdown")).toHaveTextContent("Updated plan.");
  await expect.element(screen.getByText("rev 5")).toBeVisible();
});

const knowledgeSnapshot: ProjectKnowledgeSnapshot = {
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
  digest: "digest-1",
};

const nonEmptyInspection: ProjectKnowledgeSnapshotInspection = {
  title: "Web App",
  repository: { canonicalKey: "github.com/example/web-app" },
  exportedAt: "2026-12-17T10:00:00.000Z",
  incoming: { memories: 2, artifacts: 1, wikiPages: 3 },
  current: { memories: 1, artifacts: 1, wikiPages: 0 },
  merge: { memories: 1, artifacts: 0 },
};

const emptyInspection: ProjectKnowledgeSnapshotInspection = {
  ...nonEmptyInspection,
  current: { memories: 0, artifacts: 0, wikiPages: 0 },
  merge: { memories: 2, artifacts: 1 },
};

async function openImportFromFile(screen: Screen) {
  await userEvent.click(screen.getByRole("button", { name: "Project knowledge actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Import snapshot…" }));
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  await userEvent.upload(
    input,
    new File([JSON.stringify(knowledgeSnapshot)], "snapshot.json", { type: "application/json" }),
  );
}

it("exports the project knowledge snapshot as a dated JSON file", async () => {
  resetProjectKnowledge();
  state.exportProjectSnapshot.mockResolvedValue(AsyncResult.success(knowledgeSnapshot));
  await using screen = await mountProjectKnowledge("memory");
  using _timers = fakeTimers({ now: Date.UTC(2026, 11, 17, 12) });
  let filename: string | null = null;
  using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:snapshot");
  using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filename = this.download;
  });

  await userEvent.click(screen.getByRole("button", { name: "Project knowledge actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Export snapshot" }));

  await vi.waitFor(() => expect(state.exportProjectSnapshot).toHaveBeenCalledTimes(1));
  expect(state.exportProjectSnapshot).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId },
  });
  expect(filename).toBe("web-app-knowledge-2026-12-17.json");
});

it("inspects an imported file and defaults to Merge on a non-empty target", async () => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(nonEmptyInspection));
  await using screen = await mountProjectKnowledge("memory");

  await openImportFromFile(screen);

  await expect.element(page.getByText(/Repository: github\.com\/example\/web-app/)).toBeVisible();
  expect(state.inspectProjectSnapshot).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId, snapshot: knowledgeSnapshot },
  });
  await expect
    .element(page.getByRole("radio", { name: /Merge/ }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("radio", { name: /Replace/ }))
    .toHaveAttribute("aria-checked", "false");
  await userEvent.click(page.getByText("Replace", { exact: true }));
  await expect
    .element(
      page.getByRole("checkbox", {
        name: "Download a backup of this project's current knowledge first",
      }),
    )
    .toBeChecked();
});

it("defaults to Replace on an empty target", async () => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(emptyInspection));
  await using screen = await mountProjectKnowledge("memory");

  await openImportFromFile(screen);

  await expect
    .element(page.getByRole("radio", { name: /Replace/ }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("radio", { name: /Merge/ }))
    .toHaveAttribute("aria-checked", "false");
  expect(
    page
      .getByRole("checkbox", {
        name: "Download a backup of this project's current knowledge first",
      })
      .query(),
  ).toBeNull();
});

it("exports a backup before replacing a non-empty project", async () => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(nonEmptyInspection));
  state.exportProjectSnapshot.mockResolvedValue(AsyncResult.success(knowledgeSnapshot));
  state.importProjectSnapshot.mockResolvedValue(
    AsyncResult.success({ mode: "replace", memories: 2, artifacts: 1, wikiPages: 3 }),
  );
  await using screen = await mountProjectKnowledge("memory");
  using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:snapshot");
  using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  await openImportFromFile(screen);
  await expect.element(page.getByText("Replace", { exact: true })).toBeVisible();
  await userEvent.click(page.getByText("Replace", { exact: true }));
  await expect
    .element(
      page.getByRole("checkbox", {
        name: "Download a backup of this project's current knowledge first",
      }),
    )
    .toBeChecked();
  (page.getByRole("button", { name: "Replace knowledge" }).element() as HTMLButtonElement).click();

  await vi.waitFor(() => expect(state.importProjectSnapshot).toHaveBeenCalledTimes(1));
  expect(state.exportProjectSnapshot).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId },
  });
  expect(state.importProjectSnapshot).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId, snapshot: knowledgeSnapshot, mode: "replace" },
  });
  expect(state.exportProjectSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
    state.importProjectSnapshot.mock.invocationCallOrder[0]!,
  );
});

it("does not import when the backup export fails", async () => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(nonEmptyInspection));
  state.exportProjectSnapshot.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Export failed"))),
  );
  await using screen = await mountProjectKnowledge("memory");

  await openImportFromFile(screen);
  await expect.element(page.getByText("Replace", { exact: true })).toBeVisible();
  await userEvent.click(page.getByText("Replace", { exact: true }));
  (page.getByRole("button", { name: "Replace knowledge" }).element() as HTMLButtonElement).click();

  await expect
    .element(page.getByText("The backup export failed, so the import did not run."))
    .toBeVisible();
  expect(state.importProjectSnapshot).not.toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: "Replace knowledge" })).toBeVisible();
});

it.each([
  ["digest-mismatch", "damaged or was edited"],
  ["malformed-snapshot", "not a valid project knowledge snapshot"],
  ["not-found", "no longer exists on its machine"],
] as const)("shows the inspection failure for %s", async (code, expected) => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new ProjectKnowledgeError({ message: "failed", code }))),
  );
  await using screen = await mountProjectKnowledge("memory");

  await openImportFromFile(screen);

  await vi.waitFor(() => expect(page.getByRole("alert").element().textContent).toContain(expected));
  await expect.element(page.getByRole("button", { name: "Choose JSON file" })).toBeVisible();
});

it.each([
  ["wiki-run-in-progress", "wiki run is in progress"],
  ["cap-exceeded", "200 memory entries or 100 Artifacts"],
  ["digest-mismatch", "damaged or was edited"],
  ["malformed-snapshot", "not a valid project knowledge snapshot"],
] as const)("shows the import failure for %s", async (code, expected) => {
  resetProjectKnowledge();
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(emptyInspection));
  state.importProjectSnapshot.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new ProjectKnowledgeError({ message: "failed", code }))),
  );
  await using screen = await mountProjectKnowledge("memory");

  await openImportFromFile(screen);
  await expect.element(page.getByRole("button", { name: "Replace knowledge" })).toBeVisible();
  (page.getByRole("button", { name: "Replace knowledge" }).element() as HTMLButtonElement).click();

  await vi.waitFor(() => expect(page.getByRole("alert").element().textContent).toContain(expected));
  await expect.element(page.getByRole("button", { name: "Replace knowledge" })).toBeVisible();
});

it("hides the import action without the operate permission", async () => {
  resetProjectKnowledge();
  state.canImport = false;
  await using screen = await mountProjectKnowledge("memory");

  await userEvent.click(screen.getByRole("button", { name: "Project knowledge actions" }));

  await expect.element(page.getByRole("menuitem", { name: "Export snapshot" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: /Import snapshot/ }).query()).toBeNull();
});

it("rereads the memory panel after a successful import", async () => {
  resetProjectKnowledge();
  let entries = [
    {
      key: "workspace",
      text: "Old memory",
      kind: "fact" as const,
      updatedAt: "2026-02-01T00:00:00.000Z",
      updatedByThreadId: null,
      origin: "owner" as const,
      versions: 0,
    },
  ];
  state.listProjectMemories.mockImplementation(async () =>
    AsyncResult.success({ entries, total: entries.length, hasMore: false }),
  );
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(emptyInspection));
  state.importProjectSnapshot.mockImplementation(async () => {
    entries = [
      {
        key: "imported",
        text: "Imported memory",
        kind: "fact" as const,
        updatedAt: "2026-02-02T00:00:00.000Z",
        updatedByThreadId: null,
        origin: "owner" as const,
        versions: 0,
      },
    ];
    state.projectSummary = { ...state.projectSummary, memoryCount: 1, revision: 2 };
    appAtomRegistry.set(state.projectSummaryAtom, state.projectSummary);
    return AsyncResult.success({ mode: "replace", memories: 1, artifacts: 0, wikiPages: 0 });
  });
  await using screen = await mountProjectKnowledge("memory");
  await expect.element(screen.getByText("Old memory")).toBeVisible();

  await openImportFromFile(screen);
  await expect.element(page.getByRole("button", { name: "Replace knowledge" })).toBeVisible();
  (page.getByRole("button", { name: "Replace knowledge" }).element() as HTMLButtonElement).click();

  await expect.element(screen.getByText("Imported memory")).toBeVisible();
  expect(state.listProjectMemories.mock.calls.length).toBeGreaterThanOrEqual(2);
});

const pickerServerConfig = {
  scratchWorkspaceRoot: null,
  settings: { projectKnowledge: { enabled: true } },
  environment: { platform: {} },
};

it("lists projects across connected machines and navigates when one is chosen", async () => {
  resetProjectKnowledge();
  const secondEnvironmentId = EnvironmentId.make("environment-api");
  const secondProjectId = ProjectId.make("project-api");
  state.environments = [
    {
      environmentId,
      label: "Laptop",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
    {
      environmentId: secondEnvironmentId,
      label: "Server",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
  ];
  state.projects = [
    knowledgeProject,
    {
      ...knowledgeProject,
      id: secondProjectId,
      environmentId: secondEnvironmentId,
      title: "API",
      workspaceRoot: "/work/api",
    },
  ];
  state.serverConfigs = new Map([
    [environmentId, pickerServerConfig],
    [secondEnvironmentId, pickerServerConfig],
  ]);
  await using screen = await mountProjectKnowledge("memory");
  const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

  await userEvent.click(screen.getByRole("button", { name: "Choose a project and machine" }));
  await expect.element(page.getByText("Laptop")).toBeVisible();
  await expect.element(page.getByText("Server")).toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Web App" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.click(page.getByRole("menuitemradio", { name: "API" }));

  expect(navigate).toHaveBeenCalledWith({
    to: "/projects/$environmentId/$projectId/knowledge/memory",
    params: { environmentId: secondEnvironmentId, projectId: secondProjectId },
    search: {},
  });
});

it("lists a linked machine with a Connect row", async () => {
  resetProjectKnowledge();
  const linkedId = EnvironmentId.make("environment-workstation");
  state.environments = [
    {
      environmentId,
      label: "Laptop",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
  ];
  state.projects = [knowledgeProject];
  state.serverConfigs = new Map([[environmentId, pickerServerConfig]]);
  state.linkedEnvironmentsByHost = new Map([[environmentId, new Map([[linkedId, "Workstation"]])]]);
  await using screen = await mountProjectKnowledge("memory");

  await userEvent.click(screen.getByRole("button", { name: "Choose a project and machine" }));
  await expect
    .element(page.getByRole("menuitem", { name: "Connect to Workstation" }))
    .toBeVisible();
});

it("offers to connect when the project is on a linked machine", async () => {
  resetProjectKnowledge();
  const linkedId = EnvironmentId.make("environment-workstation");
  const linkedProjectId = ProjectId.make("project-remote");
  state.project = null;
  state.readyEnvironmentIds = [linkedId];
  state.environments = [
    {
      environmentId,
      label: "Laptop",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
  ];
  state.linkedEnvironmentsByHost = new Map([[environmentId, new Map([[linkedId, "Workstation"]])]]);
  await using screen = await mountProjectKnowledge("memory", null, {
    environmentId: linkedId,
    projectId: linkedProjectId,
  });

  await expect
    .element(
      screen.getByText(/This project is on Workstation\. Connect to it to manage its knowledge\./),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
  expect(screen.getByText("This project does not exist.").query()).toBeNull();
});

it("imports a snapshot from another connected project without downloading", async () => {
  resetProjectKnowledge();
  const sourceEnvironmentId = EnvironmentId.make("environment-source");
  const sourceProjectId = ProjectId.make("project-source");
  state.environments = [
    {
      environmentId,
      label: "Laptop",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
    {
      environmentId: sourceEnvironmentId,
      label: "Server",
      connection: { phase: "connected" },
      serverConfig: pickerServerConfig,
    },
  ];
  state.projects = [
    knowledgeProject,
    {
      ...knowledgeProject,
      id: sourceProjectId,
      environmentId: sourceEnvironmentId,
      title: "Source App",
      workspaceRoot: "/work/source",
    },
  ];
  state.serverConfigs = new Map([
    [environmentId, pickerServerConfig],
    [sourceEnvironmentId, pickerServerConfig],
  ]);
  state.exportProjectSnapshot.mockResolvedValue(AsyncResult.success(knowledgeSnapshot));
  state.inspectProjectSnapshot.mockResolvedValue(AsyncResult.success(emptyInspection));
  await using screen = await mountProjectKnowledge("memory");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

  await userEvent.click(screen.getByRole("button", { name: "Project knowledge actions" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Import snapshot…" }));
  (
    page.getByRole("button", { name: "From another project" }).element() as HTMLButtonElement
  ).click();
  const sourceSelect = page.getByRole("combobox", { name: "Source project" });
  await expect.element(sourceSelect).toBeVisible();
  (sourceSelect.element() as HTMLElement).click();
  const option = page.getByRole("option", { name: "Source App" });
  await expect.element(option).toBeVisible();
  (option.element() as HTMLElement).click();

  await vi.waitFor(() =>
    expect(state.exportProjectSnapshot).toHaveBeenCalledWith({
      environmentId: sourceEnvironmentId,
      input: { projectId: sourceProjectId },
    }),
  );
  expect(state.inspectProjectSnapshot).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: knowledgeProjectId, snapshot: knowledgeSnapshot },
  });
  await expect.element(page.getByText(/Repository: github\.com\/example\/web-app/)).toBeVisible();
  expect(click).not.toHaveBeenCalled();
});
