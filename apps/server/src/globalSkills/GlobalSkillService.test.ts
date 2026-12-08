import { runMigrations } from "../persistence/Migrations.ts";
import {
  EnvironmentId,
  type GlobalSkillCreateInput,
  ThreadId as ThreadIdSchema,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GlobalSkillService from "./GlobalSkillService.ts";

const machineLayer = (environmentId: string) =>
  GlobalSkillService.layer.pipe(
    Layer.provide(
      Layer.provideMerge(
        Layer.effectDiscard(runMigrations()),
        NodeSqliteClient.layer({ filename: ":memory:" }),
      ),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(environmentId)),
      }),
    ),
  );

const makeMachine = (environmentId: string) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(machineLayer(environmentId));
    return Context.get(context, GlobalSkillService.GlobalSkillService);
  });

const baseInput = (overrides: Partial<GlobalSkillCreateInput> = {}): GlobalSkillCreateInput => ({
  slug: "deploy-check",
  name: "Deploy check",
  description: "Checks before deploying.",
  content: "# Steps\n1. Run tests.",
  ...overrides,
});

const record = (overrides: Partial<GlobalSkillService.GlobalSkillRecord> = {}) =>
  ({
    slug: "alpha",
    name: "Alpha",
    description: "",
    content: "A",
    enabled: true,
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdByThreadId: null,
    updatedByThreadId: null,
    sourceEnvironmentId: EnvironmentId.make("environment-a"),
    deletedAt: null,
    ...overrides,
  }) satisfies GlobalSkillService.GlobalSkillRecord;

it.effect("creates, reads and lists skills filtered by a case-insensitive query", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    const created = yield* service.create(baseInput({ slug: "deploy-check" }));
    yield* service.create(
      baseInput({ slug: "release-notes", name: "Release notes", description: "Write them." }),
    );

    assert.strictEqual(created.slug, "deploy-check");
    assert.strictEqual(created.revision, 1);
    assert.strictEqual(created.enabled, true);
    assert.strictEqual(created.useCount, 0);
    assert.strictEqual(created.lastUsedAt, null);
    assert.strictEqual(created.sourceEnvironmentId, "environment-a");

    assert.strictEqual((yield* service.get("deploy-check")).name, "Deploy check");
    assert.deepStrictEqual(
      (yield* service.list()).map((skill) => skill.slug),
      ["deploy-check", "release-notes"],
    );
    assert.deepStrictEqual(
      (yield* service.list({ query: "RELEASE" })).map((skill) => skill.slug),
      ["release-notes"],
    );
    assert.deepStrictEqual(
      (yield* service.list({ query: "before deploying" })).map((skill) => skill.slug),
      ["deploy-check"],
    );
  }).pipe(Effect.scoped),
);

it.effect("refuses a duplicate slug and updates only the given fields", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    yield* service.create(baseInput());
    const duplicate = yield* service.create(baseInput()).pipe(Effect.flip);
    assert.strictEqual(duplicate.code, "already_exists");

    const updated = yield* service.update({
      slug: "deploy-check",
      name: "Deploy checklist",
      expectedRevision: 1,
    });
    assert.strictEqual(updated.name, "Deploy checklist");
    assert.strictEqual(updated.description, "Checks before deploying.");
    assert.strictEqual(updated.revision, 2);
  }).pipe(Effect.scoped),
);

it.effect("refuses an update whose expected revision is stale", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    yield* service.create(baseInput());
    yield* service.update({ slug: "deploy-check", name: "Second" });
    const conflict = yield* service
      .update({ slug: "deploy-check", name: "Third", expectedRevision: 1 })
      .pipe(Effect.flip);
    assert.strictEqual(conflict.code, "revision_conflict");
    assert.include(conflict.message, "now revision 2");
  }).pipe(Effect.scoped),
);

it.effect("deletes to a tombstone and creates the slug again at a higher revision", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    yield* service.create(baseInput());
    const removed = yield* service.remove({ slug: "deploy-check" });
    assert.deepStrictEqual(removed, { slug: "deploy-check", deleted: true });
    assert.deepStrictEqual(yield* service.list(), []);

    const tombstone = (yield* service.snapshot()).skills[0]!;
    assert.strictEqual(tombstone.deletedAt !== null, true);
    assert.strictEqual(tombstone.name, "");
    assert.strictEqual(tombstone.content, "");
    assert.strictEqual(tombstone.revision, 2);

    const again = yield* service.create(baseInput({ name: "Back again" }));
    assert.strictEqual(again.name, "Back again");
    assert.strictEqual(again.revision, 3);
    assert.deepStrictEqual(
      (yield* service.list()).map((skill) => skill.slug),
      ["deploy-check"],
    );
    assert.deepStrictEqual(yield* service.remove({ slug: "missing" }), {
      slug: "missing",
      deleted: false,
    });
  }).pipe(Effect.scoped),
);

