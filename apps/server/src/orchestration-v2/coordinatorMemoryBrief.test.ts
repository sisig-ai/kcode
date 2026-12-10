import { assert, it } from "@effect/vitest";
import {
  MAESTRO_PROJECT_ID,
  type OrchestrationV2Run,
  SuiteId,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MaestroMemory } from "../maestro/MaestroMemory.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import {
  coordinatorMemoryBrief,
  previousStartedRun,
  suiteUserFollowUp,
} from "./coordinatorMemoryBrief.ts";

const agent = ThreadId.make("thread:suite-agent");

it("the previous run is the last one before this that reached its provider", () => {
  const runs = [
    { id: "run:1", ordinal: 1, startedAt: "2026-01-01T00:00:00.000Z" },
    { id: "run:2", ordinal: 2, startedAt: null },
    { id: "run:3", ordinal: 3, startedAt: null },
  ] as unknown as ReadonlyArray<OrchestrationV2Run>;
  assert.equal(previousStartedRun({ ordinal: 3 }, runs)?.id, "run:1");
  assert.isUndefined(previousStartedRun({ ordinal: 1 }, runs));
});

const entries = [
  {
    key: "status-x",
    text: "Thread X merged.",
    kind: "thread" as const,
    updatedAt: "2026-01-02T00:00:00.000Z",
  },
  {
    key: "never-friday",
    text: "Never merge on Fridays.",
    kind: "preference" as const,
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

const services = Layer.mergeAll(
  Layer.mock(MaestroMemory)({ read: () => Effect.succeed(entries) }),
  Layer.mock(SuiteService.SuiteService)({
    suiteOfCoordinator: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === agent
          ? Option.some({ id: SuiteId.make("suite:one") } as never)
          : Option.none(),
      ),
    readMemories: () => Effect.succeed(entries),
    listCommitments: () =>
      Effect.succeed([
        {
          id: "commitment-1",
          outcome: "Release notes reviewed",
          state: "open",
          dueAt: "2026-01-09T01:00:00.000Z",
        },
      ] as never),
  }),
);

it.effect("a coordinator's brief puts preferences first, and other threads get none", () =>
  Effect.gen(function* () {
    const maestro = yield* coordinatorMemoryBrief({
      projectId: MAESTRO_PROJECT_ID,
      threadId: ThreadId.make("thread:maestro"),
    });
    assert.equal(
      maestro,
      [
        "<memory_brief>",
        "Your context started fresh, so KCode re-sent Maestro's memory brief: preferences first, then the newest entries. Use it instead of reading memory again.",
        "- [preference] never-friday: Never merge on Fridays. (2026-01-01)",
        "- [thread] status-x: Thread X merged. (2026-01-02)",
        "</memory_brief>",
      ].join("\n"),
    );
    const suite = yield* coordinatorMemoryBrief({ projectId: SUITES_PROJECT_ID, threadId: agent });
    assert.include(suite, "re-sent this Suite's memory brief");
    // Open commitments come right after the user's decisions.
    assert.include(
      suite,
      [
        "- [preference] never-friday: Never merge on Fridays. (2026-01-01)",
        "Open commitments:",
        "- Release notes reviewed (open, due 2026-01-09T01:00; id commitment-1)",
        "- [thread] status-x: Thread X merged. (2026-01-02)",
      ].join("\n"),
    );
    assert.equal(
      yield* coordinatorMemoryBrief({
        projectId: SUITES_PROJECT_ID,
        threadId: ThreadId.make("thread:not-an-agent"),
      }),
      "",
    );
    assert.equal(yield* coordinatorMemoryBrief({ projectId: "project:app", threadId: agent }), "");
  }).pipe(Effect.provide(services)),
);

it.effect("a Suite coordinator's brief names its compiled wiki only when it has pages", () =>
  Effect.gen(function* () {
    for (const [suite, line] of [
      [
        { id: SuiteId.make("suite:one"), wiki: { enabled: true, pageCount: 4 } },
        "This Suite has a compiled wiki (4 pages): search it first with suite_wiki_search, then suite_wiki_read; suite_recall searches everything at once.",
      ],
      [{ id: SuiteId.make("suite:one"), wiki: { enabled: true, pageCount: 0 } }, ""],
      [{ id: SuiteId.make("suite:one"), wiki: { enabled: false, pageCount: 4 } }, ""],
    ] as const) {
      const layer = Layer.mock(SuiteService.SuiteService)({
        suiteOfCoordinator: () => Effect.succeedSome(suite as never),
        readMemories: () => Effect.succeed(entries),
        listCommitments: () => Effect.succeed([]),
      });
      const brief = yield* coordinatorMemoryBrief({
        projectId: SUITES_PROJECT_ID,
        threadId: agent,
      }).pipe(Effect.provide(layer));
      if (line === "") {
        assert.notInclude(brief, "compiled wiki");
        assert.notInclude(brief, "suite_wiki_");
      } else {
        assert.include(brief, line);
        assert.isTrue(brief.endsWith(`${line}\n</memory_brief>`));
      }
    }
  }),
);

it.effect(
  "a user's dated follow-up in a Suite agent chat opens a commitment in the same turn",
  () => {
    const opened: Array<unknown> = [];
    const suites = Layer.mock(SuiteService.SuiteService)({
      suiteOfCoordinator: () => Effect.succeedSome({ id: SuiteId.make("suite:one") } as never),
      openCommitment: (input) => {
        opened.push(input);
        return Effect.succeed({ id: "commitment-9", dueAt: input.dueAt ?? null } as never);
      },
    });
    return Effect.gen(function* () {
      const note = yield* suiteUserFollowUp({
        projectId: SUITES_PROJECT_ID,
        threadId: agent,
        messageId: "message:1",
        text: "Looks good. Follow up tomorrow on the flaky test.",
        fromUser: true,
      });
      assert.include(note, "<suite_commitment_recorded>");
      assert.include(note, "commitment-9");
      assert.deepInclude(opened[0] as object, {
        outcome: "Follow up tomorrow on the flaky test.",
        source: "user_intent",
        sourceRef: "message:message:1",
      });
      // A thread's message, a plain request, or another project records nothing.
      for (const input of [
        { projectId: SUITES_PROJECT_ID, fromUser: false, text: "Follow up tomorrow." },
        { projectId: SUITES_PROJECT_ID, fromUser: true, text: "Ship it." },
        { projectId: MAESTRO_PROJECT_ID, fromUser: true, text: "Follow up tomorrow." },
      ]) {
        assert.equal(yield* suiteUserFollowUp({ ...input, threadId: agent, messageId: "m" }), "");
      }
      assert.equal(opened.length, 1);
    }).pipe(Effect.provide(suites));
  },
);
