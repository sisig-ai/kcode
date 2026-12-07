import { presentThreadShell } from "@kcode/client-runtime/state/models";
import { suiteMemberThreadKeys, type ScopedSuite } from "@kcode/client-runtime/state/suites";
import { threadKey } from "@kcode/client-runtime/state/entities";
import { isThreadWorking as isSidebarThreadWorking } from "@kcode/client-runtime/state/thread-inbox";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { AsyncResult } from "effect/reactivity";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
  shouldRecedeThreadListRow,
} from "@kcode/client-runtime/state/thread-status";
import {
  shouldCreateNewThreadInCurrentProject,
  resolveScopedNewThreadProjectRef,
  deleteSelectedThreadEntries,
  getFallbackThreadIdAfterDelete,
  pinOrderKeyBetween,
  resolveSidebarSweepKeys,
  resolveThreadStatusPill,
  sortInboxThreadsByReturn,
  resolveSidebarDropTarget,
  planSidebarThreadDrop,
  resolveSidebarReorderableThreadKeys,
  sortPinnedThreadsForSidebar,
  shouldNavigateAfterThreadPark,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  resolveSidebarDropVerb,
  groupSidebarThreadsByProject,
  groupSidebarNestedThreads,
  excludeSuiteMemberNestedThreads,
  excludeSuiteMemberThreads,
  formatRunningDurationLabel,
  resolveAdjacentVisibleRow,
  searchableSuiteMemberThreads,
  sidebarSuiteKey,
  sidebarSuiteMemberKey,
  sidebarSuiteSections,
  withoutRemovedCheckout,
} from "./Sidebar.logic";
import { scopeThreadRef, scopedThreadKey } from "@kcode/client-runtime/environment";
import {
  activeThreadSortKey,
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
} from "@kcode/client-runtime/state/thread-sort";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";

import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "../types";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";
import { resolveSidebarRouteReveal } from "./sidebar/routeReveal";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("withoutRemovedCheckout", () => {
  const worktree = { branch: "kcode/task", worktreePath: "/worktrees/task" };
  const removed = { branch: null, worktreePath: null };

  it.each([
    { why: "a live checkout", thread: worktree, isRepo: true, project: null, to: worktree },
    { why: "a removed worktree", thread: worktree, isRepo: false, project: null, to: removed },
  ])("$why", ({ thread, isRepo, project, to }) => {
    expect(withoutRemovedCheckout(thread, { isRepo }, project)).toEqual(to);
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it.each([
    ["connecting", "connecting", "Connecting"],
    ["reconnecting", "reconnecting", "Reconnecting"],
    ["offline", "offline", "Offline"],
    ["connected", "working", "Working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, status, label) => {
      const thread = { ...baseThread, connectionPhase };
      expect(resolveThreadListStatus(thread)).toBe(status);
      expect(resolveThreadStatusPill({ thread })).toMatchObject({
        label,
        pulse: status === "working",
      });
      expect(thread.runtime.status).toBe("running");
    },
  );

  it("keeps cached requests and terminal outcomes when the connection is lost", () => {
    const thread = { ...baseThread, connectionPhase: "reconnecting" as const };
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingApprovals: true } })?.label,
    ).toBe("Pending Approval");
    expect(
      resolveThreadStatusPill({ thread: { ...thread, hasPendingUserInput: true } })?.label,
    ).toBe("Awaiting Input");
    for (const status of ["failed", "completed", "cancelled", "interrupted", "idle"] as const) {
      const online = {
        ...baseThread,
        runtime: { ...baseThread.runtime, status, activeRunId: null },
      };
      const disconnected = { ...online, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListStatus(disconnected)).toBe(resolveThreadListStatus(online));
      expect(resolveThreadStatusPill({ thread: disconnected })).toEqual(
        resolveThreadStatusPill({ thread: online }),
      );
    }
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows failed, not completed, when the unseen run failed", () => {
    const failed = {
      ...baseThread,
      interactionMode: "default" as const,
      latestRun: { ...makeLatestRun(), status: "failed" as const },
      lastVisitedAt: "2026-03-09T10:04:00.000Z",
      runtime: {
        ...baseThread.runtime,
        status: "failed" as const,
        activeRunId: null,
        lastError: "Provider turn failed.",
      },
    };
    expect(resolveThreadStatusPill({ thread: failed })).toMatchObject({
      label: "Failed",
      pulse: false,
    });
    // The failure sends the thread to the inbox, so its pill must not say it is still waiting.
    const watching = {
      ...failed,
      pendingBackgroundTasks: [
        {
          taskId: "pr-watch",
          description: "Watching pull request #7",
          kind: "monitor" as const,
          awaited: true as const,
        },
      ],
    };
    expect(isSidebarThreadWorking(watching)).toBe(false);
    expect(resolveThreadStatusPill({ thread: watching })).toMatchObject({ label: "Failed" });
    // A run blocked on another thread is still waiting, as its sidebar row says.
    const blocked = {
      ...watching,
      runtime: { ...failed.runtime, status: "running" as const },
      blockedOnThreadWait: true,
    };
    expect(resolveThreadListStatus(blocked)).toBe("waiting");
    expect(resolveThreadStatusPill({ thread: blocked })).toMatchObject({ label: "Waiting" });
  });
});