it.effect("counts uses per machine and refuses a disabled skill", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    yield* service.create(baseInput());
    yield* service.recordUse("deploy-check");
    const counted = yield* service.recordUse("deploy-check");
    assert.strictEqual(counted.useCount, 2);
    assert.notStrictEqual(counted.lastUsedAt, null);

    yield* service.update({ slug: "deploy-check", enabled: false });
    const refused = yield* service.recordUse("deploy-check").pipe(Effect.flip);
    assert.strictEqual(refused.code, "disabled");
    assert.strictEqual(
      refused.message,
      'Global Skill "deploy-check" is disabled. Enable it in Settings → Customization first.',
    );
    assert.deepStrictEqual(
      (yield* service.list({ includeDisabled: false })).map((skill) => skill.slug),
      [],
    );
  }).pipe(Effect.scoped),
);

it.effect("emits the list again after a change", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    const subscribed = yield* Deferred.make<void>();
    const changed = yield* Deferred.make<void>();
    yield* service.subscribeList().pipe(
      Stream.runForEach(({ skills }) => {
        const waiting = skills.length === 0 ? subscribed : changed;
        return Deferred.succeed(waiting, undefined);
      }),
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);
    yield* service.create(baseInput());
    yield* Deferred.await(changed);
  }).pipe(Effect.scoped),
);

it.effect("merges the later write and never resurrects a tombstone from a stale peer", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");

    yield* service.merge({
      skills: [record({ content: "old", updatedAt: "2026-01-01T00:00:00.000Z", revision: 1 })],
      usage: [],
    });
    yield* service.merge({
      skills: [record({ content: "new", updatedAt: "2026-01-02T00:00:00.000Z", revision: 2 })],
      usage: [],
    });
    assert.strictEqual((yield* service.get("alpha")).content, "new");

    // The older copy loses in the other direction too.
    yield* service.merge({
      skills: [record({ content: "stale", updatedAt: "2026-01-01T12:00:00.000Z", revision: 3 })],
      usage: [],
    });
    assert.strictEqual((yield* service.get("alpha")).content, "new");

    yield* service.merge({
      skills: [
        record({
          content: "",
          name: "",
          revision: 3,
          updatedAt: "2026-01-03T00:00:00.000Z",
          deletedAt: "2026-01-03T00:00:00.000Z",
        }),
      ],
      usage: [],
    });
    const deleted = yield* service.get("alpha").pipe(Effect.flip);
    assert.strictEqual(deleted.code, "not_found");

    // A peer that has not seen the delete must not bring the skill back.
    yield* service.merge({
      skills: [record({ content: "stale", updatedAt: "2026-01-02T12:00:00.000Z", revision: 2 })],
      usage: [],
    });
    assert.strictEqual((yield* service.get("alpha").pipe(Effect.flip)).code, "not_found");
    const tombstone = (yield* service.snapshot()).skills.find((skill) => skill.slug === "alpha")!;
    assert.notStrictEqual(tombstone.deletedAt, null);
  }).pipe(Effect.scoped),
);

it.effect("merges in both directions to the same snapshot", () =>
  Effect.gen(function* () {
    const a = yield* makeMachine("environment-a");
    const b = yield* makeMachine("environment-b");
    const fromA = record({
      content: "from-a",
      sourceEnvironmentId: EnvironmentId.make("environment-a"),
    });
    const fromB = record({
      content: "from-b",
      sourceEnvironmentId: EnvironmentId.make("environment-b"),
    });
    yield* a.merge({ skills: [fromA], usage: [] });
    yield* b.merge({ skills: [fromB], usage: [] });

    const aSnapshot = yield* a.snapshot();
    const bSnapshot = yield* b.snapshot();
    yield* a.merge(bSnapshot);
    yield* b.merge(aSnapshot);
    const aMerged = yield* a.snapshot();
    const bMerged = yield* b.snapshot();

    assert.strictEqual(aMerged.stamp, bMerged.stamp);
    // Equal timestamps and revisions are broken by the greater environment id, so both keep b's.
    assert.strictEqual((yield* a.get("alpha")).content, "from-b");
    assert.strictEqual((yield* b.get("alpha")).content, "from-b");
  }).pipe(Effect.scoped),
);

