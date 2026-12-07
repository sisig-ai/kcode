import { isCoordinatorProjectId, isLiveSubagentShell } from "@kcode/contracts";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";

export type NestedThreadCandidate = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "createdAt" | "delegatedFrom" | "environmentId" | "id" | "lineage" | "projectId"
> & {
  readonly source: Parameters<typeof isLiveSubagentShell>[0];
};

/** The key a thread's row and its children's rows meet under, shared by every list. */
export function nestedThreadRowKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/**
 * The live threads another thread started, by that thread's row key, oldest first: its subagents
 * and the tasks a linked environment runs for it. Lists show them under their parent. Maestro's
 * threads are left out, so they never nest.
 */
export function groupSidebarNestedThreads<T extends NestedThreadCandidate>(
  threads: readonly T[],
  delegatedUnderParent: ReadonlySet<string>,
): ReadonlyMap<string, T[]> {
  const projectByRowKey = new Map(
    threads.map((thread) => [nestedThreadRowKey(thread), thread.projectId] as const),
  );
  const children = new Map<string, T[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || !isLiveSubagentShell(thread.source)) continue;
    const delegatedFrom = thread.delegatedFrom ?? null;
    const parentKey =
      delegatedFrom !== null &&
      delegatedUnderParent.has(
        threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
      )
        ? nestedThreadRowKey({
            environmentId: delegatedFrom.environmentId,
            id: delegatedFrom.threadId,
          })
        : thread.lineage.relationshipToParent === "subagent" &&
            thread.lineage.parentThreadId !== null &&
            thread.lineage.sideChat !== true &&
            thread.lineage.workflowStep !== true
          ? nestedThreadRowKey({
              environmentId: thread.environmentId,
              id: thread.lineage.parentThreadId,
            })
          : null;
    if (parentKey === null) continue;
    const parentProjectId = projectByRowKey.get(parentKey);
    if (parentProjectId === undefined || isCoordinatorProjectId(parentProjectId)) continue;
    const siblings = children.get(parentKey);
    if (siblings) siblings.push(thread);
    else children.set(parentKey, [thread]);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return children;
}

/** The same rule for children: a member nests under its Suite, never under its own parent. */
export function excludeSuiteMemberNestedThreads<
  T extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(nested: ReadonlyMap<string, T[]>, memberKeys: ReadonlySet<string>): ReadonlyMap<string, T[]> {
  if (memberKeys.size === 0) return nested;
  const kept = new Map<string, T[]>();
  for (const [parentKey, children] of nested) {
    const shown = children.filter((child) => !memberKeys.has(nestedThreadRowKey(child)));
    if (shown.length > 0) kept.set(parentKey, shown);
  }
  return kept;
}