function makeThread(overrides: ThreadFixtureOverrides = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set(),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });

  it.each([
    ["settled", { settledOverride: "settled", settledAt: "2026-03-09T10:06:00.000Z" }],
    [
      "subagent",
      {
        lineage: {
          rootThreadId: ThreadId.make("thread-visible"),
          parentThreadId: ThreadId.make("thread-visible"),
          relationshipToParent: "subagent",
        },
      },
    ],
  ] as const)("skips a %s thread the sidebar does not list", (_state, parked) => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-visible"),
          createdAt: "2026-03-09T10:01:00.000Z",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-parked"),
          createdAt: "2026-03-09T10:02:00.000Z",
          updatedAt: "2026-03-09T10:06:00.000Z",
          ...parked,
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          createdAt: "2026-03-09T10:03:00.000Z",
          updatedAt: "2026-03-09T10:03:00.000Z",
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
      now: "2026-03-09T10:10:00.000Z",
      delegatedUnderParent: new Set([
        threadKey({
          environmentId: localEnvironmentId,
          threadId: ThreadId.make("thread-delegated"),
        }),
      ]),
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-visible"));
  });
});

describe("pinOrderKeyBetween", () => {
  it("stays strictly ordered under repeated top insertion", () => {
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });
});

describe("sortPinnedThreadsForSidebar", () => {
  const pinnable = (input: { id: string; createdAt: string; pinOrderKey?: string | null }) => ({
    id: input.id,
    createdAt: input.createdAt,
    pinOrderKey: input.pinOrderKey ?? null,
  });

  it("sorts keyed threads by key ahead of keyless threads in creation order", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "keyless-old", createdAt: "2026-03-09T08:00:00.000Z" }),
      pinnable({ id: "second", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" }),
      pinnable({ id: "keyless-new", createdAt: "2026-03-09T12:00:00.000Z" }),
      pinnable({ id: "first", createdAt: "2026-03-09T07:00:00.000Z", pinOrderKey: "g" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "first",
      "second",
      "keyless-new",
      "keyless-old",
    ]);
  });
});

