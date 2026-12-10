import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { nestedThreadRowKey } from "./nestedThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { threadKey } from "./entities.ts";
import { excludeSuiteMemberNestedThreads, groupSidebarNestedThreads } from "./nestedThreads.ts";

type TestThread = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "createdAt" | "delegatedFrom" | "environmentId" | "id" | "lineage" | "projectId"
> & {
  readonly source: Pick<
    OrchestrationV2ThreadShell,
    "activityRunStatus" | "status" | "pendingRuntimeRequest" | "pendingBackgroundTasks"
  >;
};

const environmentId = EnvironmentId.make("environment-test");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");
const projectId = ProjectId.make("project-test");
const parentId = ThreadId.make("thread-parent");
const childId = ThreadId.make("thread-child");

function makeThread(input: Partial<TestThread> & Pick<TestThread, "id">): TestThread {
  return {
    environmentId,
    projectId,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    lineage: { rootThreadId: input.id, parentThreadId: null, relationshipToParent: null },
    delegatedFrom: null,
    source: { status: "idle", activityRunStatus: null, pendingRuntimeRequest: null },
    ...input,
  };
}

const running = (thread: TestThread): TestThread => ({
  ...thread,
  source: { ...thread.source, status: "running" },
});

const subagent = (threadParentId: ThreadId) => ({
  rootThreadId: parentId,
  parentThreadId: threadParentId,
  relationshipToParent: "subagent" as const,
});

const rowKey = (threadEnvironmentId: EnvironmentId, threadId: ThreadId) =>
  nestedThreadRowKey({ environmentId: threadEnvironmentId, id: threadId });

const childIds = (nested: ReadonlyMap<string, TestThread[]>, key: string) =>
  nested.get(key)?.map((thread) => thread.id);

