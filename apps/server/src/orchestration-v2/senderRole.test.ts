import { assert, it } from "@effect/vitest";
import { MAESTRO_PROJECT_ID, ProjectId, SUITES_PROJECT_ID, ThreadId } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "./ProjectionStore.ts";
import { localSenderRole } from "./senderRole.ts";

const shells: Record<string, { projectId: string; title: string; deletedAt: string | null }> = {
  "thread:maestro": { projectId: MAESTRO_PROJECT_ID, title: "Maestro", deletedAt: null },
  "thread:suite": { projectId: SUITES_PROJECT_ID, title: "Release", deletedAt: null },
  "thread:worker": { projectId: ProjectId.make("project:app"), title: "Worker", deletedAt: null },
  "thread:gone": { projectId: MAESTRO_PROJECT_ID, title: "Old", deletedAt: "2026-01-01" },
};

const projections = {
  getThreadShell: (threadId: ThreadId) => Effect.succeed((shells[threadId] ?? null) as never),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];

it.effect("only a thread in the Maestro or Suites project speaks as a coordinator", () =>
  Effect.gen(function* () {
    const role = (id: string) => localSenderRole(projections, ThreadId.make(id));
    assert.deepEqual(yield* role("thread:maestro"), { agentRole: "maestro", title: "Maestro" });
    assert.deepEqual(yield* role("thread:suite"), { agentRole: "suite", title: "Release" });
    assert.isUndefined(yield* role("thread:worker"));
    assert.isUndefined(yield* role("thread:gone"));
    assert.isUndefined(yield* role("thread:missing"));
    assert.isUndefined(yield* localSenderRole(projections, undefined));
  }),
);