describe("resolveSidebarSweepKeys", () => {
  const ordered = ["a", "b", "c", "d", "blocked"];
  const canSettle = (key: string) => key !== "blocked";

  it("leaves out rows that cannot settle and rows that left the list", () => {
    expect(resolveSidebarSweepKeys(ordered, "c", "blocked", canSettle)).toEqual(["c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "gone", "a", canSettle)).toEqual([]);
  });
});

describe("navigation after parking a thread", () => {
  it.each([
    ["settle", "settled", null, "thread", true],
    ["settle", "settled", null, "other-thread", false],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", true],
  ] as const)(
    "%s with state %s / %s on %s navigates: %s",
    (
      action,
      settledOverride,
      snoozedUntil,
      currentThreadKey,
      expected,
      hasPendingApprovals: boolean = false,
    ) => {
      expect(
        shouldNavigateAfterThreadPark({
          threadKey: "thread",
          currentThreadKey,
          action,
          now: "2026-09-12T10:00:00.000Z",
          thread: {
            settledOverride,
            snoozedUntil,
            snoozedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals,
            hasPendingUserInput: false,
          },
        }),
      ).toBe(expected);
    },
  );
});

describe("unseen completion with background work", () => {
  it.each([
    {
      roster: "dev server",
      task: { kind: "command" },
      status: "ready",
      receded: false,
      pill: "Completed",
    },
    {
      roster: "awaited command",
      task: { kind: "command", awaited: true },
      status: "waiting",
      receded: true,
      pill: "Waiting",
    },
  ] as const)("presents a completed thread with a $roster roster", (expected) => {
    const thread = presentThreadShell(localEnvironmentId, {
      ...makeThreadFixture().source,
      latestRunId: RunId.make("run-background-completion"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T00:59:00.000Z"),
      pendingBackgroundTasks: [{ taskId: "background-work", ...expected.task }],
    });
    const status = resolveThreadListStatus(thread);
    const isUnread = hasUnseenCompletion(thread);

    expect(isUnread).toBe(true);
    expect(status).toBe(expected.status);
    expect(
      shouldRecedeThreadListRow({
        status,
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(expected.receded);
    expect(isSidebarThreadWorking(thread)).toBe(expected.receded);
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: expected.pill });
  });
});

describe("Working shelf (beta)", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const backgroundTask = {
    taskId: "bg-1",
    description: "Watch build",
    kind: "monitor" as const,
    awaited: true as const,
  };
  const idle = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: makeLatestRun(),
    runtime: null,
  };
  const waiting = {
    ...idle,
    runtime: { ...runtime, status: "idle" as const },
    pendingBackgroundTasks: [backgroundTask],
  };

  it("folds away running threads and threads waiting on background work only", () => {
    expect(isSidebarThreadWorking({ ...idle, runtime })).toBe(true);
    expect(isSidebarThreadWorking(waiting)).toBe(true);
    expect(isSidebarThreadWorking(idle)).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingApprovals: true })).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingUserInput: true })).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...waiting,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe(false);
  });

  describe("sortInboxThreadsByReturn", () => {
    const thread = (
      id: string,
      input: { createdAt: string; completedAt?: string | null; unsettledAt?: string },
    ) => ({
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      createdAt: input.createdAt,
      unsettledAt: input.unsettledAt ?? null,
      latestRun:
        input.completedAt === undefined
          ? null
          : { ...makeLatestRun({ completedAt: input.completedAt }), requestedAt: input.createdAt },
    });

    it("puts the thread that finished last on top, whatever its age", () => {
      const sorted = sortInboxThreadsByReturn([
        thread("new", { createdAt: "2026-03-09T11:00:00.000Z" }),
        thread("old-finished-now", {
          createdAt: "2026-03-01T09:00:00.000Z",
          completedAt: "2026-03-09T12:00:00.000Z",
        }),
        thread("reopened", {
          createdAt: "2026-03-02T09:00:00.000Z",
          unsettledAt: "2026-03-09T11:30:00.000Z",
        }),
      ]);
      expect(sorted.map((entry) => entry.id)).toEqual(["old-finished-now", "reopened", "new"]);
    });
  });

  describe("dragging", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      row("a2", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
      expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
      expect(resolveSidebarDropTarget(items, "p1", "a2")).toEqual({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropVerb("active", "working")).toBeNull();
    });

    describe("reordering with cached offline configuration", () => {
      const onlineEnvironmentId = EnvironmentId.make("online");
      const offlineEnvironmentId = EnvironmentId.make("offline");
      const capabilities = {
        repositoryIdentity: true,
        threadPinning: true,
        threadPinReorder: true,
        threadActiveReorder: true,
      };
      const config = (environmentId: EnvironmentId) => ({
        environment: {
          environmentId,
          label: environmentId,
          platform: { os: "linux" as const, arch: "x64" as const },
          serverVersion: "0.1.1",
          capabilities,
        },
      });
      const serverConfigs = new Map([
        [onlineEnvironmentId, config(onlineEnvironmentId)],
        [offlineEnvironmentId, config(offlineEnvironmentId)],
      ]);
      const thread = (
        id: string,
        environmentId = onlineEnvironmentId,
        key: string | null = null,
      ) => ({
        id: ThreadId.make(id),
        environmentId,
        createdAt: `2026-03-09T${id === "offline" ? "12" : id === "online" ? "11" : "10"}:00:00.000Z`,
        activeOrderKey: key,
        pinOrderKey: key,
      });
      const keyOf = (entry: ReturnType<typeof thread>) =>
        scopedThreadKey(scopeThreadRef(entry.environmentId, entry.id));
      const planDrop = (input: {
        section: "active" | "pinned";
        rows: ReturnType<typeof thread>[];
        moved: ReturnType<typeof thread>;
        order: ReturnType<typeof thread>[];
        from?: "active" | "pinned";
        connectedEnvironmentIds?: EnvironmentId[];
      }) => {
        const writable = resolveSidebarReorderableThreadKeys({
          threads: input.rows,
          serverConfigs,
          connectedEnvironmentIds: input.connectedEnvironmentIds ?? [onlineEnvironmentId],
        });
        const sort = (rows: typeof input.rows) =>
          input.section === "active"
            ? sortActiveThreadsByOrderKey(rows)
            : sortPinnedThreadsByOrderKey(rows);
        const originalOrder = sort(input.rows).map(keyOf);
        const targetOrder = input.order.map(keyOf);
        const keysById = new Map(
          input.rows.map((entry) => [
            keyOf(entry),
            input.section === "active" ? activeThreadSortKey(entry) : entry.pinOrderKey,
          ]),
        );
        const plan = planSidebarThreadDrop({
          activeKey: keyOf(input.moved),
          activeSection: input.from ?? input.section,
          target: { section: input.section, pinnedOrder: targetOrder, activeOrder: targetOrder },
          pinnedOrder: originalOrder,
          activeOrder: originalOrder,
          pinnedKeysById: keysById,
          activeKeysById: keysById,
          reorderableKeys: writable.draggableThreadKeys,
          activeReorderableKeys: writable.activeReorderableThreadKeys,
        });
        const assignments =
          plan.kind === "move-active" || plan.kind === "reorder-pinned"
            ? plan.assignments
            : plan.kind === "pin"
              ? [
                  ...plan.extraAssignments,
                  ...(plan.orderKey === undefined
                    ? []
                    : [{ id: keyOf(input.moved), orderKey: plan.orderKey }]),
                ]
              : [];
        const assignedKeys = new Map(assignments.map(({ id, orderKey }) => [id, orderKey]));
        const actualOrder = sort(
          input.rows.map((entry) => ({
            ...entry,
            activeOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.activeOrderKey,
            pinOrderKey: assignedKeys.get(keyOf(entry)) ?? entry.pinOrderKey,
          })),
        ).map(keyOf);

        return { plan, assignments, actualOrder, targetOrder };
      };

      it.each(["active", "pinned"] as const)("preserves a keyed offline bound in %s", (section) => {
        const bound = thread("offline", offlineEnvironmentId, "m");
        const moved = thread("online", onlineEnvironmentId, "t");
        const result = planDrop({ section, rows: [bound, moved], moved, order: [moved, bound] });

        expect(result.plan.kind).toBe(section === "active" ? "move-active" : "reorder-pinned");
        expect(result.assignments.map(({ id }) => id)).toEqual([keyOf(moved)]);
        expect(result.actualOrder).toEqual(result.targetOrder);
      });
    });

    it("only changes lifecycle when the inbox is time-ordered", () => {
      const base = {
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1", "a2"],
        activeKeysById: new Map([
          ["a1", "f"],
          ["a2", "t"],
        ]),
        activeTimeOrdered: true,
      };
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "a1",
          activeSection: "active",
          target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
        }),
      ).toEqual({ kind: "none" });
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "p1",
          activeSection: "pinned",
          target: { section: "active", pinnedOrder: [], activeOrder: ["a1", "p1", "a2"] },
        }),
      ).toEqual({
        kind: "move-active",
        order: null,
        assignments: [],
        unpin: true,
        unsettle: false,
        unsnooze: false,
      });
    });
  });
});

