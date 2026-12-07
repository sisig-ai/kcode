import { assert, it } from "@effect/vitest";
import {
  MAESTRO_PROJECT_ID,
  type OrchestrationV2Run,
  ProviderThreadId,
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
  isNewProviderSession,
  previousStartedRun,
} from "./coordinatorMemoryBrief.ts";

const session = ProviderThreadId.make("provider-thread:one");
const replaced = ProviderThreadId.make("provider-thread:two");
const agent = ThreadId.make("thread:suite-agent");

it("a provider thread with no finished turn is a new session", () => {
  const turns = [{ providerThreadId: session, status: "completed" as const }];
  assert.isFalse(isNewProviderSession({ providerThreadId: session }, turns));
  assert.isTrue(isNewProviderSession({ providerThreadId: replaced }, turns));
  assert.isTrue(
    isNewProviderSession({ providerThreadId: session }, [
      { providerThreadId: session, status: "failed" },
    ]),
  );
});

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
        "- [preference] never-friday: Never merge on Fridays.",
        "- [thread] status-x: Thread X merged.",
        "</memory_brief>",
      ].join("\n"),
    );
    const suite = yield* coordinatorMemoryBrief({ projectId: SUITES_PROJECT_ID, threadId: agent });
    assert.include(suite, "re-sent this Suite's memory brief");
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
