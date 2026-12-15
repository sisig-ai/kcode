import {
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { KanbanSyncCard } from "../kanban/kanbanSync.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SuiteMirror from "./SuiteMirror.ts";

const homeEnvironmentId = EnvironmentId.make("environment-home");
const otherEnvironmentId = EnvironmentId.make("environment-other");
const suiteId = SuiteId.make("suite:alpha");
const thread = ThreadId.make("thread:member");
const linkSessionId = "link:one";

const home: SuiteMirror.SuiteMirrorHome = {
  homeEnvironmentId,
  suiteId,
  suiteTitle: "Alpha",
  linkSessionId,
};

/** A sync the way `kcode_suite_sync` makes it: as one peer link. */
const sync = (
  mirror: SuiteMirror.SuiteMirrorShape,
  input: SuiteMirror.SuiteSyncInput,
  link = linkSessionId,
) => mirror.sync(input, link);

const syncInput = (
  input: Partial<SuiteMirror.SuiteSyncInput> = {},
): SuiteMirror.SuiteSyncInput => ({
  homeEnvironmentId,
  suiteId,
  suiteTitle: "Alpha",
  threadIds: [thread],
  artifacts: [],
  ...input,
});

/** Lets a forked call run to its first real wait without advancing the clock. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
});

const makeLayer = (
  threads: ReadonlyArray<ThreadId> = [thread],
  coordinatorThreads: ReadonlyArray<ThreadId> = [],
  settledThreads: ReadonlyArray<ThreadId> = [],
  domainEvents: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty,
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threads.includes(threadId)
          ? ({
              id: threadId,
              deletedAt: null,
              settledOverride: settledThreads.includes(threadId) ? "settled" : null,
              projectId: coordinatorThreads.includes(threadId)
                ? SUITES_PROJECT_ID
                : ProjectId.make("project:one"),
            } as never)
          : null,
      ),
    streamDomainEvents: domainEvents,
  });
  return Layer.mergeAll(
    database,
    SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService)),
    NodeServices.layer,
  );
};

const withMirror = <A, E>(
  body: (mirror: SuiteMirror.SuiteMirrorShape, sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
  threads?: ReadonlyArray<ThreadId>,
  coordinatorThreads?: ReadonlyArray<ThreadId>,
  settledThreads?: ReadonlyArray<ThreadId>,
  domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>,
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const mirror = yield* SuiteMirror.SuiteMirror;
    const sql = yield* SqlClient.SqlClient;
    return yield* body(mirror, sql);
  }).pipe(Effect.provide(makeLayer(threads, coordinatorThreads, settledThreads, domainEvents)));

it.effect("a sync registers the Suite's member threads here and replaces the set", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const other = ThreadId.make("thread:other");
      yield* sync(mirror, syncInput({ threadIds: [thread, other] }));

      assert.deepStrictEqual(yield* mirror.suiteOfThread(thread), Option.some(home));
      assert.deepStrictEqual(yield* mirror.suiteOfThread(other), Option.some(home));

      yield* sync(mirror, syncInput({ threadIds: [other], suiteTitle: "Alpha, renamed" }));
      assert.deepStrictEqual(yield* mirror.suiteOfThread(thread), Option.none());
      assert.deepStrictEqual(
        yield* mirror.suiteOfThread(other),
        Option.some({ ...home, suiteTitle: "Alpha, renamed" }),
      );
    }),
    [thread, ThreadId.make("thread:other")],
  ),
);

it.effect("a thread outside the Suite mirrors nothing", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput());
      assert.deepStrictEqual(
        yield* mirror.suiteOfThread(ThreadId.make("thread:outside")),
        Option.none(),
      );
    }),
  ),
);

it.effect("a coordinator chat the home side names is never registered here", () => {
  const coordinator = ThreadId.make("thread:coordinator");
  return withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput({ threadIds: [thread, coordinator] }));
      assert.deepStrictEqual(yield* mirror.suiteOfThread(thread), Option.some(home));
      assert.deepStrictEqual(yield* mirror.suiteOfThread(coordinator), Option.none());
    }),
    [thread, coordinator],
    [coordinator],
  );
});

it.effect("pushed contents land here, and a local write comes back dirty", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 4 }],
          contents: [
            {
              name: "plan.md",
              revision: 4,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      assert.deepStrictEqual(yield* mirror.list(home), [
        {
          name: "plan.md",
          revision: 4,
          updatedAt: "2026-01-01T00:00:00.000Z",
          updatedByThreadId: null,
          size: 6,
        },
      ]);
      assert.deepStrictEqual(yield* mirror.read({ home, name: "plan.md" }), {
        name: "plan.md",
        revision: 4,
        content: "# Plan",
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedByThreadId: null,
        size: 6,
      });

      // A local write keeps the home revision and is handed back until it is acknowledged.
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan\n\n1. Ship",
        threadId: thread,
      });
      const synced = yield* sync(
        mirror,
        syncInput({ artifacts: [{ name: "plan.md", revision: 4 }] }),
      );
      assert.deepStrictEqual(synced.need, []);
      const changed = synced.changed[0];
      assert.ok(changed !== undefined);
      assert.deepStrictEqual(synced.changed, [
        {
          name: "plan.md",
          baseRevision: 4,
          content: "# Plan\n\n1. Ship",
          deleted: false,
          updatedByThreadId: thread,
          updatedAt: changed.updatedAt,
          localSeq: 1,
        },
      ]);

      // The acknowledgement is what clears it.
      const acknowledged = yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 5 }],
          acks: [{ name: "plan.md", revision: 5, localSeq: changed.localSeq }],
        }),
      );
      assert.deepStrictEqual(acknowledged, {
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        kanbanRevision: null,
        settledThreadIds: [],
      });
      const kept = yield* mirror.read({ home, name: "plan.md" });
      assert.strictEqual(kept.revision, 5);
      assert.strictEqual(kept.content, "# Plan\n\n1. Ship");
      assert.strictEqual(kept.updatedByThreadId, thread);
    }),
  ),
);

it.effect("an acknowledgement of an earlier edit leaves a later edit here, to be sent again", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* mirror.write({ home, name: "plan.md", content: "# First", threadId: thread });
      const first = yield* sync(mirror, syncInput());
      const sent = first.changed[0];
      assert.ok(sent !== undefined);

      // The member edits again while the home side is storing the first edit.
      yield* mirror.write({ home, name: "plan.md", content: "# Second", threadId: thread });

      const acknowledged = yield* sync(
        mirror,
        syncInput({ acks: [{ name: "plan.md", revision: 1, localSeq: sent.localSeq }] }),
      );
      assert.strictEqual((yield* mirror.read({ home, name: "plan.md" })).content, "# Second");
      assert.deepStrictEqual(
        acknowledged.changed.map(({ content, baseRevision }) => ({ content, baseRevision })),
        [{ content: "# Second", baseRevision: 1 }],
        "the acknowledged first edit did not take the later one with it",
      );

      // Only the edit the home side saw this time clears the row.
      const second = acknowledged.changed[0];
      assert.ok(second !== undefined);
      yield* sync(
        mirror,
        syncInput({ acks: [{ name: "plan.md", revision: 2, localSeq: second.localSeq }] }),
      );
      assert.deepStrictEqual(yield* sync(mirror, syncInput()), {
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        kanbanRevision: null,
        settledThreadIds: [],
      });
    }),
  ),
);

it.effect("a dirty artifact is not overwritten by a pushed content", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* mirror.write({ home, name: "plan.md", content: "# Mine", threadId: thread });
      yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 2 }],
          contents: [
            {
              name: "plan.md",
              revision: 2,
              content: "# Theirs",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      assert.strictEqual(
        (yield* mirror.read({ home, name: "plan.md" })).content,
        "# Mine",
        "the local edit stays until it is acknowledged",
      );
    }),
  ),
);

it.effect("an artifact deleted at home leaves no copy here", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          artifacts: [
            { name: "plan.md", revision: 1 },
            { name: "notes.md", revision: 1 },
          ],
          contents: [
            {
              name: "plan.md",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              name: "notes.md",
              revision: 1,
              content: "# Notes",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      yield* sync(mirror, syncInput({ artifacts: [{ name: "plan.md", revision: 1 }] }));
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map((artifact) => artifact.name),
        ["plan.md"],
      );
    }),
  ),
);

it.effect("a local delete is a tombstone until the home side acknowledges it", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 1 }],
          contents: [
            {
              name: "plan.md",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      assert.deepStrictEqual(yield* mirror.delete({ home, name: "plan.md" }), { removed: true });
      assert.deepStrictEqual(yield* mirror.list(home), []);
      const synced = yield* sync(
        mirror,
        syncInput({ artifacts: [{ name: "plan.md", revision: 1 }] }),
      );
      assert.deepStrictEqual(
        synced.changed.map(({ name, deleted }) => ({ name, deleted })),
        [{ name: "plan.md", deleted: true }],
      );

      yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 1 }],
          acks: [{ name: "plan.md", revision: null, localSeq: synced.changed[0]?.localSeq ?? 0 }],
        }),
      );
      assert.deepStrictEqual(yield* sync(mirror, syncInput()), {
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        kanbanRevision: null,
        settledThreadIds: [],
      });
    }),
  ),
);

it.effect("the home side hears which artifacts are missing or stale here", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          artifacts: [
            { name: "old.md", revision: 2 },
            { name: "fresh.md", revision: 1 },
          ],
          contents: [
            {
              name: "old.md",
              revision: 1,
              content: "# Old",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
            {
              name: "fresh.md",
              revision: 1,
              content: "# Fresh",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      const synced = yield* sync(
        mirror,
        syncInput({
          artifacts: [
            { name: "old.md", revision: 2 },
            { name: "fresh.md", revision: 1 },
            { name: "new.md", revision: 3 },
          ],
        }),
      );
      assert.deepStrictEqual(synced.need, ["old.md", "new.md"]);
    }),
  ),
);

it.effect("a held sync call returns as soon as a member writes", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const waiting = yield* sync(mirror, syncInput({ waitMs: 240_000 })).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");

      yield* mirror.write({ home, name: "plan.md", content: "# Plan", threadId: thread });

      const result = yield* Fiber.join(waiting);
      assert.deepStrictEqual(
        result.changed.map(({ name }) => name),
        ["plan.md"],
      );
    }),
  ),
);

it.effect("a held sync call answers empty once the time passes", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const waiting = yield* sync(mirror, syncInput({ waitMs: 30_000 })).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("31 seconds");

      assert.deepStrictEqual(yield* Fiber.join(waiting), {
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        kanbanRevision: null,
        settledThreadIds: [],
      });
    }),
  ),
);

it.effect("a sync lists only the settled members it holds", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const other = ThreadId.make("thread:other");
      const synced = yield* sync(mirror, syncInput({ threadIds: [thread, other] }));
      assert.deepStrictEqual(synced.settledThreadIds, [thread]);
    }),
    [thread, ThreadId.make("thread:other")],
    [],
    [thread],
  ),
);

it.effect("a held sync returns when a member settles, and the next when it unsettles", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const settledShells: Array<ThreadId> = [];
    yield* Effect.gen(function* () {
      yield* runMigrations();
      const mirror = yield* SuiteMirror.SuiteMirror;
      yield* sync(mirror, syncInput());

      const waiting = yield* sync(mirror, syncInput({ waitMs: 240_000 })).pipe(Effect.forkChild);
      yield* settle;
      // The projection lands before the event publishes, so the shell reads settled first.
      settledShells.push(thread);
      yield* Queue.offer(events, {
        type: "thread.settled",
        threadId: thread,
        payload: { settledOverride: "settled" },
      } as never);
      const settled = yield* Fiber.join(waiting);
      assert.deepStrictEqual(settled.settledThreadIds, [thread]);

      const waitingAgain = yield* sync(mirror, syncInput({ waitMs: 240_000 })).pipe(
        Effect.forkChild,
      );
      yield* settle;
      settledShells.splice(0, settledShells.length);
      yield* Queue.offer(events, {
        type: "thread.unsettled",
        threadId: thread,
        payload: { settledOverride: "active" },
      } as never);
      const unsettled = yield* Fiber.join(waitingAgain);
      assert.deepStrictEqual(unsettled.settledThreadIds, []);
    }).pipe(Effect.provide(makeLayer([thread], [], settledShells, Stream.fromQueue(events))));
  }),
);

it.effect(
  "a held sync returns when a settled member is pinned, without listing it as settled",
  () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const settledShells: Array<ThreadId> = [thread];
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const mirror = yield* SuiteMirror.SuiteMirror;
        yield* sync(mirror, syncInput());

        const waiting = yield* sync(mirror, syncInput({ waitMs: 240_000 })).pipe(Effect.forkChild);
        yield* settle;
        yield* settle;
        // The pin cleared the settled override here, so the shell no longer reads settled.
        settledShells.splice(0, settledShells.length);
        yield* Queue.offer(events, {
          type: "thread.pinned",
          threadId: thread,
          payload: { settledOverride: "active" },
        } as never);
        const pinned = yield* Fiber.join(waiting);
        assert.deepStrictEqual(pinned.settledThreadIds, []);
      }).pipe(Effect.provide(makeLayer([thread], [], settledShells, Stream.fromQueue(events))));
    }),
);

it.effect("a held sync returns at once when its member's shell settled since the last sync", () =>
  Effect.gen(function* () {
    const settledShells: Array<ThreadId> = [];
    yield* Effect.gen(function* () {
      yield* runMigrations();
      const mirror = yield* SuiteMirror.SuiteMirror;
      yield* sync(mirror, syncInput());

      // No domain event fires: only the shell read in the next sync sees the change.
      settledShells.push(thread);
      const waiting = yield* sync(mirror, syncInput({ waitMs: 240_000 })).pipe(Effect.forkChild);
      const settled = yield* Fiber.join(waiting);
      assert.deepStrictEqual(settled.settledThreadIds, [thread]);
    }).pipe(Effect.provide(makeLayer([thread], [], settledShells)));
  }),
);

it.effect("a stale mirror row of another environment is never touched", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const other: SuiteMirror.SuiteMirrorHome = {
        homeEnvironmentId: otherEnvironmentId,
        suiteId: SuiteId.make("suite:other"),
        suiteTitle: "Other",
        linkSessionId,
      };
      yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "their.md", revision: 1 }],
          contents: [
            {
              name: "their.md",
              revision: 1,
              content: "# Theirs",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );

      assert.deepStrictEqual(yield* mirror.list(other), []);
      assert.deepStrictEqual(
        yield* sync(mirror, {
          ...syncInput(),
          homeEnvironmentId: otherEnvironmentId,
          suiteId: other.suiteId,
          threadIds: [],
        }),
        {
          need: [],
          changed: [],
          memoryStamp: null,
          memoryRefusals: true,
          memoryOrigins: true,
          wikiStamp: null,
          kanbanRevision: null,
          settledThreadIds: [],
        },
      );
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name }) => name),
        ["their.md"],
      );
    }),
  ),
);

it.effect("the memory tools refuse until the Suite's own machine shares its memory", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput());
      const failures = [
        yield* Effect.flip(mirror.readMemories({ home })),
        yield* Effect.flip(mirror.writeMemory({ home, key: "goal-gate", text: "Ship" })),
        yield* Effect.flip(mirror.forgetMemory({ home, key: "goal-gate" })),
      ];
      for (const failure of failures) {
        assert.strictEqual(failure._tag, "SuiteInputError");
        if (failure._tag !== "SuiteInputError") throw new Error("expected a Suite input error");
        assert.strictEqual(failure.reason, SuiteMirror.MEMORY_NOT_SHARED);
      }
    }),
  ),
);

it.effect("a sync hands over the goal and the memory, and this copy reads them back", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const synced = yield* sync(
        mirror,
        syncInput({
          suiteGoal: "Ship 1.0",
          memory: {
            stamp: "stamp:one",
            entries: [
              {
                key: "goal-gate",
                text: "The changelog is the gate.",
                kind: "project",
                origin: "owner",
                updatedAt: "2026-01-01T00:00:00.000Z",
                updatedByThreadId: thread,
              },
              {
                key: "release",
                text: "1.0 ships on the 14th.",
                kind: "fact",
                updatedAt: "2026-01-02T00:00:00.000Z",
                updatedByThreadId: null,
              },
            ],
          },
        }),
      );

      assert.strictEqual(synced.memoryStamp, "stamp:one");
      assert.deepStrictEqual(synced.memoryChanged, []);
      assert.deepStrictEqual(yield* mirror.readMemories({ home }), {
        suite: { title: "Alpha", goal: "Ship 1.0" },
        entries: [
          {
            key: "release",
            text: "1.0 ships on the 14th.",
            kind: "fact",
            origin: "coordinator",
            updatedAt: "2026-01-02T00:00:00.000Z",
            updatedByThreadId: null,
          },
          {
            key: "goal-gate",
            text: "The changelog is the gate.",
            kind: "project",
            origin: "owner",
            updatedAt: "2026-01-01T00:00:00.000Z",
            updatedByThreadId: thread,
          },
        ],
      });
      assert.deepStrictEqual(
        (yield* mirror.readMemories({ home, query: "GATE" })).entries.map(({ key }) => key),
        ["goal-gate"],
      );
    }),
  ),
);

it.effect(
  "a member's memory write is handed over, and a pushed memory keeps a newer local edit",
  () =>
    withMirror(
      Effect.fnUntraced(function* (mirror) {
        yield* sync(
          mirror,
          syncInput({
            memory: {
              stamp: "stamp:one",
              entries: [
                {
                  key: "keep",
                  text: "Keep me.",
                  kind: "fact",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
                {
                  key: "drop",
                  text: "Drop me.",
                  kind: "fact",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
                {
                  key: "mine",
                  text: "Home's text.",
                  kind: "fact",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
              ],
            },
          }),
        );

        const written = yield* mirror.writeMemory({
          home,
          key: "MINE",
          text: "  Local text.  ",
          kind: "preference",
          threadId: thread,
        });
        assert.deepStrictEqual(written.entry, {
          key: "mine",
          text: "Local text.",
          kind: "preference",
          origin: "member",
          updatedAt: written.entry.updatedAt,
          updatedByThreadId: thread,
        });
        assert.strictEqual(written.total, 3);

        // The held call answers at once, because the home side waits on this change.
        // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- This KCode nested Effect.gen predates the rule and stays as written.
        const synced = yield* Effect.gen(function* () {
          const waiting = yield* sync(
            mirror,
            syncInput({ memory: { stamp: "stamp:one" }, waitMs: 240_000 }),
          ).pipe(Effect.forkChild);
          yield* settle;
          assert.isDefined(waiting.pollUnsafe(), "the local change ends the hold");
          return yield* Fiber.join(waiting);
        });
        const change = synced.memoryChanged?.[0];
        assert.ok(change !== undefined);
        assert.deepStrictEqual(
          synced.memoryChanged?.map(({ key, deleted, text }) => ({ key, deleted, text })),
          [{ key: "mine", deleted: false, text: "Local text." }],
        );

        // The home side applied it and acknowledges it; a push replaces clean rows and drops gone keys.
        yield* sync(
          mirror,
          syncInput({
            memory: {
              stamp: "stamp:two",
              acks: [{ key: "mine", localSeq: change.localSeq }],
              entries: [
                {
                  key: "keep",
                  text: "Keep me.",
                  kind: "fact",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
                {
                  key: "mine",
                  text: "Local text.",
                  kind: "preference",
                  updatedAt: change.updatedAt,
                  updatedByThreadId: thread,
                },
                {
                  key: "fresh",
                  text: "New at home.",
                  kind: "fact",
                  updatedAt: "2026-01-03T00:00:00.000Z",
                  updatedByThreadId: null,
                },
              ],
            },
          }),
        );
        const afterAck = yield* mirror.readMemories({ home });
        assert.deepStrictEqual(afterAck.entries.map(({ key }) => key).sort(), [
          "fresh",
          "keep",
          "mine",
        ]);
        assert.strictEqual(afterAck.entries.find(({ key }) => key === "mine")?.text, "Local text.");

        // A local edit made after the home side's copy is not overwritten by a pushed entry.
        yield* mirror.writeMemory({ home, key: "keep", text: "Mine now.", threadId: thread });
        yield* sync(
          mirror,
          syncInput({
            memory: {
              stamp: "stamp:three",
              entries: [
                {
                  key: "keep",
                  text: "Home's text.",
                  kind: "fact",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
                {
                  key: "mine",
                  text: "Local text.",
                  kind: "preference",
                  updatedAt: change.updatedAt,
                  updatedByThreadId: thread,
                },
              ],
            },
          }),
        );
        const kept = yield* mirror.readMemories({ home });
        assert.strictEqual(kept.entries.find(({ key }) => key === "keep")?.text, "Mine now.");
        assert.deepStrictEqual(
          kept.entries.map(({ key }) => key),
          ["mine", "keep"],
        );
      }),
    ),
);

it.effect("a member's write to the user's own entry waits here as a proposal", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          memory: {
            stamp: "stamp:one",
            entries: [
              {
                key: "merge-policy",
                text: "Never merge on Fridays.",
                kind: "preference",
                origin: "owner",
                updatedAt: "2026-01-01T00:00:00.000Z",
                updatedByThreadId: null,
              },
            ],
          },
        }),
      );

      const written = yield* mirror.writeMemory({
        home,
        key: "merge-policy",
        text: "Merge any day.",
        kind: "preference",
        threadId: thread,
      });
      assert.deepStrictEqual(written.entry, {
        key: "merge-policy-proposal",
        text: "Merge any day.",
        kind: "fact",
        origin: "member",
        updatedAt: written.entry.updatedAt,
        updatedByThreadId: thread,
      });
      assert.strictEqual(written.total, 2);

      const kept = yield* mirror.readMemories({ home });
      assert.deepStrictEqual(
        kept.entries
          .map(({ key, text, origin }) => ({ key, text, origin }))
          .sort((left, right) => left.key.localeCompare(right.key)),
        [
          { key: "merge-policy", text: "Never merge on Fridays.", origin: "owner" },
          { key: "merge-policy-proposal", text: "Merge any day.", origin: "member" },
        ],
        "the user's entry is untouched and the change waits beside it",
      );

      const refused = yield* mirror
        .forgetMemory({ home, key: "merge-policy", threadId: thread })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "SuiteInputError");
      assert.strictEqual(
        refused._tag === "SuiteInputError" ? refused.reason : "",
        '"merge-policy" is the user\'s decision, so a thread cannot forget it. Propose the change instead: write the reason under the key merge-policy-proposal.',
      );
      assert.deepStrictEqual(
        (yield* mirror.readMemories({ home })).entries
          .map(({ key }) => key)
          .sort((left, right) => left.localeCompare(right)),
        ["merge-policy", "merge-policy-proposal"],
        "a refused forget removes nothing",
      );
    }),
  ),
);

it.effect("a member's forget leaves a tombstone until the home side acknowledges it", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(
        mirror,
        syncInput({
          memory: {
            stamp: "stamp:one",
            entries: [
              {
                key: "goal-gate",
                text: "The changelog is the gate.",
                kind: "project",
                updatedAt: "2026-01-01T00:00:00.000Z",
                updatedByThreadId: null,
              },
            ],
          },
        }),
      );

      assert.deepStrictEqual(yield* mirror.forgetMemory({ home, key: "goal-gate" }), {
        removed: true,
        total: 0,
      });
      assert.deepStrictEqual(yield* mirror.readMemories({ home }), {
        suite: { title: "Alpha", goal: "" },
        entries: [],
      });

      const synced = yield* sync(mirror, syncInput({ memory: { stamp: "stamp:one" } }));
      const change = synced.memoryChanged?.[0];
      assert.ok(change !== undefined);
      assert.isTrue(change.deleted);

      // An acknowledgement with an older local change does not clear the tombstone.
      yield* sync(
        mirror,
        syncInput({
          memory: {
            stamp: "stamp:two",
            acks: [{ key: "goal-gate", localSeq: change.localSeq - 1 }],
            entries: [],
          },
        }),
      );
      assert.deepStrictEqual(
        (yield* sync(mirror, syncInput({ memory: { stamp: "stamp:two" } }))).memoryChanged?.map(
          ({ key }) => key,
        ),
        ["goal-gate"],
      );

      yield* sync(
        mirror,
        syncInput({
          memory: {
            stamp: "stamp:three",
            acks: [{ key: "goal-gate", localSeq: change.localSeq }],
            entries: [],
          },
        }),
      );
      assert.deepStrictEqual(yield* mirror.readMemories({ home }), {
        suite: { title: "Alpha", goal: "" },
        entries: [],
      });
      assert.deepStrictEqual(
        (yield* sync(mirror, syncInput({ memory: { stamp: "stamp:three" } }))).memoryChanged,
        [],
      );
      assert.deepStrictEqual(yield* mirror.forgetMemory({ home, key: "goal-gate" }), {
        removed: false,
        total: 0,
      });
    }),
  ),
);

it.effect("a dirty memory row never ends the hold of an older Suite's machine", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput({ memory: { stamp: "stamp:one", entries: [] } }));
      yield* mirror.writeMemory({ home, key: "goal-gate", text: "Ship" });

      const waiting = yield* sync(mirror, syncInput({ waitMs: 30_000 })).pipe(Effect.forkChild);
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "nothing the older home can take ends the hold");

      // A member can still write memory here, and that alone must not end the older home's hold.
      yield* mirror.writeMemory({ home, key: "goal-release", text: "1.0 ships on the 14th." });
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "a memory change alone does not wake an older home");

      yield* TestClock.adjust("31 seconds");

      assert.deepStrictEqual(yield* Fiber.join(waiting), {
        need: [],
        changed: [],
        memoryStamp: "stamp:one",
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        kanbanRevision: null,
        settledThreadIds: [],
      });
    }),
  ),
);

it.effect("a sync carrying a new memory stamp answers at once", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput({ memory: { stamp: "stamp:one", entries: [] } }));

      const waiting = yield* sync(
        mirror,
        syncInput({ memory: { stamp: "stamp:two", entries: [] }, waitMs: 240_000 }),
      ).pipe(Effect.forkChild);
      yield* settle;
      assert.isDefined(waiting.pollUnsafe(), "the new memory is not held back");
      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result.memoryStamp, "stamp:two");
    }),
  ),
);

const sentWikiSnapshot: SuiteMirror.SuiteSyncWikiSnapshot = {
  enabled: true,
  compiledThrough: "2026-02-01T00:00:00.000Z",
  pendingClaims: 1,
  openConflicts: 0,
  categories: [
    { category: "decisions", count: 1 },
    { category: "overview", count: 1 },
  ],
  pages: [
    {
      pageId: "standing-orders",
      slug: "standing-orders",
      title: "Standing orders",
      category: "overview",
      summary: "Every owner decision, verbatim.",
      revision: 0,
      updatedAt: "2026-01-15T00:00:00.000Z",
      sourceCount: 1,
      generated: true,
      body: "# Standing orders\n\n- Never merge on Fridays.",
      compiledThrough: "",
      updatedBy: "server",
      citations: [],
      linksTo: [],
      linkedFrom: [],
    },
    {
      pageId: "page-merge",
      slug: "merge-policy",
      title: "Merge policy",
      category: "decisions",
      summary: "When merging is allowed.",
      revision: 2,
      updatedAt: "2026-02-01T00:00:00.000Z",
      sourceCount: 1,
      generated: false,
      body: "Never merge on Fridays. [^s1]",
      compiledThrough: "2026-02-01T00:00:00.000Z",
      updatedBy: "seed",
      citations: [
        {
          marker: "s1",
          claimId: "claim-merge-1",
          sourceKind: "memory",
          sourceRef: "merge-day",
          sourceVersion: "v1",
          sourceOrigin: "owner",
          sourceAt: "2026-01-15T00:00:00.000Z",
          unit: null,
          quote: "Never merge on Fridays.",
          text: "Never merge on Fridays.",
          quoteState: "valid",
        },
      ],
      linksTo: [],
      linkedFrom: [],
    },
  ],
  omittedPages: 0,
};

it.effect("a sync stores a wiki snapshot and answers its stamp", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const noCopy = yield* sync(mirror, syncInput());
      assert.strictEqual(noCopy.wikiStamp, null, "no copy answers a null wiki stamp");
      assert.deepStrictEqual(yield* mirror.readWiki(home), Option.none());

      const synced = yield* sync(
        mirror,
        syncInput({ wiki: { stamp: "wiki:one", snapshot: sentWikiSnapshot } }),
      );
      assert.strictEqual(synced.wikiStamp, "wiki:one");
      assert.deepStrictEqual(yield* mirror.readWiki(home), Option.some(sentWikiSnapshot));

      const again = yield* sync(mirror, syncInput({ wiki: { stamp: "wiki:one" } }));
      assert.strictEqual(again.wikiStamp, "wiki:one", "the stored stamp is answered back");
    }),
  ),
);

it.effect("a sync whose wiki stamp this copy does not hold answers without holding", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput({ wiki: { stamp: "wiki:one", snapshot: sentWikiSnapshot } }));

      const waiting = yield* sync(
        mirror,
        syncInput({ wiki: { stamp: "wiki:two" }, waitMs: 240_000 }),
      ).pipe(Effect.forkChild);
      yield* settle;
      assert.isDefined(waiting.pollUnsafe(), "the missing snapshot is not held back");
      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result.wikiStamp, "wiki:one", "the stamp held here is the answer");
    }),
  ),
);

it.effect("a fresh SuiteMirror instance holds no wiki copy", () => {
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === thread
          ? ({
              id: threadId,
              deletedAt: null,
              projectId: ProjectId.make("project:one"),
            } as never)
          : null,
      ),
  });
  const layers = () => {
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    return Layer.mergeAll(
      database,
      SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService)),
      NodeServices.layer,
    );
  };
  return Effect.gen(function* () {
    const first = yield* Effect.gen(function* () {
      yield* runMigrations();
      const mirror = yield* SuiteMirror.SuiteMirror;
      yield* mirror.sync(
        syncInput({ wiki: { stamp: "wiki:one", snapshot: sentWikiSnapshot } }),
        linkSessionId,
      );
      return yield* mirror.readWiki(home);
    }).pipe(Effect.provide(layers()));
    assert.deepStrictEqual(first, Option.some(sentWikiSnapshot));

    const second = yield* Effect.gen(function* () {
      yield* runMigrations();
      const mirror = yield* SuiteMirror.SuiteMirror;
      const copy = yield* mirror.readWiki(home);
      const answered = yield* mirror.sync(
        syncInput({ wiki: { stamp: "wiki:one" } }),
        linkSessionId,
      );
      return { copy, stamp: answered.wikiStamp };
    }).pipe(Effect.provide(layers()));
    assert.deepStrictEqual(second.copy, Option.none(), "a restart loses the in-memory copy");
    assert.strictEqual(second.stamp, null, "a restart answers a null wiki stamp");
  });
});

it.effect("dropping the mirror drops its wiki copy", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* sync(mirror, syncInput({ wiki: { stamp: "wiki:one", snapshot: sentWikiSnapshot } }));
      assert.deepStrictEqual(yield* mirror.readWiki(home), Option.some(sentWikiSnapshot));

      yield* sync(mirror, syncInput({ threadIds: [] }));
      assert.deepStrictEqual(
        yield* mirror.readWiki(home),
        Option.none(),
        "no members left here, so no wiki copy stays",
      );
      assert.strictEqual((yield* sync(mirror, syncInput())).wikiStamp, null);
    }),
  ),
);

it.effect(
  "another link naming the same home can neither read, replace nor drop the wiki copy",
  () =>
    withMirror(
      Effect.fnUntraced(function* (mirror) {
        const otherLink = "link:two";
        const otherHome: SuiteMirror.SuiteMirrorHome = { ...home, linkSessionId: otherLink };
        const otherSnapshot: SuiteMirror.SuiteSyncWikiSnapshot = {
          enabled: false,
          compiledThrough: null,
          pendingClaims: 0,
          openConflicts: 0,
          categories: [],
          pages: [],
          omittedPages: 0,
        };
        yield* sync(mirror, syncInput({ wiki: { stamp: "wiki:one", snapshot: sentWikiSnapshot } }));
        assert.deepStrictEqual(yield* mirror.readWiki(home), Option.some(sentWikiSnapshot));
        assert.deepStrictEqual(
          yield* mirror.readWiki(otherHome),
          Option.none(),
          "the second link reads none of the first link's copy",
        );

        const replaced = yield* sync(
          mirror,
          syncInput({ wiki: { stamp: "wiki:evil", snapshot: otherSnapshot } }),
          otherLink,
        );
        assert.strictEqual(replaced.wikiStamp, "wiki:evil");
        assert.deepStrictEqual(
          yield* mirror.readWiki(home),
          Option.some(sentWikiSnapshot),
          "the second link's snapshot does not replace the first link's copy",
        );
        assert.deepStrictEqual(yield* mirror.readWiki(otherHome), Option.some(otherSnapshot));

        yield* sync(mirror, syncInput({ threadIds: [] }), otherLink);
        assert.deepStrictEqual(yield* mirror.readWiki(otherHome), Option.none());
        assert.deepStrictEqual(
          yield* mirror.readWiki(home),
          Option.some(sentWikiSnapshot),
          "the second link dropping its members does not drop the first link's copy",
        );
      }),
    ),
);

it.effect(
  "a sync with no member threads here answers the stamp it was sent and keeps no copy",
  () =>
    withMirror(
      Effect.fnUntraced(function* (mirror) {
        const synced = yield* sync(
          mirror,
          syncInput({ threadIds: [], wiki: { stamp: "wiki:one" } }),
        );
        assert.strictEqual(synced.wikiStamp, "wiki:one", "the sent stamp counts as current");
        assert.deepStrictEqual(yield* mirror.readWiki(home), Option.none());

        const ghost = yield* sync(
          mirror,
          syncInput({
            threadIds: [ThreadId.make("thread:ghost")],
            wiki: { stamp: "wiki:two" },
          }),
        );
        assert.strictEqual(ghost.wikiStamp, "wiki:two");
        assert.deepStrictEqual(yield* mirror.readWiki(home), Option.none());
      }),
    ),
);

it.effect("a sync with no member threads here does not return early for the wiki", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const waiting = yield* sync(
        mirror,
        syncInput({ threadIds: [], wiki: { stamp: "wiki:one" }, waitMs: 240_000 }),
      ).pipe(Effect.forkChild);
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "the sent stamp is held like a copy's stamp");

      yield* TestClock.adjust("241 seconds");
      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result.wikiStamp, "wiki:one");
    }),
  ),
);

it.effect("a machine with members but no wiki copy answers null for the stamp it was sent", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const synced = yield* sync(mirror, syncInput({ wiki: { stamp: "wiki:one" } }));
      assert.strictEqual(synced.wikiStamp, null, "a lost copy still asks for the snapshot");
      assert.deepStrictEqual(yield* mirror.readWiki(home), Option.none());
    }),
  ),
);

const kanbanCard = (overrides: Partial<KanbanSyncCard> = {}): KanbanSyncCard => ({
  id: "card-1",
  cardKey: "PK-001",
  seq: 1,
  title: "Home card",
  description: "From home",
  status: "todo",
  position: 0,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  artifacts: [],
  commentCount: 0,
  comments: [],
  ...overrides,
});

const shareKanban = (
  mirror: SuiteMirror.SuiteMirrorShape,
  revision: number,
  cards: ReadonlyArray<KanbanSyncCard>,
  link = linkSessionId,
) =>
  sync(
    mirror,
    syncInput({
      kanban: { revision, prefix: "PK", snapshot: { cards: [...cards], omittedCards: 0 } },
    }),
    link,
  );

const pendingKanbanCreate = (
  mirror: SuiteMirror.SuiteMirrorShape,
  forHome: SuiteMirror.SuiteMirrorHome,
  suffix: string,
) =>
  Effect.gen(function* () {
    const fiber = yield* mirror.kanban
      .upsert({
        home: forHome,
        threadId: thread,
        id: `00000000-0000-4000-8000-${suffix}`,
        title: "Pending card",
      })
      .pipe(Effect.forkChild);
    yield* settle;
    yield* settle;
    yield* settle;
    yield* TestClock.adjust("3 seconds");
    return yield* Fiber.join(fiber);
  });

const refusalReason = (failure: { readonly _tag: string }): string =>
  failure._tag === "SuiteInputError"
    ? ((failure as unknown as { readonly reason: string }).reason ?? "")
    : "";

it.effect("an older home syncs artifacts here while every Kanban tool refuses as unsupported", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const synced = yield* sync(
        mirror,
        syncInput({
          artifacts: [{ name: "plan.md", revision: 1 }],
          contents: [
            {
              name: "plan.md",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }),
      );
      assert.strictEqual(synced.kanbanRevision, null);
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name }) => name),
        ["plan.md"],
        "artifacts still sync from an older home",
      );

      const failures = [
        yield* Effect.flip(mirror.kanban.list({ home, threadId: thread, limit: 50, offset: 0 })),
        yield* Effect.flip(
          mirror.kanban.read({
            home,
            threadId: thread,
            card: "PK-001",
            commentLimit: 50,
            commentOffset: 0,
          }),
        ),
        yield* Effect.flip(mirror.kanban.upsert({ home, threadId: thread, title: "Nope" })),
        yield* Effect.flip(
          mirror.kanban.comment({ home, threadId: thread, card: "PK-001", body: "Nope" }),
        ),
        yield* Effect.flip(
          mirror.kanban.link({
            home,
            threadId: thread,
            card: "PK-001",
            artifact: "plan.md",
            linked: true,
          }),
        ),
      ];
      for (const failure of failures) {
        assert.strictEqual(failure._tag, "SuiteInputError");
        assert.include(refusalReason(failure), "not supported by home build");
      }
      const offered = yield* sync(mirror, syncInput({ kanban: { revision: 0, prefix: "PK" } }));
      assert.deepStrictEqual(offered.kanbanOps, [], "nothing was queued while unsupported");

      yield* shareKanban(mirror, 1, [kanbanCard()]);
      assert.isTrue(yield* mirror.kanban.shared(home), "a newer home shares the board");
      assert.strictEqual(
        (yield* mirror.kanban.list({ home, threadId: thread, limit: 50, offset: 0 })).total,
        1,
      );

      const waiting = yield* sync(mirror, syncInput({ waitMs: 30_000 })).pipe(Effect.forkChild);
      yield* settle;
      yield* settle;
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "the older home's call holds");
      const flipped = yield* Effect.flip(
        mirror.kanban.list({ home, threadId: thread, limit: 50, offset: 0 }),
      );
      assert.include(refusalReason(flipped), "not supported by home build");
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual((yield* Fiber.join(waiting)).kanbanRevision, null);
    }),
  ),
);

it.effect("another link session sees none of this link's board, pending ops or snapshot", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const homeA: SuiteMirror.SuiteMirrorHome = { ...home, linkSessionId: "link:a" };
      const homeB: SuiteMirror.SuiteMirrorHome = { ...home, linkSessionId: "link:b" };
      yield* shareKanban(mirror, 1, [kanbanCard()], "link:a");
      const pending = yield* pendingKanbanCreate(mirror, homeA, "0000000000a1");
      assert.isTrue(pending.pending);
      assert.strictEqual(pending.cardKey, null);

      const seenByB = yield* sync(
        mirror,
        syncInput({ kanban: { revision: 0, prefix: "PK" } }),
        "link:b",
      );
      assert.strictEqual(seenByB.kanbanRevision, null);
      assert.deepStrictEqual(seenByB.kanbanOps, [], "link B offers none of link A's ops");
      assert.isFalse(
        yield* mirror.kanban.shared(homeB),
        "link B's board has no snapshot yet, so it is not shared",
      );
      const refusedB = yield* Effect.flip(
        mirror.kanban.list({ home: homeB, threadId: thread, limit: 50, offset: 0 }),
      );
      assert.include(refusalReason(refusedB), "not supported by home build");

      yield* shareKanban(
        mirror,
        9,
        [kanbanCard({ id: "card-b", cardKey: "PK-009", seq: 9, title: "B card" })],
        "link:b",
      );
      const readA = yield* mirror.kanban.read({
        home: homeA,
        threadId: thread,
        card: "PK-001",
        commentLimit: 50,
        commentOffset: 0,
      });
      assert.strictEqual(readA.title, "Home card", "link B's snapshot left link A's copy");
      const offeredA = yield* sync(
        mirror,
        syncInput({ kanban: { revision: 1, prefix: "PK" } }),
        "link:a",
      );
      assert.strictEqual(offeredA.kanbanRevision, 1);
      assert.strictEqual(offeredA.kanbanOps?.length, 1, "link A's pending op is untouched");
      assert.strictEqual(offeredA.kanbanOps?.[0]?.kind, "card.create");
      assert.strictEqual(
        (yield* mirror.kanban.read({
          home: homeB,
          threadId: thread,
          card: "PK-009",
          commentLimit: 50,
          commentOffset: 0,
        })).title,
        "B card",
      );
    }),
  ),
);

it.effect("a Kanban snapshot's freshness is its revision alone", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* shareKanban(mirror, 5, [kanbanCard({ title: "Revision five" })]);
      yield* shareKanban(mirror, 3, [
        kanbanCard({ title: "Stale", updatedAt: "2027-01-01T00:00:00.000Z" }),
      ]);
      assert.strictEqual(
        (yield* mirror.kanban.read({
          home,
          threadId: thread,
          card: "PK-001",
          commentLimit: 50,
          commentOffset: 0,
        })).title,
        "Revision five",
        "an older revision is ignored even with a newer timestamp",
      );
      const offered = yield* sync(mirror, syncInput({ kanban: { revision: 5, prefix: "PK" } }));
      assert.strictEqual(offered.kanbanRevision, 5);

      yield* shareKanban(mirror, 5, [kanbanCard({ title: "Revision five again" })]);
      assert.strictEqual(
        (yield* mirror.kanban.read({
          home,
          threadId: thread,
          card: "PK-001",
          commentLimit: 50,
          commentOffset: 0,
        })).title,
        "Revision five again",
        "an equal revision replaces the copy",
      );
      yield* shareKanban(mirror, 6, [kanbanCard({ title: "Revision six" })]);
      assert.strictEqual(
        (yield* mirror.kanban.read({
          home,
          threadId: thread,
          card: "PK-001",
          commentLimit: 50,
          commentOffset: 0,
        })).title,
        "Revision six",
      );
    }),
  ),
);

it.effect("a sync with no members left clears the Kanban board copy and outbox", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* shareKanban(mirror, 1, [kanbanCard()]);
      const pending = yield* pendingKanbanCreate(mirror, home, "0000000000c1");
      assert.isTrue(pending.pending);

      const cleared = yield* sync(
        mirror,
        syncInput({ threadIds: [], kanban: { revision: 1, prefix: "PK" } }),
      );
      assert.strictEqual(cleared.kanbanRevision, 1, "the sent revision counts as held");

      const refused = yield* Effect.flip(
        mirror.kanban.list({ home, threadId: thread, limit: 50, offset: 0 }),
      );
      assert.include(refusalReason(refused), "not supported by home build");

      const offered = yield* sync(mirror, syncInput({ kanban: { revision: 1, prefix: "PK" } }));
      assert.deepStrictEqual(offered.kanbanOps, [], "the pending op went with the copy");
    }),
  ),
);

it.effect("a corrupt queued Kanban change is failed and skipped while artifacts still sync", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror, sql) {
      yield* shareKanban(mirror, 1, [kanbanCard()]);
      const pending = yield* pendingKanbanCreate(mirror, home, "0000000000d1");
      assert.isTrue(pending.pending);
      const corruptOpId = "00000000-0000-4000-8000-0000000000d2";
      yield* sql`
        INSERT INTO suite_kanban_outbox (
          op_id, home_environment_id, suite_id, link_session_id, kind, card_id, thread_id,
          payload_json, created_at
        ) VALUES (
          ${corruptOpId}, ${homeEnvironmentId}, ${suiteId}, ${linkSessionId}, 'card.create',
          ${"00000000-0000-4000-8000-0000000000d3"}, ${thread}, '{not json',
          '1960-01-01T00:00:00.000Z'
        )
      `;
      yield* mirror.write({ home, name: "plan.md", content: "# Plan", threadId: thread });

      const synced = yield* sync(mirror, syncInput({ kanban: { revision: 1, prefix: "PK" } }));
      assert.deepStrictEqual(
        synced.changed.map(({ name }) => name),
        ["plan.md"],
        "the artifact change in the same call still syncs",
      );
      assert.strictEqual(
        synced.kanbanOps?.length,
        1,
        "the valid op after the corrupt row is offered",
      );
      assert.strictEqual(synced.kanbanOps?.[0]?.cardId, pending.id);

      const rows = yield* sql<{ readonly state: string; readonly lastError: string | null }>`
        SELECT state, last_error AS "lastError" FROM suite_kanban_outbox WHERE op_id = ${corruptOpId}
      `;
      assert.strictEqual(rows[0]?.state, "failed");
      assert.strictEqual(rows[0]?.lastError, "This queued Kanban change could not be read.");
    }),
  ),
);

it.effect("a card link waits until its dirty Artifact has been acknowledged", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* shareKanban(mirror, 1, [kanbanCard()]);
      yield* mirror.write({ home, name: "new.md", content: "# New", threadId: thread });
      const linkFiber = yield* mirror.kanban
        .link({ home, threadId: thread, card: "PK-001", artifact: "new.md", linked: true })
        .pipe(Effect.forkChild);
      yield* settle;
      yield* settle;
      yield* settle;
      yield* TestClock.adjust("3 seconds");
      assert.isTrue((yield* Fiber.join(linkFiber)).pending);

      const first = yield* sync(mirror, syncInput({ kanban: { revision: 1, prefix: "PK" } }));
      assert.deepStrictEqual(
        first.changed.map(({ name }) => name),
        ["new.md"],
      );
      assert.deepStrictEqual(
        first.kanbanOps,
        [],
        "the link is not offered while its artifact is still dirty here",
      );
      const sent = first.changed[0];
      assert.ok(sent !== undefined);

      const second = yield* sync(
        mirror,
        syncInput({
          kanban: { revision: 1, prefix: "PK" },
          acks: [{ name: "new.md", revision: 1, localSeq: sent.localSeq }],
        }),
      );
      assert.deepStrictEqual(second.changed, [], "the artifact change was acknowledged");
      assert.strictEqual(second.kanbanOps?.length, 1, "the link is offered on a later call");
      assert.strictEqual(second.kanbanOps?.[0]?.kind, "artifact.link");
      assert.strictEqual(second.kanbanOps?.[0]?.artifact, "new.md");
    }),
  ),
);

it.effect("a held sync call ends when a Kanban op is enqueued here", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* shareKanban(mirror, 1, [kanbanCard()]);
      const waiting = yield* sync(
        mirror,
        syncInput({ kanban: { revision: 1, prefix: "PK" }, waitMs: 240_000 }),
      ).pipe(Effect.forkChild);
      yield* settle;
      yield* settle;
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "the call holds while nothing changes");

      const upsertFiber = yield* mirror.kanban
        .upsert({ home, threadId: thread, title: "Wake card" })
        .pipe(Effect.forkChild);
      yield* settle;
      yield* settle;
      yield* settle;
      yield* settle;
      yield* settle;
      assert.isDefined(waiting.pollUnsafe(), "the enqueue ended the hold");

      const result = yield* Fiber.join(waiting);
      assert.strictEqual(result.kanbanOps?.length, 1);
      assert.strictEqual(result.kanbanOps?.[0]?.kind, "card.create");

      yield* TestClock.adjust("3 seconds");
      assert.isTrue((yield* Fiber.join(upsertFiber)).pending);
    }),
  ),
);

it.effect("a Kanban enqueue does not wake an older home's held call", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      const homeB: SuiteMirror.SuiteMirrorHome = {
        ...home,
        suiteId: SuiteId.make("suite:beta"),
        linkSessionId: "link:b",
      };
      yield* shareKanban(mirror, 1, [kanbanCard()]);
      yield* sync(
        mirror,
        syncInput({
          suiteId: homeB.suiteId,
          kanban: {
            revision: 1,
            prefix: "PK",
            snapshot: { cards: [kanbanCard()], omittedCards: 0 },
          },
        }),
        "link:b",
      );

      const waiting = yield* sync(mirror, syncInput({ waitMs: 30_000 })).pipe(Effect.forkChild);
      yield* settle;
      yield* settle;
      yield* settle;
      assert.isUndefined(waiting.pollUnsafe(), "the older home's call holds");

      const pendingFiber = yield* pendingKanbanCreate(mirror, homeB, "0000000000e1").pipe(
        Effect.forkChild,
      );
      yield* settle;
      yield* settle;
      yield* settle;
      yield* settle;
      yield* settle;
      assert.isUndefined(
        waiting.pollUnsafe(),
        "a Kanban enqueue here does not wake a call that carried no kanban",
      );

      yield* TestClock.adjust("31 seconds");
      assert.strictEqual((yield* Fiber.join(waiting)).kanbanRevision, null);
      assert.isTrue((yield* Fiber.join(pendingFiber)).pending);
    }),
  ),
);

it.effect("a failed thread lookup does not clear the Kanban copy or outbox", () => {
  let failNextLookup = false;
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId: ThreadId) =>
      Effect.suspend(() => {
        if (failNextLookup) {
          failNextLookup = false;
          return Effect.die(new Error("thread lookup down")) as never;
        }
        return Effect.succeed(
          threadId === thread
            ? ({
                id: threadId,
                deletedAt: null,
                projectId: ProjectId.make("project:one"),
              } as never)
            : null,
        );
      }),
  });
  const layers = () => {
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    return Layer.mergeAll(
      database,
      SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService)),
      NodeServices.layer,
    );
  };
  return Effect.gen(function* () {
    yield* runMigrations();
    const mirror = yield* SuiteMirror.SuiteMirror;
    yield* shareKanban(mirror, 1, [kanbanCard()]);
    const pending = yield* pendingKanbanCreate(mirror, home, "0000000000f1");
    assert.isTrue(pending.pending);

    failNextLookup = true;
    const during = yield* sync(mirror, syncInput({ kanban: { revision: 99, prefix: "PK" } }));
    assert.strictEqual(
      during.kanbanRevision,
      1,
      "the board revision is answered, not the sent one: the copy was kept",
    );
    assert.strictEqual(during.kanbanOps?.length, 1, "the pending op is offered again");
    assert.isTrue(yield* mirror.kanban.shared(home), "the board is still shared");
    assert.strictEqual(
      (yield* mirror.kanban.read({
        home,
        threadId: thread,
        card: "PK-001",
        commentLimit: 50,
        commentOffset: 0,
      })).title,
      "Home card",
    );

    const after = yield* sync(mirror, syncInput({ kanban: { revision: 1, prefix: "PK" } }));
    assert.strictEqual(after.kanbanOps?.length, 1, "the op survives until it is answered");
  }).pipe(Effect.provide(layers()));
});

it.effect("a client id that is not a UUID is refused before anything is queued", () =>
  withMirror(
    Effect.fnUntraced(function* (mirror) {
      yield* shareKanban(mirror, 1, [kanbanCard()]);

      const badUpsert = yield* Effect.flip(
        mirror.kanban.upsert({ home, threadId: thread, id: "not-a-uuid", title: "Nope" }),
      );
      assert.strictEqual(badUpsert._tag, "SuiteInputError");
      assert.strictEqual(refusalReason(badUpsert), "A client id needs to be a UUID.");

      const badComment = yield* Effect.flip(
        mirror.kanban.comment({
          home,
          threadId: thread,
          card: "PK-001",
          body: "Nope",
          id: "PK-001",
        }),
      );
      assert.strictEqual(badComment._tag, "SuiteInputError");
      assert.strictEqual(refusalReason(badComment), "A client id needs to be a UUID.");

      const offered = yield* sync(mirror, syncInput({ kanban: { revision: 1, prefix: "PK" } }));
      assert.deepStrictEqual(offered.kanbanOps, [], "nothing was queued");
    }),
  ),
);
