import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  SuiteId,
  ThreadId,
  type SuiteCommitment,
  type SuiteCommitmentState,
  type SuiteMemoryEntry,
} from "@kcode/contracts";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { ReactNode } from "react";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");
const COORDINATOR_THREAD_ID = "suite-coordinator";

const state = vi.hoisted(() => ({
  listSuiteMemories: vi.fn(),
  forgetSuiteMemory: vi.fn(),
  writeSuiteMemory: vi.fn(),
  undoSuiteMemory: vi.fn(),
  updateSuiteCommitment: vi.fn(),
  removeSuiteThread: vi.fn(),
  listMemoryConsolidationRuns: vi.fn(),
}));

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const command = () => ({ permissionAtom: () => allowed });
  return {
    suiteCommands: {
      listSuiteMemories: command(),
      forgetSuiteMemory: command(),
      writeSuiteMemory: command(),
      undoSuiteMemory: command(),
      updateSuiteCommitment: command(),
      removeSuiteThread: command(),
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
    [suiteCommands.listSuiteMemories, state.listSuiteMemories],
    [suiteCommands.forgetSuiteMemory, state.forgetSuiteMemory],
    [suiteCommands.writeSuiteMemory, state.writeSuiteMemory],
    [suiteCommands.undoSuiteMemory, state.undoSuiteMemory],
    [suiteCommands.updateSuiteCommitment, state.updateSuiteCommitment],
    [suiteCommands.removeSuiteThread, state.removeSuiteThread],
    [suiteCommands.listMemoryConsolidationRuns, state.listMemoryConsolidationRuns],
    [suiteCommands.getMemoryConsolidationRun, vi.fn()],
    [suiteCommands.listMemoryConsolidationProposals, vi.fn()],
    [suiteCommands.applyMemoryConsolidationLosslessSet, vi.fn()],
    [suiteCommands.approveMemoryConsolidationProposal, vi.fn()],
    [suiteCommands.dismissMemoryConsolidationProposal, vi.fn()],
    [suiteCommands.approveAllMemoryConsolidationProposals, vi.fn()],
    [suiteCommands.undoMemoryConsolidationRun, vi.fn()],
  ]);
  return { useAtomCommand: ((command: unknown) => byCommand.get(command)) as never };
});

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShells: (() => []) as never,
  useQuietThreadShell: (() => null) as never,
}));

import { SuiteCommitmentsPanel } from "./SuiteCommitmentsPanel";
import { SuiteMemoriesPanel } from "./SuiteMemoriesPanel";
import { SuiteThreadsPanel } from "./SuiteThreadsPanel";

// The sentinel in a paged list would load the next page on mount in this tall test viewport,
// so these tests drive paging through the visible button and leave scrolling to the app.
class SilentIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): Array<IntersectionObserverEntry> {
    return [];
  }
}

const MEMORIES: ReadonlyArray<SuiteMemoryEntry> = Array.from({ length: 25 }, (_, index) => ({
  key: `memory-${index}`,
  text: index === 24 ? "The hidden needle." : `Memory ${index} text.`,
  kind: "fact" as const,
  updatedAt: "2026-02-01T00:00:00.000Z",
  updatedByThreadId: null,
  origin: "coordinator" as const,
  versions: 0,
}));

function commitment(
  index: number,
  commitmentState: SuiteCommitmentState = "open",
): SuiteCommitment {
  const closed = commitmentState === "done" || commitmentState === "dropped";
  return {
    id: `commitment-${index}`,
    outcome: `Task ${index} is promised`,
    doneWhen: `Task ${index} is done.`,
    owner: index % 2 === 0 ? "coordinator" : "user",
    threadEnvironmentId: null,
    threadId: null,
    runId: null,
    state: commitmentState,
    dueAt: null,
    retryAt: null,
    resolution: null,
    evidence: null,
    reliesOn: [],
    flag: null,
    source: "agent",
    createdAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-02T00:00:00.000Z",
    closedAt: closed ? "2026-02-03T00:00:00.000Z" : null,
  };
}

function makeSuite(overrides: Partial<ScopedSuite> = {}): ScopedSuite {
  return {
    id: suiteId,
    title: "Ship the beta",
    slug: "ship-the-beta",
    goal: "Ship the Suites beta",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make(COORDINATOR_THREAD_ID),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: MEMORIES.length,
    memoryStamp: "25:2026-02-01T00:00:00.000Z:0",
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

function memoryPage(input: {
  readonly limit?: number;
  readonly offset?: number;
  readonly query?: string;
}) {
  const query = input.query?.trim().toLowerCase() ?? "";
  const matching = MEMORIES.filter(
    (entry) =>
      query.length === 0 ||
      entry.key.toLowerCase().includes(query) ||
      entry.text.toLowerCase().includes(query),
  );
  const offset = input.offset ?? 0;
  const limit = input.limit ?? matching.length;
  return {
    entries: matching.slice(offset, offset + limit),
    total: matching.length,
    hasMore: offset + limit < matching.length,
  };
}

function reset() {
  vi.clearAllMocks();
  state.listSuiteMemories.mockImplementation(async ({ input }) =>
    AsyncResult.success(memoryPage(input)),
  );
  state.forgetSuiteMemory.mockResolvedValue(AsyncResult.success({ removed: true, total: 0 }));
  state.writeSuiteMemory.mockResolvedValue(AsyncResult.success({ entry: MEMORIES[0], total: 1 }));
  state.undoSuiteMemory.mockResolvedValue(AsyncResult.success({ entry: MEMORIES[0] }));
  state.updateSuiteCommitment.mockResolvedValue(AsyncResult.success(commitment(0)));
  state.removeSuiteThread.mockResolvedValue(AsyncResult.success(makeSuite()));
  state.listMemoryConsolidationRuns.mockResolvedValue(AsyncResult.success({ runs: [] }));
}

async function mount(ui: ReactNode) {
  reset();
  const container = document.createElement("div");
  container.style.width = "560px";
  container.style.height = "900px";
  return render(<RegistryContext.Provider value={appAtomRegistry}>{ui}</RegistryContext.Provider>, {
    container,
  });
}

function rowCount(container: HTMLElement): number {
  return container.querySelectorAll("li").length;
}

it("shows ten memories and loads the next page from the button", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  await using screen = await mount(
    <SuiteMemoriesPanel environmentId={environmentId} suite={makeSuite()} />,
  );

  await expect.element(screen.getByText("Memory 0 text.")).toBeVisible();
  expect(state.listSuiteMemories).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, limit: 10 },
  });
  expect(rowCount(screen.container)).toBe(10);

  await userEvent.click(screen.getByRole("button", { name: "Load more" }));

  await vi.waitFor(() => expect(rowCount(screen.container)).toBe(25));
  expect(state.listSuiteMemories).toHaveBeenLastCalledWith({
    environmentId,
    input: { suiteId, limit: 20, offset: 10 },
  });
  expect(screen.container.textContent).not.toContain("Load more");
});

