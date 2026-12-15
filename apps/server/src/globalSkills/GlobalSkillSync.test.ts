import { EnvironmentId, OrchestratorMcpFailure } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { GlobalSkillSyncInput } from "../mcp/toolkits/globalSkillSync/tools.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as GlobalSkillService from "./GlobalSkillService.ts";
import * as GlobalSkillSync from "./GlobalSkillSync.ts";

interface Machine {
  readonly id: EnvironmentId;
  readonly skills: GlobalSkillService.GlobalSkillService["Service"];
}

interface HarnessOptions {
  /** A peer that answers every call the way an older build answers an unknown tool. */
  readonly missingTool?: boolean;
  /** A machine whose links a managed policy disables, so it runs no loops at all. */
  readonly linksDisabled?: boolean;
  /** A peer that predates Agent Instructions: it drops the new fields and holds by skills only. */
  readonly oldInstructionsFields?: boolean;
}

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

const buildMachine = (environmentId: string) =>
  Layer.build(machineLayer(environmentId)).pipe(
    Effect.map((context) => ({
      id: EnvironmentId.make(environmentId),
      skills: Context.get(context, GlobalSkillService.GlobalSkillService),
    })),
  );

/** The other machine's `kcode_global_skill_sync`, run against the store a real peer keeps. */
const forwardingTo = (peer: Machine, calls: Array<GlobalSkillSyncInput>, options: HarnessOptions) =>
  PeerForwarding.PeerForwarding.of({
    call: (
      _scope: McpInvocationContext.McpInvocationScope,
      _tool: unknown,
      _environmentId: EnvironmentId,
      input: GlobalSkillSyncInput,
    ) =>
      Effect.gen(function* () {
        calls.push(input);
        if (options.missingTool === true) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Unknown tool 'kcode_global_skill_sync': this environment does not offer it.",
          });
        }
        if (options.oldInstructionsFields === true) {
          const {
            agentInstructionsStamp: _stamp,
            agentInstructions: _instructions,
            ...legacy
          } = input;
          const result = yield* GlobalSkillSync.answerSync(legacy).pipe(
            Effect.provideService(GlobalSkillService.GlobalSkillService, peer.skills),
          );
          const {
            agentInstructionsStamp: _resultStamp,
            agentInstructions: _resultInstructions,
            ...legacyResult
          } = result;
          return legacyResult;
        }
        return yield* GlobalSkillSync.answerSync(input).pipe(
          Effect.provideService(GlobalSkillService.GlobalSkillService, peer.skills),
        );
      }),
  } as never);

const linksTo = (peerId: EnvironmentId, options: HarnessOptions) =>
  PeerLinks.PeerLinks.of({
    disabled:
      options.linksDisabled === true ? "Linked environments is off on this machine." : undefined,
    list: Effect.succeed([{ environmentId: peerId, label: "Peer", status: "reachable" }]),
  } as never);

const driverLayer = (
  from: Machine,
  to: Machine,
  calls: Array<GlobalSkillSyncInput>,
  options: HarnessOptions,
) =>
  GlobalSkillSync.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(GlobalSkillService.GlobalSkillService, from.skills),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(from.id),
        }),
        Layer.succeed(PeerForwarding.PeerForwarding, forwardingTo(to, calls, options)),
        Layer.succeed(PeerLinks.PeerLinks, linksTo(to.id, options)),
      ),
    ),
  );

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const a = yield* buildMachine("environment-a");
    const b = yield* buildMachine("environment-b");
    const calls: Array<GlobalSkillSyncInput> = [];
    return {
      a,
      b,
      calls,
      /** Starts the loop `from` runs against `to`, as a one-way link runs it. */
      start: (from: Machine, to: Machine) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(driverLayer(from, to, calls, options));
          yield* Context.get(context, GlobalSkillSync.GlobalSkillSync).start();
        }),
    };
  });

/** Lets the loops, the holds and the calls between them run, without real time. */
const drain = (turns = 100) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < turns; turn += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 millis");
    }
  });

const decodeGlobalSkillSyncInput = Schema.decodeUnknownEffect(GlobalSkillSyncInput);

const createSkill = (machine: Machine, content = "# Steps") =>
  machine.skills.create({ slug: "deploy-check", name: "Deploy check", content });

const slugs = (machine: Machine) =>
  machine.skills.list().pipe(Effect.map((list) => list.map(({ slug }) => slug)));

it.effect("a skill created on one machine appears on the other", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* harness.start(harness.a, harness.b);
    yield* drain();

    yield* createSkill(harness.a);
    yield* drain();

    assert.deepStrictEqual(yield* slugs(harness.b), ["deploy-check"]);
  }),
);

