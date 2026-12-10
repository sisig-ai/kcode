/**
 * After a coordinator's context starts fresh, the server hands it its memory brief with the next
 * prompt, so recall never depends on the model remembering to read memory. The brief rides in the
 * prompt, at the end of the context: the system prompt stays the same and keeps its cache.
 */
import {
  MAESTRO_PROJECT_ID,
  type OrchestrationV2Run,
  SUITES_PROJECT_ID,
  type ThreadId,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { MaestroMemory } from "../maestro/MaestroMemory.ts";
import {
  buildMemoryBrief,
  commitmentBriefLines,
  MEMORY_BRIEF_BUDGET_CHARS,
  renderMemoryBriefText,
} from "../mcp/toolkits/memoryBrief.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import { followUpIntentOf } from "../suite/userIntent.ts";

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
    const commitments = commitmentBriefLines(
      yield* suites.value.listCommitments({ suiteId: suite.value.id }),
    );
    const wiki = suite.value.wiki;
    const wikiLine =
      wiki?.enabled === true && wiki.pageCount > 0
        ? `This Suite has a compiled wiki (${wiki.pageCount} pages): search it first with suite_wiki_search, then suite_wiki_read; suite_recall searches everything at once.`
        : "";
    if (entries.length === 0 && commitments.length === 0 && wikiLine === "") return "";
    const commitmentChars = commitments.reduce((sum, line) => sum + line.length, 0);
    const body = renderMemoryBriefText(
      buildMemoryBrief(entries, MEMORY_BRIEF_BUDGET_CHARS - commitmentChars - wikiLine.length),
      commitments,
    );
    return wrap("this Suite's", [body, wikiLine].filter((part) => part !== "").join("\n"));
  }
  return "";
});

/**
 * A follow-up the user asks a Suite agent for in plain words becomes a commitment before the turn
 * starts, so it shows in the Commitments tab at once; the note tells the agent it is recorded.
 * The message id keeps a retried turn from opening it twice.
 */
export const suiteUserFollowUp = Effect.fn("suiteUserFollowUp")(function* (input: {
  readonly projectId: string;
  readonly threadId: ThreadId;
  readonly messageId: string;
  readonly text: string;
  readonly fromUser: boolean;
}) {
  if (input.projectId !== SUITES_PROJECT_ID || !input.fromUser) return "";
  const now = yield* DateTime.nowInCurrentZone.pipe(DateTime.withCurrentZoneLocal);
  const intent = followUpIntentOf(input.text, now);
  if (intent === undefined) return "";
  const suites = yield* Effect.serviceOption(SuiteService.SuiteService);
  if (Option.isNone(suites)) return "";
  const suite = yield* suites.value.suiteOfCoordinator(input.threadId);
  if (Option.isNone(suite)) return "";
  const commitment = yield* suites.value.openCommitment({
    suiteId: suite.value.id,
    outcome: intent.outcome,
    doneWhen: "The follow-up is done and the user has its result.",
    owner: "coordinator",
    source: "user_intent",
    ...(intent.dueAt === undefined ? {} : { dueAt: intent.dueAt }),
    sourceRef: `message:${input.messageId}`,
  });
  return [
    "<suite_commitment_recorded>",
    `KCode recorded the user's follow-up as commitment ${commitment.id}${commitment.dueAt === null ? "" : `, due ${commitment.dueAt}`}. Do not open another commitment for it. Adjust it with suite_commitment_update if the date or the outcome is wrong, and close it with suite_commitment_close when it is done.`,
    "</suite_commitment_recorded>",
  ].join("\n");
});