describe("resolveSidebarRouteReveal", () => {
  const scopedProjectKeys = new Set(["environment-test:project-scoped"]);
  const hidden = makeThreadFixture({ projectId: ProjectId.make("project-other") });
  const hiddenKey = "environment-test:thread-test";
  const findThread = (key: string) => (key === hiddenKey ? hidden : undefined);

  it("widens the scope for a newly opened thread the scope hides", () => {
    expect(
      resolveSidebarRouteReveal({
        reveal: { observedKey: "environment-test:other", pendingKey: null },
        routeKey: hiddenKey,
        routeKeyInPlace: false,
        isSearching: false,
        scopedProjectKeys,
        delegatedUnderParent: new Set(),
        findThread,
      }),
    ).toEqual({ pendingKey: hiddenKey, widensScope: true });
  });
});

describe("groupSidebarThreadsByProject", () => {
  it("puts each thread in its project's folder and drops empty projects unless kept", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const kcode = ProjectId.make("kcode");
    const kcodeRemote = ProjectId.make("kcode-remote");
    const fleet = ProjectId.make("fleet");
    const thread = (id: string, environmentId: EnvironmentId, projectId: ProjectId) => ({
      id,
      environmentId,
      projectId,
    });
    const groups = [
      {
        projectKey: "kcode",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: kcode },
          { environmentId: remoteEnvironmentId, projectId: kcodeRemote },
        ],
      },
      {
        projectKey: "fleet",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: fleet }],
      },
      {
        projectKey: "notes",
        memberProjectRefs: [
          { environmentId: localEnvironmentId, projectId: ProjectId.make("notes") },
        ],
      },
    ];

    const threads = [
      thread("a", localEnvironmentId, kcode),
      thread("orphan", localEnvironmentId, ProjectId.make("deleted")),
      thread("b", remoteEnvironmentId, kcodeRemote),
    ];
    const summarize = (keepEmpty: (group: (typeof groups)[number]) => boolean) =>
      groupSidebarThreadsByProject(groups, threads, keepEmpty).map((folder) => ({
        projectKey: folder.group.projectKey,
        threads: folder.threads.map((entry) => entry.id),
      }));

    expect(summarize(() => true)).toEqual([
      { projectKey: "kcode", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
      { projectKey: "notes", threads: [] },
    ]);
    expect(summarize(() => false)).toEqual([{ projectKey: "kcode", threads: ["a", "b"] }]);
    // A pinned project keeps its empty folder while other empty projects drop out.
    expect(summarize((group) => group.projectKey === "fleet")).toEqual([
      { projectKey: "kcode", threads: ["a", "b"] },
      { projectKey: "fleet", threads: [] },
    ]);
  });
});

