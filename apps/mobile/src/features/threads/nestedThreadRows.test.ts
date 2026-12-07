import { EnvironmentId, ThreadId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadListNestedRowsByParent } from "./nestedThreadRows";

const environmentId = EnvironmentId.make("environment-test");
const thread = (id: string) => ({ environmentId, id: ThreadId.make(id) });
const parent = thread("thread-parent");
const child = thread("thread-child");
const grandchild = thread("thread-grandchild");
const key = (value: ReturnType<typeof thread>) => `${value.environmentId}:${value.id}`;

const nested = new Map([
  [key(parent), [child]],
  [key(child), [grandchild]],
]);

describe("threadListNestedRowsByParent", () => {
  it("flattens a parent's children and grandchildren depth first", () => {
    const rows = threadListNestedRowsByParent({
      threads: [parent, child, grandchild],
      nestedThreadsByParent: nested,
      collapsedParentKeys: new Set(),
    });

    expect([...rows.keys()]).toEqual([key(parent), key(child)]);
    expect(rows.get(key(parent))).toEqual([
      { key: key(child), thread: child, depth: 1, hasChildren: true, collapsed: false },
      { key: key(grandchild), thread: grandchild, depth: 2, hasChildren: false, collapsed: false },
    ]);
    expect(rows.get(key(child))).toEqual([
      { key: key(grandchild), thread: grandchild, depth: 1, hasChildren: false, collapsed: false },
    ]);
  });

  it("hides a collapsed thread's whole branch", () => {
    const rows = threadListNestedRowsByParent({
      threads: [parent, child, grandchild],
      nestedThreadsByParent: nested,
      collapsedParentKeys: new Set([key(child)]),
    });

    expect(rows.get(key(parent))).toEqual([
      { key: key(child), thread: child, depth: 1, hasChildren: true, collapsed: true },
    ]);

    expect(
      threadListNestedRowsByParent({
        threads: [parent, child, grandchild],
        nestedThreadsByParent: nested,
        collapsedParentKeys: new Set([key(parent)]),
      }).get(key(parent)),
    ).toEqual([]);
  });

  it("leaves threads without children out of the map", () => {
    const rows = threadListNestedRowsByParent({
      threads: [grandchild],
      nestedThreadsByParent: nested,
      collapsedParentKeys: new Set(),
    });

    expect(rows.size).toBe(0);
  });
});