it.effect("sums use counts across machines on read", () =>
  Effect.gen(function* () {
    const a = yield* makeMachine("environment-a");
    const b = yield* makeMachine("environment-b");
    yield* a.create(baseInput());
    yield* b.create(baseInput());
    yield* a.recordUse("deploy-check");
    yield* a.recordUse("deploy-check");
    yield* b.recordUse("deploy-check");

    yield* a.merge(yield* b.snapshot());
    assert.strictEqual((yield* a.get("deploy-check")).useCount, 3);
  }).pipe(Effect.scoped),
);

it.effect("drops invalid incoming slugs and records thread ids", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    const threadId = ThreadIdSchema.make("thread-1");
    yield* service.create({ ...baseInput(), threadId });

    yield* service.merge({
      skills: [record({ slug: "Not A Slug" as GlobalSkillService.GlobalSkillRecord["slug"] })],
      usage: [],
    });
    assert.deepStrictEqual(
      (yield* service.list()).map((skill) => skill.slug),
      ["deploy-check"],
    );
    const created = yield* service.get("deploy-check");
    assert.strictEqual(created.createdByThreadId, "thread-1");
    assert.strictEqual(created.updatedByThreadId, "thread-1");
  }).pipe(Effect.scoped),
);

it.effect("reads empty Agent Instructions until one is saved, then publishes the save", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    assert.deepStrictEqual(yield* service.agentInstructions(), {
      content: "",
      replaceGlobal: false,
      updatedAt: null,
    });
    assert.isUndefined(yield* service.agentInstructionsRecord());

    const subscribed = yield* Deferred.make<void>();
    const changed = yield* Deferred.make<void>();
    yield* service.subscribeAgentInstructions().pipe(
      Stream.runForEach((instructions) => {
        const waiting = instructions.updatedAt === null ? subscribed : changed;
        return Deferred.succeed(waiting, undefined);
      }),
      Effect.forkChild,
    );
    yield* Deferred.await(subscribed);

    const saved = yield* service.updateAgentInstructions({
      content: "# House rules",
      replaceGlobal: true,
      threadId: ThreadIdSchema.make("thread-1"),
    });
    assert.strictEqual(saved.content, "# House rules");
    assert.strictEqual(saved.replaceGlobal, true);
    assert.notStrictEqual(saved.updatedAt, null);
    yield* Deferred.await(changed);

    const stored = yield* service.agentInstructionsRecord();
    assert.strictEqual(stored?.updatedByThreadId, "thread-1");
    assert.strictEqual(stored?.sourceEnvironmentId, "environment-a");
  }).pipe(Effect.scoped),
);

it.effect("merges Agent Instructions by newness and breaks a tie by environment id", () =>
  Effect.gen(function* () {
    const service = yield* makeMachine("environment-a");
    const instructions = (overrides: Partial<GlobalSkillService.AgentInstructionsRecord> = {}) =>
      ({
        content: "from-a",
        replaceGlobal: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedByThreadId: null,
        sourceEnvironmentId: EnvironmentId.make("environment-a"),
        ...overrides,
      }) satisfies GlobalSkillService.AgentInstructionsRecord;

    assert.deepStrictEqual(yield* service.mergeAgentInstructions(instructions()), {
      changed: true,
    });
    assert.strictEqual((yield* service.agentInstructions()).content, "from-a");

    assert.deepStrictEqual(
      yield* service.mergeAgentInstructions(instructions({ content: "older" })),
      { changed: false },
    );
    assert.strictEqual((yield* service.agentInstructions()).content, "from-a");

    assert.deepStrictEqual(
      yield* service.mergeAgentInstructions(
        instructions({
          content: "newer",
          updatedAt: "2026-01-02T00:00:00.000Z",
          sourceEnvironmentId: EnvironmentId.make("environment-b"),
        }),
      ),
      { changed: true },
    );
    assert.strictEqual((yield* service.agentInstructions()).content, "newer");

    // Equal timestamps: the greater environment id wins, so both machines settle on b's row.
    assert.deepStrictEqual(
      yield* service.mergeAgentInstructions(
        instructions({
          content: "from-b-tie",
          updatedAt: "2026-01-02T00:00:00.000Z",
          sourceEnvironmentId: EnvironmentId.make("environment-b"),
        }),
      ),
      { changed: false },
    );
    assert.deepStrictEqual(
      yield* service.mergeAgentInstructions(
        instructions({
          content: "from-c-tie",
          updatedAt: "2026-01-02T00:00:00.000Z",
          sourceEnvironmentId: EnvironmentId.make("environment-c"),
        }),
      ),
      { changed: true },
    );
    assert.strictEqual((yield* service.agentInstructions()).content, "from-c-tie");
  }).pipe(Effect.scoped),
);