it.effect("a skill created on the linked machine reaches the caller on its next call", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* harness.start(harness.a, harness.b);
    yield* drain();

    assert.strictEqual(harness.calls[0]?.waitMs, 0, "the first call answers at once");
    assert.deepStrictEqual(harness.calls[0]?.skills, [], "the first call hands over the snapshot");
    const held = harness.calls.at(-1);
    assert.strictEqual(held?.waitMs, 55_000, "then one call is held open instead of polling");
    assert.isUndefined(held?.skills, "nothing is sent while both sides agree");

    yield* createSkill(harness.b);
    yield* drain();

    assert.deepStrictEqual(yield* slugs(harness.a), ["deploy-check"]);
  }),
);

it.effect("a delete wins over an older edit that never reached the machine that deleted", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* harness.start(harness.a, harness.b);
    yield* drain();
    yield* createSkill(harness.a);
    yield* drain();
    assert.deepStrictEqual(yield* slugs(harness.b), ["deploy-check"]);

    // B edits while it has no loop, so A never hears of that edit before it deletes the skill.
    yield* harness.b.skills.update({ slug: "deploy-check", content: "# Stale edit" });
    yield* drain();
    yield* harness.a.skills.remove({ slug: "deploy-check" });
    yield* drain();
    assert.deepStrictEqual(yield* slugs(harness.b), []);

    // B's loop now offers its older edit, and A's tombstone must survive it.
    yield* harness.start(harness.b, harness.a);
    yield* drain(300);

    assert.deepStrictEqual(yield* slugs(harness.a), []);
    assert.deepStrictEqual(yield* slugs(harness.b), []);
    const kept = (yield* harness.a.skills.snapshot()).skills.find(
      (skill) => skill.slug === "deploy-check",
    );
    assert.isDefined(kept?.deletedAt);
  }),
);

it.effect("the later of two edits wins on both machines and their stamps end equal", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* harness.start(harness.a, harness.b);
    yield* harness.start(harness.b, harness.a);
    yield* drain();
    yield* createSkill(harness.a, "# First");
    yield* drain();

    yield* harness.a.skills.update({ slug: "deploy-check", content: "# From A" });
    yield* drain();
    yield* harness.b.skills.update({ slug: "deploy-check", content: "# From B" });
    yield* drain(400);

    for (const machine of [harness.a, harness.b]) {
      assert.strictEqual((yield* machine.skills.get("deploy-check")).content, "# From B");
    }
    assert.strictEqual(
      (yield* harness.a.skills.snapshot()).stamp,
      (yield* harness.b.skills.snapshot()).stamp,
    );
  }),
);

it.effect("usage recorded on both machines adds up on both", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* createSkill(harness.a);
    yield* harness.start(harness.a, harness.b);
    yield* harness.start(harness.b, harness.a);
    yield* drain();

    yield* harness.a.skills.recordUse("deploy-check");
    yield* harness.b.skills.recordUse("deploy-check");
    yield* drain(400);

    for (const machine of [harness.a, harness.b]) {
      assert.strictEqual((yield* machine.skills.get("deploy-check")).useCount, 2);
    }
  }),
);

it.effect(
  "a peer that does not offer the tool is asked once per 10 minutes, and local edits work",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ missingTool: true });
      yield* harness.start(harness.a, harness.b);
      yield* drain();
      assert.strictEqual(harness.calls.length, 1);

      yield* TestClock.adjust("30 seconds");
      yield* drain();
      assert.strictEqual(harness.calls.length, 2);

      yield* TestClock.adjust("30 seconds");
      yield* drain();
      assert.strictEqual(harness.calls.length, 3);

      // Three failures in a row: the next call waits 10 minutes rather than 30 seconds.
      yield* TestClock.adjust("9 minutes");
      yield* drain();
      assert.strictEqual(harness.calls.length, 3);
      yield* TestClock.adjust("2 minutes");
      yield* drain();
      assert.strictEqual(harness.calls.length, 4);

      yield* createSkill(harness.a);
      assert.deepStrictEqual(yield* slugs(harness.a), ["deploy-check"]);
    }),
);

it.effect("a machine whose links a managed policy disables runs no loop", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ linksDisabled: true });
    yield* harness.start(harness.a, harness.b);
    yield* drain();
    assert.strictEqual(harness.calls.length, 0);
  }),
);