describe("groupSidebarNestedThreads", () => {
  const parent = makeThread({ id: parentId });

  it("returns a live subagent under its parent's row key", () => {
    const child = running(makeThread({ id: childId, lineage: subagent(parentId) }));
    const nested = groupSidebarNestedThreads([parent, child], new Set());

    expect([...nested.keys()]).toEqual([rowKey(environmentId, parentId)]);
    expect(childIds(nested, rowKey(environmentId, parentId))).toEqual([childId]);
  });

  it("returns two live children oldest first", () => {
    const older = running(
      makeThread({
        id: ThreadId.make("thread-older"),
        createdAt: "2026-01-02T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );
    const newer = running(
      makeThread({
        id: ThreadId.make("thread-newer"),
        createdAt: "2026-01-03T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );
    const nested = groupSidebarNestedThreads([parent, newer, older], new Set());

    expect(childIds(nested, rowKey(environmentId, parentId))).toEqual([older.id, newer.id]);
  });

  it("leaves out an idle subagent and an archived live one", () => {
    const idle = makeThread({ id: childId, lineage: subagent(parentId) });
    const archived = running(
      makeThread({
        id: ThreadId.make("thread-archived"),
        archivedAt: "2026-02-01T00:00:00.000Z",
        lineage: subagent(parentId),
      }),
    );

    expect(groupSidebarNestedThreads([parent, idle, archived], new Set()).size).toBe(0);
  });

  it("returns a live child of a child under the child's row key", () => {
    const child = running(makeThread({ id: childId, lineage: subagent(parentId) }));
    const grandchild = running(
      makeThread({
        id: ThreadId.make("thread-grandchild"),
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

  it("keeps a three-level chain and skips an archived grandchild", () => {
    const child = running(makeThread({ id: childId, lineage: subagent(parentId) }));
    const grandchild = running(
      makeThread({
        id: ThreadId.make("thread-grandchild"),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: childId,
          relationshipToParent: "subagent",
        },
      }),
    );
    const archivedGrandchild = running(
      makeThread({
        id: ThreadId.make("thread-archived-grandchild"),
        archivedAt: "2026-02-01T00:00:00.000Z",
        lineage: {
          rootThreadId: parentId,
          parentThreadId: childId,
          relationshipToParent: "subagent",
        },
      }),
    );

    const nested = groupSidebarNestedThreads(
      [parent, child, grandchild, archivedGrandchild],
      new Set(),
    );

    expect(childIds(nested, rowKey(environmentId, parentId))).toEqual([childId]);
    expect(childIds(nested, rowKey(environmentId, childId))).toEqual([grandchild.id]);
  });

  it("leaves out a Maestro parent's live subagent and delegated task", () => {
    const maestroParent = makeThread({ id: parentId, projectId: MAESTRO_PROJECT_ID });
    const subagentChild = running(makeThread({ id: childId, lineage: subagent(parentId) }));
    const delegatedChild = running(makeThread({ id: ThreadId.make("thread-delegated") }));
    const delegated = {
      ...delegatedChild,
      delegatedFrom: { environmentId, threadId: parentId, title: "Parent" },
    };
    const delegatedUnderParent = new Set([
      threadKey({ environmentId, threadId: delegatedChild.id }),
    ]);

    expect(groupSidebarNestedThreads([maestroParent, subagentChild], new Set()).size).toBe(0);
    expect(groupSidebarNestedThreads([maestroParent, delegated], delegatedUnderParent).size).toBe(
      0,
    );
  });

  it("leaves out parentless launches, forks, side chats, and workflow steps", () => {
    const parentless = running(makeThread({ id: childId }));
    const fork = running(
      makeThread({
        id: ThreadId.make("thread-fork"),
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "fork",
        },
      }),
    );
    const sideChat = running(
      makeThread({
        id: ThreadId.make("thread-side-chat"),
        lineage: { ...subagent(parentId), sideChat: true },
      }),
    );
    const workflowStep = running(
      makeThread({
        id: ThreadId.make("thread-workflow-step"),
        lineage: { ...subagent(parentId), workflowStep: true },
      }),
    );

    expect(
      groupSidebarNestedThreads([parent, parentless, fork, sideChat, workflowStep], new Set()).size,
    ).toBe(0);
  });

  it("returns a delegated task under its parent's row key when the parent lists it", () => {
    const remoteParent = makeThread({ id: parentId, environmentId: remoteEnvironmentId });
    const child = {
      ...running(makeThread({ id: childId })),
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: parentId, title: "Parent" },
    };
    const delegatedUnderParent = new Set([threadKey({ environmentId, threadId: childId })]);

    const nested = groupSidebarNestedThreads([remoteParent, child], delegatedUnderParent);
    expect(childIds(nested, rowKey(remoteEnvironmentId, parentId))).toEqual([childId]);
    expect(groupSidebarNestedThreads([remoteParent, child], new Set()).size).toBe(0);
  });

  it("leaves out a child whose parent is not listed", () => {
    const child = running(makeThread({ id: childId, lineage: subagent(parentId) }));

    expect(groupSidebarNestedThreads([child], new Set()).size).toBe(0);
  });
});

describe("excludeSuiteMemberNestedThreads", () => {
  // Member keys carry the member's own environment, so a same-id thread elsewhere survives.
  const localChild = running(makeThread({ id: childId }));
  const remoteChild = running(makeThread({ id: childId, environmentId: remoteEnvironmentId }));
  const parentKey = rowKey(environmentId, parentId);
  const nested = new Map([[parentKey, [localChild, remoteChild]]]);

  it("drops a Suite's member from its parent's children and keeps the rest", () => {
    const memberKeys = new Set([rowKey(environmentId, childId)]);

    expect(excludeSuiteMemberNestedThreads(nested, memberKeys)).toEqual(
      new Map([[parentKey, [remoteChild]]]),
    );
  });

  it("drops a parent whose every child is a member, and keeps the map without members", () => {
    expect(
      excludeSuiteMemberNestedThreads(
        nested,
        new Set([rowKey(environmentId, childId), rowKey(remoteEnvironmentId, childId)]),
      ).size,
    ).toBe(0);
    expect(excludeSuiteMemberNestedThreads(nested, new Set())).toBe(nested);
  });
});