describe("shouldCreateNewThreadInCurrentProject", () => {
  it("opens the picker when several projects are open, or only archived ones exist", () => {
    expect(shouldCreateNewThreadInCurrentProject(false, 2, 3)).toBe(false);
    expect(shouldCreateNewThreadInCurrentProject(false, 0, 2)).toBe(false);
    expect(shouldCreateNewThreadInCurrentProject(false, 1, 3)).toBe(true);
    expect(shouldCreateNewThreadInCurrentProject(false, 0, 0)).toBe(true);
    expect(shouldCreateNewThreadInCurrentProject(true, 2, 2)).toBe(true);
  });
});

describe("resolveScopedNewThreadProjectRef", () => {
  const local = { environmentId: "env-local", projectId: "api" };
  const remote = { environmentId: "env-remote", projectId: "api-remote" };
  const api = { environmentId: "env-local", id: "api", memberProjectRefs: [local, remote] };
  const viewedWeb = { environmentId: "env-local", projectId: "web" };

  it("starts in the one scoped project even while another project's thread is open", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: viewedWeb,
      }),
    ).toBe(local);
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: null,
      }),
    ).toBe(local);
  });

  it("keeps the viewed thread's environment when that thread is in the scoped project", () => {
    expect(
      resolveScopedNewThreadProjectRef({
        shiftKey: false,
        scopedProjectGroups: [api],
        viewed: { environmentId: "env-remote", projectId: "api-remote" },
      }),
    ).toBe(remote);
  });
});