it("sends the memory filter to the server and shows a row beyond the first page", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  await using screen = await mount(
    <SuiteMemoriesPanel environmentId={environmentId} suite={makeSuite()} />,
  );

  await userEvent.type(screen.getByRole("textbox", { name: "Filter memories" }), "needle");

  await vi.waitFor(() =>
    expect(state.listSuiteMemories).toHaveBeenLastCalledWith({
      environmentId,
      input: { suiteId, limit: 10, query: "needle" },
    }),
  );
  await expect.element(screen.getByText("The hidden needle.")).toBeVisible();
  expect(rowCount(screen.container)).toBe(1);

  await userEvent.clear(screen.getByRole("textbox", { name: "Filter memories" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Filter memories" }), "no such entry");
  await expect.element(screen.getByText("No matches")).toBeVisible();
});

it("shows ten of twenty-five open commitments and more from the button", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  const commitments = Array.from({ length: 25 }, (_, index) => commitment(index));
  await using screen = await mount(
    <SuiteCommitmentsPanel environmentId={environmentId} suite={makeSuite({ commitments })} />,
  );

  await expect.element(screen.getByText("Task 0 is promised")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-suite-commitment]").length).toBe(10);
  await userEvent.click(screen.getByRole("button", { name: "Load more" }));

  await expect.element(screen.getByText("Task 24 is promised")).toBeVisible();
  expect(screen.container.querySelectorAll("[data-suite-commitment]").length).toBe(25);
});

it("windows twenty-five threads and filters them by title", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  const members = Array.from({ length: 25 }, (_, index) => ({
    environmentId,
    threadId: ThreadId.make(`thread-${index}`),
    title: `Thread ${index}`,
    source: "launched" as const,
    addedAt: "2026-01-02T00:00:00.000Z",
  }));
  await using screen = await mount(
    <SuiteThreadsPanel environmentId={environmentId} suite={makeSuite({ members })} />,
  );

  await expect.element(screen.getByText("Thread 0")).toBeVisible();
  expect(rowCount(screen.container)).toBe(10);

  await userEvent.click(screen.getByRole("button", { name: "Load more" }));
  await expect.element(screen.getByText("Thread 24")).toBeVisible();
  expect(rowCount(screen.container)).toBe(25);

  await userEvent.type(screen.getByRole("textbox", { name: "Filter threads" }), "Thread 7");
  await expect.element(screen.getByText("Thread 7")).toBeVisible();
  expect(rowCount(screen.container)).toBe(1);
});

it("clamps long memory text and reveals it with Show more", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  reset();
  const longText = `${"Memory detail ".repeat(19)}**bold text that continues past the limit** tail-marker`;
  state.listSuiteMemories.mockImplementation(async () =>
    AsyncResult.success({
      entries: [{ ...MEMORIES[0]!, key: "long-memory", text: longText }],
      total: 1,
      hasMore: false,
    }),
  );
  const container = document.createElement("div");
  container.style.width = "560px";
  container.style.height = "900px";
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteMemoriesPanel environmentId={environmentId} suite={makeSuite()} />
    </RegistryContext.Provider>,
    { container },
  );

  const showMore = screen.getByRole("button", { name: "Show more" });
  await expect.element(showMore).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("tail-marker");
  expect(screen.container.textContent).not.toContain("**");
  expect(screen.container.textContent).toContain("bold text…");

  await userEvent.click(showMore);
  await expect
    .element(screen.getByRole("button", { name: "Show less" }))
    .toHaveAttribute("aria-expanded", "true");
  expect(screen.container.textContent).toContain("tail-marker");
});

it("saves a memory correction with Ctrl+Enter", async () => {
  using _observer = stubGlobal("IntersectionObserver", SilentIntersectionObserver);
  await using screen = await mount(
    <SuiteMemoriesPanel environmentId={environmentId} suite={makeSuite()} />,
  );
  await expect.element(screen.getByText("Memory 0 text.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Correct memory-0" }));
  const correction = screen.getByRole("textbox", { name: "Correction for memory-0" });
  await userEvent.clear(correction);
  await userEvent.fill(correction, "Corrected through the shortcut.");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await vi.waitFor(() =>
    expect(state.writeSuiteMemory).toHaveBeenCalledWith({
      environmentId,
      input: {
        suiteId,
        key: "memory-0",
        text: "Corrected through the shortcut.",
        kind: "fact",
      },
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Correct memory-0" })).toHaveFocus();
});
