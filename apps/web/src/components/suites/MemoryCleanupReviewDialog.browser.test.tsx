import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  SuiteId,
  ThreadId,
  type MemoryConsolidationRunDetail,
  type MemoryConsolidationState,
  type MemoryProposal,
  type SuiteNeedsYouItem,
} from "@kcode/contracts";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");

const state = vi.hoisted(() => ({
  dismissSuiteNeedsYou: vi.fn(),
  getMemoryConsolidationRun: vi.fn(),
  listMemoryConsolidationProposals: vi.fn(),
  applyMemoryConsolidationLosslessSet: vi.fn(),
  approveMemoryConsolidationProposal: vi.fn(),
  dismissMemoryConsolidationProposal: vi.fn(),
  approveAllMemoryConsolidationProposals: vi.fn(),
  undoMemoryConsolidationRun: vi.fn(),
  run: null as MemoryConsolidationRunDetail | null,
  proposals: [] as ReadonlyArray<MemoryProposal>,
}));

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const command = () => ({ permissionAtom: () => allowed });
  return {
    suiteCommands: {
      dismissSuiteNeedsYou: command(),
      listMemoryConsolidationRuns: command(),
      getMemoryConsolidationRun: command(),
      listMemoryConsolidationProposals: command(),
      applyMemoryConsolidationLosslessSet: command(),
      approveMemoryConsolidationProposal: command(),
      dismissMemoryConsolidationProposal: command(),
      approveAllMemoryConsolidationProposals: command(),
      undoMemoryConsolidationRun: command(),
      listMemoryConsolidationJournal: command(),
      eraseMemoryConsolidationJournalEntry: command(),
      runMemoryConsolidationNow: command(),
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../state/suites");
  const byCommand = new Map<unknown, unknown>([
    [suiteCommands.dismissSuiteNeedsYou, state.dismissSuiteNeedsYou],
    [suiteCommands.getMemoryConsolidationRun, state.getMemoryConsolidationRun],
    [suiteCommands.listMemoryConsolidationProposals, state.listMemoryConsolidationProposals],
    [suiteCommands.applyMemoryConsolidationLosslessSet, state.applyMemoryConsolidationLosslessSet],
    [suiteCommands.approveMemoryConsolidationProposal, state.approveMemoryConsolidationProposal],
    [suiteCommands.dismissMemoryConsolidationProposal, state.dismissMemoryConsolidationProposal],
    [
      suiteCommands.approveAllMemoryConsolidationProposals,
      state.approveAllMemoryConsolidationProposals,
    ],
    [suiteCommands.undoMemoryConsolidationRun, state.undoMemoryConsolidationRun],
  ]);
  return { useAtomCommand: ((command: unknown) => byCommand.get(command)) as never };
});

import { MemoryCleanupReviewDialog } from "./MemoryCleanupReviewDialog";
import { SuiteNeedsYouPanel } from "./SuiteNeedsYouPanel";

function makeRun(runState: MemoryConsolidationState): MemoryConsolidationRunDetail {
  return {
    runId: "run-1",
    scopeId: "suite:suite-beta",
    suiteId,
    localDate: "2026-12-09",
    mode: "shadow",
    state: runState,
    createdAt: "2026-12-09T04:00:00.000Z",
    appliedAt: runState === "applied" ? "2026-12-09T05:00:00.000Z" : null,
    undoneAt: null,
    appliedCount: 0,
    proposalCount: 1,
    droppedCount: 0,
    charsBefore: 100,
    charsAfter: 100,
    reason: null,
    applied: [],
    dropped: [],
    planNotes: [],
    lossless: [
      {
        op: { op: "archive", key: "old-note", reason: "No longer needed." },
        sources: [
          {
            key: "old-note",
            text: "Old note text.",
            kind: "fact",
            origin: "coordinator",
            updatedAt: "2026-02-01T00:00:00.000Z",
          },
        ],
      },
    ],
  };
}