describe("groupSidebarNestedThreads", () => {
  const environmentId = EnvironmentId.make("environment-test");
  const remoteEnvironmentId = EnvironmentId.make("environment-remote");
  const parentId = ThreadId.make("thread-parent");
  const childId = ThreadId.make("thread-child");
  const rowKey = (threadEnvironmentId: EnvironmentId, threadId: ThreadId) =>
    scopedThreadKey(scopeThreadRef(threadEnvironmentId, threadId));
  const running = (thread: Thread): Thread => ({
    ...thread,
    source: { ...thread.source, status: "running" },
  });
  const subagent = (threadParentId: ThreadId) => ({
    rootThreadId: parentId,
    parentThreadId: threadParentId,
    relationshipToParent: "subagent" as const,
  });
  const parent = makeThreadFixture({ id: parentId, environmentId });
  const childIds = (nested: ReadonlyMap<string, Thread[]>, key: string) =>
    nested.get(key)?.map((thread) => thread.id);

  it("returns a live subagent under its parent's row key", () => {
    const child = running(
      makeThreadFixture({ id: childId, environmentId, lineage: subagent(parentId) }),
    );
    const nested = groupSidebarNestedThreads([parent, child], new Set());

    expect([...nested.keys()]).toEqual([rowKey(environmentId, parentId)]);
    expect(childIds(nested, rowKey(environmentId, parentId))).toEqual([childId]);
  });

  it("returns two live children oldest first", () => {
    const older = running(
      makeThreadFixture({
        id: ThreadId.make("thread-older"),
        environmentId,
        createdAt: "2026-01-02T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );
    const newer = running(
      makeThreadFixture({
        id: ThreadId.make("thread-newer"),
        environmentId,
        createdAt: "2026-01-03T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );
    const nested = groupSidebarNestedThreads([parent, newer, older], new Set());

    expect(childIds(nested, rowKey(environmentId, parentId))).toEqual([older.id, newer.id]);
  });

  it("leaves out an idle subagent and an archived live one", () => {
    const idle = makeThreadFixture({ id: childId, environmentId, lineage: subagent(parentId) });
    const archived = running(
      makeThreadFixture({
        id: ThreadId.make("thread-archived"),
        environmentId,
        archivedAt: "2026-02-01T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );

    expect(groupSidebarNestedThreads([parent, idle, archived], new Set()).size).toBe(0);
  });

  it("returns a live child of a child under the child's row key", () => {
    const child = running(
      makeThreadFixture({ id: childId, environmentId, lineage: subagent(parentId) }),
    );
    const grandchild = running(
      makeThreadFixture({
        id: ThreadId.make("thread-grandchild"),
        environmentId,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: childId,
          relationshipToParent: "subagent",
        },
      }),
    );
    const nested = groupSidebarNestedThreads([parent, child, grandchild], new Set());

    expect([...nested.keys()]).toEqual([
      rowKey(environmentId, parentId),
      rowKey(environmentId, childId),
    ]);
    expect(childIds(nested, rowKey(environmentId, childId))).toEqual([grandchild.id]);
  });

  it("leaves out a Maestro parent's live subagent and delegated task", () => {
    const maestroParent = makeThreadFixture({
      id: parentId,
      environmentId,
      projectId: MAESTRO_PROJECT_ID,
    });
    const subagentChild = running(
      makeThreadFixture({ id: childId, environmentId, lineage: subagent(parentId) }),
    );
    const delegatedChild = running(
      makeThreadFixture({ id: ThreadId.make("thread-delegated"), environmentId }),
    );
    const delegated = {
      ...delegatedChild,
      delegatedFrom: { environmentId, threadId: parentId, title: "Maestro" },
    };
    const delegatedUnderParent = new Set([
      threadKey({ environmentId, threadId: delegatedChild.id }),
    ]);

    expect(groupSidebarNestedThreads([maestroParent, subagentChild], new Set()).size).toBe(0);
    expect(
      groupSidebarNestedThreads([maestroParent, delegated as Thread], delegatedUnderParent).size,
    ).toBe(0);
  });

  it("leaves out parentless launches, forks, side chats, and workflow steps", () => {
    const parentless = running(makeThreadFixture({ id: childId, environmentId }));
    const fork = running(
      makeThreadFixture({
        id: ThreadId.make("thread-fork"),
        environmentId,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "fork",
        },
      }),
    );
    const sideChat = running(
      makeThreadFixture({
        id: ThreadId.make("thread-side-chat"),
        environmentId,
        lineage: { ...subagent(parentId), sideChat: true },
      }),
    );
    const workflowStep = running(
      makeThreadFixture({
        id: ThreadId.make("thread-workflow-step"),
        environmentId,
        lineage: { ...subagent(parentId), workflowStep: true },
      }),
    );

    expect(
      groupSidebarNestedThreads([parent, parentless, fork, sideChat, workflowStep], new Set()).size,
    ).toBe(0);
  });

  it("returns a delegated task under its parent's row key when the parent lists it", () => {
    const remoteParent = makeThreadFixture({ id: parentId, environmentId: remoteEnvironmentId });
    const child = {
      ...running(makeThreadFixture({ id: childId, environmentId })),
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: parentId, title: "Parent" },
    };
    const delegatedUnderParent = new Set([threadKey({ environmentId, threadId: childId })]);

    const nested = groupSidebarNestedThreads([remoteParent, child as Thread], delegatedUnderParent);
    expect(childIds(nested, rowKey(remoteEnvironmentId, parentId))).toEqual([childId]);
    expect(groupSidebarNestedThreads([remoteParent, child as Thread], new Set()).size).toBe(0);
  });

  it("leaves out a child whose parent is not listed", () => {
    const child = running(
      makeThreadFixture({ id: childId, environmentId, lineage: subagent(parentId) }),
    );

    expect(groupSidebarNestedThreads([child], new Set()).size).toBe(0);
  });
});

describe("excludeSuiteMemberThreads", () => {
  const local = EnvironmentId.make("environment-local");
  const remote = EnvironmentId.make("environment-remote");
  const memberThread = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("thread-member"),
  });
  const ordinaryThread = makeThreadFixture({
    environmentId: local,
    id: ThreadId.make("thread-ordinary"),
  });
  const remoteMemberThread = makeThreadFixture({
    environmentId: remote,
    id: ThreadId.make("thread-member"),
  });
  const scopedSuite = (input: {
    readonly archivedAt: string | null;
    readonly members: ReadonlyArray<{ environmentId: EnvironmentId; threadId: ThreadId }>;
  }): ScopedSuite => ({
    id: SuiteId.make("suite-1"),
    title: "Suite",
    goal: "",
    color: "blue",
    coordinatorThreadId: ThreadId.make("thread-coordinator"),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: input.archivedAt,
    members: input.members.map((member, index) => ({
      environmentId: member.environmentId,
      threadId: member.threadId,
      title: `Member ${index}`,
      source: "launched",
      addedAt: "2026-01-02T00:00:00.000Z",
    })),
    artifacts: [],
    memoryCount: 0,
    environmentId: local,
  });

  it("drops a Suite's member and keeps the rest", () => {
    const keys = suiteMemberThreadKeys([
      scopedSuite({
        archivedAt: null,
        members: [{ environmentId: local, threadId: memberThread.id }],
      }),
    ]);

    expect(excludeSuiteMemberThreads([memberThread, ordinaryThread], keys)).toEqual([
      ordinaryThread,
    ]);
  });

  it("drops a member of an archived Suite too", () => {
    const keys = suiteMemberThreadKeys([
      scopedSuite({
        archivedAt: "2026-02-01T00:00:00.000Z",
        members: [{ environmentId: local, threadId: memberThread.id }],
      }),
    ]);

    expect(excludeSuiteMemberThreads([memberThread, ordinaryThread], keys)).toEqual([
      ordinaryThread,
    ]);
  });

  it("keeps a local thread whose id matches a member on another environment", () => {
    const keys = suiteMemberThreadKeys([
      scopedSuite({
        archivedAt: null,
        members: [{ environmentId: remote, threadId: remoteMemberThread.id }],
      }),
    ]);

    expect(excludeSuiteMemberThreads([memberThread, remoteMemberThread], keys)).toEqual([
      memberThread,
    ]);
  });

  it("returns the same list when no Suite has members", () => {
    const threads = [memberThread, ordinaryThread];

    expect(excludeSuiteMemberThreads(threads, new Set())).toBe(threads);
  });

  it("keeps a member out of another thread's children", () => {
    const keys = suiteMemberThreadKeys([
      scopedSuite({
        archivedAt: null,
        members: [{ environmentId: local, threadId: memberThread.id }],
      }),
    ]);
    const parentKey = scopedThreadKey(scopeThreadRef(local, ordinaryThread.id));
    const nested = new Map([[parentKey, [memberThread, remoteMemberThread]]]);

    expect(excludeSuiteMemberNestedThreads(nested, keys)).toEqual(
      new Map([[parentKey, [remoteMemberThread]]]),
    );
  });
});

describe("Suite rows in search and traversal", () => {
  const remoteEnvironmentId = EnvironmentId.make("environment-remote");
  const memberThread = makeThreadFixture({
    environmentId: localEnvironmentId,
    id: ThreadId.make("thread-member"),
    title: "Member thread",
  });
  const secondMemberThread = makeThreadFixture({
    environmentId: localEnvironmentId,
    id: ThreadId.make("thread-second-member"),
    title: "Second member thread",
  });
  const remoteMemberThread = makeThreadFixture({
    environmentId: remoteEnvironmentId,
    id: ThreadId.make("thread-remote-member"),
    title: "Remote member thread",
  });
  const archivedMemberThread = makeThreadFixture({
    environmentId: localEnvironmentId,
    id: ThreadId.make("thread-archived-member"),
    title: "Archived member thread",
  });
  const memberThreadByKey = new Map(
    [memberThread, secondMemberThread, remoteMemberThread, archivedMemberThread].map((thread) => [
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread,
    ]),
  );
  const suite = (input: {
    readonly id: string;
    readonly archivedAt: string | null;
    readonly members: ReadonlyArray<typeof memberThread>;
  }): ScopedSuite => ({
    id: SuiteId.make(input.id),
    title: input.id,
    goal: "",
    color: "blue",
    coordinatorThreadId: ThreadId.make(`thread-coordinator-${input.id}`),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: input.archivedAt,
    members: input.members.map((thread) => ({
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      source: "launched",
      addedAt: "2026-01-02T00:00:00.000Z",
    })),
    artifacts: [],
    memoryCount: 0,
    environmentId: localEnvironmentId,
  });
  const activeSuite = suite({
    id: "active-suite",
    archivedAt: null,
    members: [memberThread, remoteMemberThread],
  });
  const archivedSuite = suite({
    id: "archived-suite",
    archivedAt: "2026-02-01T00:00:00.000Z",
    members: [archivedMemberThread],
  });

  it("searches members of the Suites the sidebar lists, archived ones only when asked", () => {
    expect(
      searchableSuiteMemberThreads([activeSuite, archivedSuite], memberThreadByKey, {
        showArchived: false,
      }).map((thread) => thread.title),
    ).toEqual(["Member thread", "Remote member thread"]);
    expect(
      searchableSuiteMemberThreads([activeSuite, archivedSuite], memberThreadByKey, {
        showArchived: true,
      }).map((thread) => thread.title),
    ).toEqual(["Member thread", "Remote member thread", "Archived member thread"]);
  });

  it("lists a Suite's member rows in suite order and only for threads it can resolve", () => {
    expect(
      sidebarSuiteSections([activeSuite, archivedSuite], memberThreadByKey, {
        showArchived: false,
        expandedKeys: new Set([sidebarSuiteKey(activeSuite)]),
      }),
    ).toEqual([
      {
        expanded: true,
        memberRowKeys: [
          sidebarSuiteMemberKey(activeSuite.members[0]!),
          sidebarSuiteMemberKey(activeSuite.members[1]!),
        ],
      },
    ]);
    expect(
      sidebarSuiteSections([activeSuite, archivedSuite], new Map(), {
        showArchived: true,
        expandedKeys: new Set([sidebarSuiteKey(archivedSuite)]),
      }),
    ).toEqual([
      { expanded: false, memberRowKeys: [] },
      { expanded: true, memberRowKeys: [] },
    ]);
  });

  it("moves between an expanded Suite's member rows and the lists below them", () => {
    const memberRowKey = sidebarSuiteMemberKey(activeSuite.members[0]!);
    const secondMemberRowKey = sidebarSuiteMemberKey(activeSuite.members[1]!);
    const rowKeys = [memberRowKey, secondMemberRowKey, "thread-ordinary"];
    const suiteSections = [{ memberRowKeys: [memberRowKey, secondMemberRowKey], expanded: true }];

    expect(
      resolveAdjacentVisibleRow({
        rowKeys,
        currentRowKey: memberRowKey,
        direction: "next",
        suiteSections,
      }),
    ).toBe(secondMemberRowKey);
    expect(
      resolveAdjacentVisibleRow({
        rowKeys,
        currentRowKey: "thread-ordinary",
        direction: "previous",
        suiteSections,
      }),
    ).toBe(secondMemberRowKey);
  });

  it("treats a member of a collapsed Suite as standing at its Suite row", () => {
    const expandedRowKey = sidebarSuiteMemberKey(activeSuite.members[0]!);
    const collapsedRowKey = sidebarSuiteMemberKey(archivedSuite.members[0]!);
    const rowKeys = [expandedRowKey, "thread-ordinary"];
    const suiteSections = [
      { memberRowKeys: [expandedRowKey], expanded: true },
      { memberRowKeys: [collapsedRowKey], expanded: false },
    ];

    expect(
      resolveAdjacentVisibleRow({
        rowKeys,
        currentRowKey: collapsedRowKey,
        direction: "next",
        suiteSections,
      }),
    ).toBe("thread-ordinary");
    expect(
      resolveAdjacentVisibleRow({
        rowKeys,
        currentRowKey: collapsedRowKey,
        direction: "previous",
        suiteSections,
      }),
    ).toBe(expandedRowKey);

    // A collapsed Suite above every row still moves down to the first one.
    expect(
      resolveAdjacentVisibleRow({
        rowKeys: ["thread-ordinary"],
        currentRowKey: collapsedRowKey,
        direction: "next",
        suiteSections: [{ memberRowKeys: [collapsedRowKey], expanded: false }],
      }),
    ).toBe("thread-ordinary");
    expect(
      resolveAdjacentVisibleRow({
        rowKeys: ["thread-ordinary"],
        currentRowKey: collapsedRowKey,
        direction: "previous",
        suiteSections: [{ memberRowKeys: [collapsedRowKey], expanded: false }],
      }),
    ).toBeNull();
  });

  it("returns null instead of throwing for a row the sidebar is not showing", () => {
    expect(
      resolveAdjacentVisibleRow({
        rowKeys: ["thread-ordinary"],
        currentRowKey: "thread-unlisted",
        direction: "next",
        suiteSections: [],
      }),
    ).toBeNull();
  });
});

describe("formatRunningDurationLabel", () => {
  it("shows seconds, then minutes, then hours", () => {
    expect(formatRunningDurationLabel(0)).toBe("0s");
    expect(formatRunningDurationLabel(42_000)).toBe("42s");
    expect(formatRunningDurationLabel(134_000)).toBe("2m 14s");
    expect(formatRunningDurationLabel(3_599_000)).toBe("59m 59s");
    expect(formatRunningDurationLabel(3_900_000)).toBe("1h 5m");
    expect(formatRunningDurationLabel(Number.NaN)).toBe("0s");
  });
});
