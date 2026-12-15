import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  type OrchestrationV2ArchivedShellSnapshot,
  type ScopedThreadRef,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "./archivedThreads.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

describe("archived delegated tasks follow their parent on another machine", () => {
  const parentEnvironmentId = EnvironmentId.make("env-parent");
  const taskEnvironmentId = EnvironmentId.make("env-task");
  const parentId = ThreadId.make("thread-parent");
  const page = (
    threads: OrchestrationV2ArchivedShellSnapshot["threads"],
  ): OrchestrationV2ArchivedShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads,
  });
  const taskPage = page([
    {
      ...v2ThreadShell,
      id: ThreadId.make("thread-task"),
      delegatedFrom: { environmentId: parentEnvironmentId, threadId: parentId, title: "p" },
    },
  ]);
  const archivedTaggedParent = page([{ ...v2ThreadShell, id: parentId, tags: ["private"] }]);

  it.each([
    { name: "archived tagged parent", parentPage: archivedTaggedParent, live: false, tasks: 0 },
    { name: "live visible parent", parentPage: page([]), live: true, tasks: 1 },
    { name: "parent page not loaded yet", parentPage: null, live: false, tasks: 0 },
    { name: "archive scoped to the task's machine", parentPage: undefined, live: false, tasks: 0 },
    {
      name: "only a third machine hides tags",
      parentPage: page([]),
      live: false,
      tasks: 0,
      parentTags: null,
    },
  ])("$name", ({ parentPage, live, tasks, parentTags = ["private"] }) => {
    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: (environmentId) =>
        Atom.make(
          environmentId === taskEnvironmentId
            ? AsyncResult.success(taskPage)
            : parentPage === null || parentPage === undefined
              ? AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot, Error>(true)
              : AsyncResult.success(parentPage),
        ),
      hiddenThreadTagsAtom: (environmentId) =>
        Atom.make(environmentId === parentEnvironmentId ? parentTags : null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> =>
        live ? [{ environmentId: parentEnvironmentId, threadId: parentId }] : [],
      ),
      // The parent's machine hides tags; a scoped archive learns that only from this flag.
      anyEnvironmentHidingAtom: Atom.make(true),
      labelPrefix: "test:archived-thread-snapshots",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(
      snapshotsAtom(
        makeArchivedThreadsEnvironmentKey(
          parentPage === undefined ? [taskEnvironmentId] : [parentEnvironmentId, taskEnvironmentId],
        ),
      ),
    );
    const taskSnapshot = snapshots.find((entry) => entry.environmentId === taskEnvironmentId);
    expect(taskSnapshot?.snapshot.threads.length).toBe(tasks);
    registry.dispose();
  });
});

describe("archived thread pages leave Maestro's chats out", () => {
  const environmentId = EnvironmentId.make("env-archive");
  const maestroThread = {
    ...v2ThreadShell,
    id: ThreadId.make("thread-maestro"),
    projectId: MAESTRO_PROJECT_ID,
  };
  const ordinaryThread = { ...v2ThreadShell, id: ThreadId.make("thread-ordinary") };
  const page: OrchestrationV2ArchivedShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads: [maestroThread, ordinaryThread],
  };
  const archivedThreadIds = (includeMaestroChats?: boolean) => {
    const family = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: () => Atom.make(AsyncResult.success(page)),
      hiddenThreadTagsAtom: () => Atom.make(null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
      anyEnvironmentHidingAtom: Atom.make(false),
      ...(includeMaestroChats === undefined ? {} : { includeMaestroChats }),
      labelPrefix: "test:archived-maestro-chats",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(family(makeArchivedThreadsEnvironmentKey([environmentId])));
    registry.dispose();
    return snapshots.flatMap((entry) => entry.snapshot.threads.map((thread) => thread.id));
  };

  it("drops them unless the caller asks for them", () => {
    expect(archivedThreadIds()).toEqual([ordinaryThread.id]);
    expect(archivedThreadIds(true)).toEqual([maestroThread.id, ordinaryThread.id]);
  });
});

describe("archived thread pages leave Suite agent chats out", () => {
  const environmentId = EnvironmentId.make("env-archive-suite");
  const suiteThread = {
    ...v2ThreadShell,
    id: ThreadId.make("thread-suite"),
    projectId: SUITES_PROJECT_ID,
  };
  const ordinaryThread = { ...v2ThreadShell, id: ThreadId.make("thread-ordinary-suite") };
  const page: OrchestrationV2ArchivedShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads: [suiteThread, ordinaryThread],
  };
  const archivedThreadIds = (includeMaestroChats?: boolean) => {
    const family = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: () => Atom.make(AsyncResult.success(page)),
      hiddenThreadTagsAtom: () => Atom.make(null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
      anyEnvironmentHidingAtom: Atom.make(false),
      ...(includeMaestroChats === undefined ? {} : { includeMaestroChats }),
      labelPrefix: "test:archived-suite-chats",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(family(makeArchivedThreadsEnvironmentKey([environmentId])));
    registry.dispose();
    return snapshots.flatMap((entry) => entry.snapshot.threads.map((thread) => thread.id));
  };

  it("drops them even when the caller asks for Maestro's chats", () => {
    expect(archivedThreadIds()).toEqual([ordinaryThread.id]);
    expect(archivedThreadIds(true)).toEqual([ordinaryThread.id]);
  });
});

it("drops a thread another client unarchived, keeping one with the same id on another machine", () => {
  const environmentId = EnvironmentId.make("env-a");
  const unarchivedId = ThreadId.make("thread-unarchived");
  const archivedId = ThreadId.make("thread-archived");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success<OrchestrationV2ArchivedShellSnapshot>({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: [
            { ...v2ThreadShell, id: unarchivedId },
            { ...v2ThreadShell, id: archivedId },
          ],
        }),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => [
      { environmentId, threadId: unarchivedId },
      { environmentId: EnvironmentId.make("env-b"), threadId: archivedId },
    ]),
    anyEnvironmentHidingAtom: Atom.make(false),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();
  const { snapshots } = registry.get(
    snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])),
  );
  expect(snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([archivedId]);
  registry.dispose();
});
