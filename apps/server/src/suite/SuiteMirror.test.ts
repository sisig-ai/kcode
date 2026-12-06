import { EnvironmentId, ProjectId, SUITES_PROJECT_ID, SuiteId, ThreadId } from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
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

const makeLayer = (
  threads: ReadonlyArray<ThreadId> = [thread],
  coordinatorThreads: ReadonlyArray<ThreadId> = [],
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threads.includes(threadId)
          ? ({
              id: threadId,
              deletedAt: null,
              projectId: coordinatorThreads.includes(threadId)
                ? SUITES_PROJECT_ID
                : ProjectId.make("project:one"),
            } as never)
          : null,
      ),
  });
  return Layer.mergeAll(
    database,
    SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService)),
    NodeServices.layer,
  );
};

const withMirror = <A, E>(
  body: (mirror: SuiteMirror.SuiteMirrorShape) => Effect.Effect<A, E>,
  threads?: ReadonlyArray<ThreadId>,
  coordinatorThreads?: ReadonlyArray<ThreadId>,
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const mirror = yield* SuiteMirror.SuiteMirror;
    return yield* body(mirror);
  }).pipe(Effect.provide(makeLayer(threads, coordinatorThreads)));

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
      assert.deepStrictEqual(acknowledged, { need: [], changed: [] });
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
      assert.deepStrictEqual(yield* sync(mirror, syncInput()), { need: [], changed: [] });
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
      assert.deepStrictEqual(yield* sync(mirror, syncInput()), { need: [], changed: [] });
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

      assert.deepStrictEqual(yield* Fiber.join(waiting), { need: [], changed: [] });
    }),
  ),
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
        },
      );
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name }) => name),
        ["their.md"],
      );
    }),
  ),
);
