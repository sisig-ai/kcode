import { nestedThreadRowKey } from "@kcode/client-runtime/state/nested-threads";
import type { EnvironmentId, ThreadId } from "@kcode/contracts";

export interface ThreadListNestedRow<T> {
  readonly key: string;
  readonly thread: T;
  /** 1 for a direct child, 2 for a grandchild. */
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly collapsed: boolean;
}

/**
 * The nested rows each listed thread shows under itself, already flattened depth first so a
 * collapsed thread hides its whole branch. A thread with no children has no entry.
 */
export function threadListNestedRowsByParent<
  T extends { readonly environmentId: EnvironmentId; readonly id: ThreadId },
>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly nestedThreadsByParent: ReadonlyMap<string, ReadonlyArray<T>>;
  readonly collapsedParentKeys: ReadonlySet<string>;
}): ReadonlyMap<string, ReadonlyArray<ThreadListNestedRow<T>>> {
  const { nestedThreadsByParent, collapsedParentKeys } = input;
  const rowsByParent = new Map<string, ReadonlyArray<ThreadListNestedRow<T>>>();
  const collect = (parentKey: string, depth: number, rows: ThreadListNestedRow<T>[]) => {
    if (collapsedParentKeys.has(parentKey)) return;
    for (const thread of nestedThreadsByParent.get(parentKey) ?? []) {
      const key = nestedThreadRowKey(thread);
      const children = nestedThreadsByParent.get(key);
      rows.push({
        key,
        thread,
        depth,
        hasChildren: children !== undefined && children.length > 0,
        collapsed: collapsedParentKeys.has(key),
      });
      collect(key, depth + 1, rows);
    }
  };
  for (const thread of input.threads) {
    const parentKey = nestedThreadRowKey(thread);
    if (!nestedThreadsByParent.has(parentKey)) continue;
    const rows: ThreadListNestedRow<T>[] = [];
    collect(parentKey, 1, rows);
    rowsByParent.set(parentKey, rows);
  }
  return rowsByParent;
}