it.effect("a held call answers as soon as the machine it runs on changes", () =>
  Effect.gen(function* () {
    const machine = yield* buildMachine("environment-local");
    const empty = yield* machine.skills.snapshot();
    const answer = yield* GlobalSkillSync.answerSync({
      stamp: empty.stamp,
      waitMs: 120_000,
    }).pipe(
      Effect.provideService(GlobalSkillService.GlobalSkillService, machine.skills),
      Effect.forkScoped,
    );
    yield* drain();
    assert.isUndefined(answer.pollUnsafe(), "the call is still holding");

    yield* createSkill(machine);
    yield* drain();

    const settled = answer.pollUnsafe();
    assert.isDefined(settled, "the change ended the hold");
    if (settled === undefined) return;
    assert.isTrue(Exit.isSuccess(settled));
    if (!Exit.isSuccess(settled)) return;
    const result = settled.value;
    assert.strictEqual(result.stamp === empty.stamp, false);
    assert.deepStrictEqual(
      (result.skills ?? []).map(({ slug }) => slug),
      ["deploy-check"],
      "the answer carries the state the caller needs",
    );
  }),
);

it.effect("a record from a newer peer decodes without the fields this build does not know", () =>
  Effect.gen(function* () {
    const decoded = yield* decodeGlobalSkillSyncInput({
      stamp: "stamp",
      agentInstructionsStamp: "2026-01-01T00:00:00.000Z|environment-a",
      addedLater: true,
      skills: [
        {
          slug: "deploy-check",
          name: "Deploy check",
          description: "",
          content: "# Steps",
          enabled: true,
          revision: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          createdByThreadId: null,
          updatedByThreadId: null,
          sourceEnvironmentId: "environment-a",
          deletedAt: null,
          originMachine: "a newer build's field",
        },
      ],
    });

    assert.deepStrictEqual(
      decoded.skills?.map(({ slug }) => slug),
      ["deploy-check"],
    );
    assert.strictEqual(decoded.agentInstructionsStamp, "2026-01-01T00:00:00.000Z|environment-a");
    assert.notProperty(decoded, "addedLater");
    assert.notProperty(decoded.skills?.[0] ?? {}, "originMachine");
  }),
);

it.effect("Agent Instructions set on one machine reach the other, and the later edit wins", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    yield* harness.start(harness.a, harness.b);
    yield* drain();

    yield* harness.a.skills.updateAgentInstructions({ content: "from a", replaceGlobal: false });
    yield* drain();
    assert.strictEqual((yield* harness.b.skills.agentInstructions()).content, "from a");

    yield* harness.b.skills.updateAgentInstructions({ content: "from b", replaceGlobal: true });
    yield* drain(400);
    for (const machine of [harness.a, harness.b]) {
      const instructions = yield* machine.skills.agentInstructions();
      assert.strictEqual(instructions.content, "from b");
      assert.strictEqual(instructions.replaceGlobal, true);
    }
    assert.strictEqual(
      GlobalSkillService.agentInstructionsStamp(yield* harness.a.skills.agentInstructionsRecord()),
      GlobalSkillService.agentInstructionsStamp(yield* harness.b.skills.agentInstructionsRecord()),
    );
  }),
);

it.effect(
  "a peer older than Agent Instructions is never sent them twice and local edits work",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ oldInstructionsFields: true });
      yield* harness.start(harness.a, harness.b);
      yield* drain();
      const callsBefore = harness.calls.length;

      yield* harness.a.skills.updateAgentInstructions({
        content: "local only",
        replaceGlobal: false,
      });
      yield* drain(200);

      // One held call ends and one replaces it; the record is not offered again to a peer that
      // dropped it the first time.
      assert.isAtMost(harness.calls.length - callsBefore, 2);
      assert.isTrue(
        harness.calls.slice(callsBefore).every((call) => call.agentInstructions === undefined),
      );
      assert.strictEqual((yield* harness.a.skills.agentInstructions()).content, "local only");
      assert.isUndefined(yield* harness.b.skills.agentInstructionsRecord());
    }),
);

it.effect("a caller older than Agent Instructions is still held until this machine changes", () =>
  Effect.gen(function* () {
    const machine = yield* buildMachine("environment-local");
    const empty = yield* machine.skills.snapshot();
    const answer = yield* GlobalSkillSync.answerSync({
      stamp: empty.stamp,
      waitMs: 120_000,
    }).pipe(
      Effect.provideService(GlobalSkillService.GlobalSkillService, machine.skills),
      Effect.forkScoped,
    );
    yield* drain();
    assert.isUndefined(answer.pollUnsafe(), "the call is still holding");

    yield* machine.skills.updateAgentInstructions({ content: "# Rules", replaceGlobal: false });
    yield* drain();

    const settled = answer.pollUnsafe();
    assert.isDefined(settled, "the change ended the hold");
    if (settled === undefined || !Exit.isSuccess(settled)) return;
    assert.strictEqual(
      settled.value.agentInstructionsStamp,
      GlobalSkillService.agentInstructionsStamp(yield* machine.skills.agentInstructionsRecord()),
    );
    assert.isUndefined(
      settled.value.agentInstructions,
      "the caller never asked about them, so they are not sent",
    );
  }),
);