const PROPOSAL: MemoryProposal = {
  proposalId: "proposal-1",
  runId: "run-1",
  op: { op: "rewrite", key: "deploy-rule", text: "New rule text.", reason: "Tighten it." },
  sources: [
    {
      key: "deploy-rule",
      text: "Old rule text.",
      kind: "preference",
      origin: "owner",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
  ],
  state: "pending",
  createdAt: "2026-12-09T04:00:00.000Z",
  resolvedAt: null,
};

function needsYouItem(id: string, proposalRunId?: string): SuiteNeedsYouItem {
  return {
    id,
    kind: "needs_user",
    title: `${id} needs you`,
    detail: null,
    threadEnvironmentId: null,
    threadId: null,
    commitmentId: null,
    activityId: null,
    ...(proposalRunId === undefined ? {} : { proposalRunId }),
    since: "2026-02-01T00:00:00.000Z",
    notifiedAt: null,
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
    coordinatorThreadId: ThreadId.make("suite-coordinator"),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 0,
    memoryStamp: "0",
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

function reset(runState: MemoryConsolidationState, proposals: ReadonlyArray<MemoryProposal>) {
  vi.clearAllMocks();
  state.run = makeRun(runState);
  state.proposals = proposals;
  state.dismissSuiteNeedsYou.mockResolvedValue(AsyncResult.success({ dismissed: true }));
  state.getMemoryConsolidationRun.mockImplementation(async () =>
    AsyncResult.success({ run: state.run }),
  );
  state.listMemoryConsolidationProposals.mockImplementation(async () =>
    AsyncResult.success({ proposals: state.proposals }),
  );
  state.applyMemoryConsolidationLosslessSet.mockResolvedValue(
    AsyncResult.success({ applied: ["old-note"], skipped: [] }),
  );
  state.approveMemoryConsolidationProposal.mockImplementation(async ({ input }) =>
    AsyncResult.success({
      proposal: {
        ...PROPOSAL,
        proposalId: input.proposalId,
        state: "approved" as const,
      },
    }),
  );
  state.dismissMemoryConsolidationProposal.mockResolvedValue(
    AsyncResult.success({ proposal: { ...PROPOSAL, state: "dismissed" as const } }),
  );
  state.approveAllMemoryConsolidationProposals.mockResolvedValue(
    AsyncResult.success({ approved: ["proposal-1"], stale: [] }),
  );
  state.undoMemoryConsolidationRun.mockResolvedValue(
    AsyncResult.success({ restored: ["old-note"], skipped: [] }),
  );
}

async function mount(ui: ReactNode) {
  return render(<RegistryContext.Provider value={appAtomRegistry}>{ui}</RegistryContext.Provider>);
}

it("shows Review only on a Needs you item with a proposal run", async () => {
  reset("planned", [PROPOSAL]);
  const suite = makeSuite({
    needsYou: [needsYouItem("with-run", "run-1"), needsYouItem("without-run")],
  });
  await using screen = await mount(
    <SuiteNeedsYouPanel environmentId={environmentId} suite={suite} />,
  );

  await expect.element(screen.getByText("with-run needs you")).toBeVisible();
  const buttons = Array.from(screen.container.querySelectorAll("button")).map(
    (button) => button.textContent?.trim() ?? "",
  );
  expect(buttons.filter((label) => label === "Review")).toHaveLength(1);
  expect(buttons.filter((label) => label === "Dismiss")).toHaveLength(2);
});

it("lists proposals in the dialog and Approve calls the command", async () => {
  reset("planned", [PROPOSAL]);
  const suite = makeSuite({ needsYou: [needsYouItem("with-run", "run-1")] });
  await using _screen = await mount(
    <SuiteNeedsYouPanel environmentId={environmentId} suite={suite} />,
  );

  await userEvent.click(page.getByRole("button", { name: "Review", exact: true }));

  await expect.element(page.getByText("Old rule text.")).toBeVisible();
  await expect.element(page.getByText("New rule text.")).toBeVisible();
  await expect.element(page.getByText("Old note text.")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Approve", exact: true }));

  await vi.waitFor(() =>
    expect(state.approveMemoryConsolidationProposal).toHaveBeenCalledWith({
      environmentId,
      input: { proposalId: "proposal-1" },
    }),
  );
});

it("shows Undo only for an applied run", async () => {
  reset("planned", []);
  {
    await using _planned = await mount(
      <MemoryCleanupReviewDialog environmentId={environmentId} runId="run-1" onClose={() => {}} />,
    );
    await expect.element(page.getByText("Safe cleanups")).toBeVisible();
    expect(document.body.textContent).not.toContain("Undo this run");
    await expect.element(page.getByRole("button", { name: "Apply safe cleanups" })).toBeVisible();
  }

  reset("applied", []);
  await using _applied = await mount(
    <MemoryCleanupReviewDialog environmentId={environmentId} runId="run-1" onClose={() => {}} />,
  );
  await expect
    .element(page.getByRole("button", { name: "Undo this run", exact: true }))
    .toBeVisible();
  expect(document.body.textContent).not.toContain("Apply safe cleanups");

  await userEvent.click(page.getByRole("button", { name: "Undo this run", exact: true }));
  await vi.waitFor(() =>
    expect(state.undoMemoryConsolidationRun).toHaveBeenCalledWith({
      environmentId,
      input: { runId: "run-1" },
    }),
  );
});

it("hides actions for undone and failed runs", async () => {
  for (const runState of ["undone", "failed"] as const) {
    reset(runState, [PROPOSAL]);
    await using _screen = await mount(
      <MemoryCleanupReviewDialog environmentId={environmentId} runId="run-1" onClose={() => {}} />,
    );
    await expect.element(page.getByText("Old rule text.")).toBeVisible();
    const buttons = Array.from(document.body.querySelectorAll("button")).map(
      (button) => button.textContent?.trim() ?? "",
    );
    expect(buttons).not.toContain("Approve");
    expect(buttons).not.toContain("Dismiss");
    expect(buttons).not.toContain("Approve all");
    expect(buttons).not.toContain("Apply safe cleanups");
  }
});
