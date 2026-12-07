/**
 * After a coordinator's context starts fresh, the server hands it its memory brief with the next
 * prompt, so recall never depends on the model remembering to read memory. The brief rides in the
 * prompt, at the end of the context: the system prompt stays the same and keeps its cache.
 */
import {
  MAESTRO_PROJECT_ID,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  SUITES_PROJECT_ID,
  type ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { MaestroMemory } from "../maestro/MaestroMemory.ts";
import { buildMemoryBrief, renderMemoryBriefText } from "../mcp/toolkits/memoryBrief.ts";
import * as SuiteService from "../suite/SuiteService.ts";

/** No finished turn on the run's provider thread: a new or replaced session, or a fresh-session run. */
export const isNewProviderSession = (
  run: Pick<OrchestrationV2Run, "providerThreadId">,
  providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "status">>,
): boolean =>
  !providerTurns.some(
    (turn) => turn.providerThreadId === run.providerThreadId && turn.status === "completed",
  );

/** The run before this one that reached its provider, whose items show whether it compacted. */
export const previousStartedRun = <Run extends Pick<OrchestrationV2Run, "ordinal" | "startedAt">>(
  run: Pick<OrchestrationV2Run, "ordinal">,
  runs: ReadonlyArray<Run>,
): Run | undefined =>
  runs.findLast((source) => source.ordinal < run.ordinal && source.startedAt !== null);

const wrap = (owner: string, body: string) =>
  [
    "<memory_brief>",
    `Your context started fresh, so KCode re-sent ${owner} memory brief: preferences first, then the newest entries. Use it instead of reading memory again.`,
    body.replaceAll("</memory_brief>", ""),
    "</memory_brief>",
  ].join("\n");

/**
 * The brief for a Maestro or Suite agent chat, or "" for any other thread or an empty memory.
 * Both stores are optional lookups, as in RuntimePolicy: they sit above the orchestrator's layers.
 */
export const coordinatorMemoryBrief = Effect.fn("coordinatorMemoryBrief")(function* (input: {
  readonly projectId: string;
  readonly threadId: ThreadId;
}) {
  if (input.projectId === MAESTRO_PROJECT_ID) {
    const memory = yield* Effect.serviceOption(MaestroMemory);
    if (Option.isNone(memory)) return "";
    const entries = yield* memory.value.read();
    return entries.length === 0
      ? ""
      : wrap("Maestro's", renderMemoryBriefText(buildMemoryBrief(entries)));
  }
  if (input.projectId === SUITES_PROJECT_ID) {
    const suites = yield* Effect.serviceOption(SuiteService.SuiteService);
    if (Option.isNone(suites)) return "";
    const suite = yield* suites.value.suiteOfCoordinator(input.threadId);
    if (Option.isNone(suite)) return "";
    const entries = yield* suites.value.readMemories({ suiteId: suite.value.id });
    return entries.length === 0
      ? ""
      : wrap("this Suite's", renderMemoryBriefText(buildMemoryBrief(entries)));
  }
  return "";
});
