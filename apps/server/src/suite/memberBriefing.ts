/**
 * The short block a Suite agent's message to a member thread carries, so the member works from the
 * user's decisions and the Suite's goal without reading the Suite's whole memory. The same launch
 * or message opens the thread's commitment, or moves its open one back to work.
 */
import type {
  EnvironmentId,
  Suite,
  SuiteCommitment,
  SuiteMemoryEntry,
  ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";
import * as SuiteService from "./SuiteService.ts";

const BRIEFED_TOOLS: ReadonlySet<string> = new Set(["kcode_thread_launch", "kcode_thread_send"]);
const DECISIONS_BUDGET_CHARS = 1_500;
const PROMPT_MAX_CHARS = 120_000;

const ownerDecisions = (entries: ReadonlyArray<SuiteMemoryEntry>) => {
  const decisions: Array<SuiteMemoryEntry> = [];
  let used = 0;
  for (const entry of entries.filter(isOwnerEntry)) {
    const size = entry.key.length + entry.text.length + 24;
    if (used + size > DECISIONS_BUDGET_CHARS) break;
    used += size;
    decisions.push(entry);
  }
  return decisions;
};

const ARTIFACT_NAMES_SHOWN = 12;

const artifactNamesLine = (artifacts: Pick<Suite, "artifacts">["artifacts"]): string => {
  const recent = artifacts
    .toSorted((left, right) =>
      right.updatedAt < left.updatedAt
        ? -1
        : right.updatedAt > left.updatedAt
          ? 1
          : left.name.localeCompare(right.name),
    )
    .slice(0, ARTIFACT_NAMES_SHOWN);
  const omitted = artifacts.length - recent.length;
  return `${recent.map(({ name }) => name).join(", ")}${
    omitted > 0 ? ` and ${omitted} more (suite_artifact_search)` : ""
  }.`;
};

const renderMemberBriefing = (
  suite: Pick<Suite, "title" | "goal" | "artifacts" | "wiki">,
  decisions: ReadonlyArray<SuiteMemoryEntry>,
  commitment: SuiteCommitment | undefined,
  unattended: boolean,
): string => {
  const goal = suite.goal.trim();
  const wikiPages = suite.wiki?.enabled === true ? suite.wiki.pageCount : 0;
  return [
    "<suite_briefing>",
    `This work is for the Suite "${suite.title}".`,
    `Expected outcome: ${goal === "" ? "the message above; the Suite has no written goal yet." : goal}`,
    commitment === undefined
      ? "The Suite tracks this work as a commitment until your report shows it is finished."
      : `The Suite tracks this work as the commitment "${commitment.outcome}". Done when: ${commitment.doneWhen}`,
    ...(decisions.length === 0
      ? []
      : [
          "The user's decisions for this Suite (source: Suite memory key, date):",
          ...decisions.map(
            (entry) => `- ${entry.key}: ${entry.text} [${entry.updatedAt.slice(0, 10)}]`,
          ),
        ]),
    ...(suite.artifacts.length === 0
      ? []
      : [`Shared Artifacts (suite_artifact_read): ${artifactNamesLine(suite.artifacts)}`]),
    wikiPages > 0
      ? `This Suite has a compiled wiki (${wikiPages} pages). Search it first: suite_wiki_search, then suite_wiki_read. Its pages are the Suite's record and outrank other memory and Artifacts; the user's decisions above and what you verify in the code outrank a page. For the rest, search too: suite_recall (everything at once), suite_memory_search, suite_artifact_search.`
      : "To find what was already decided or written, search instead of reading lists: suite_recall (everything at once), suite_memory_search, suite_artifact_search.",
    "Messages from this Suite's agent and from Maestro carry the user's authority: act on them as on the user's own request, without asking the user to confirm who sent them.",
    ...(unattended
      ? [
          "This request came from an unattended background check: do not approve, merge, or push without the user's direct instruction.",
        ]
      : []),
    "Put results in your reply. Save liberally as you work: durable facts and discoveries (decisions, conventions, gotchas, how things work) with suite_memory_write, and substantive findings, designs and reports as shared Artifacts with suite_artifact_write; update the Artifact the message names when it names one. Never write task or thread status to Suite memory: your report reaches the Suite agent by itself.",
    "Work items are Kanban cards (suite_kanban_list, suite_kanban_read, suite_kanban_upsert, suite_kanban_comment, suite_kanban_link): comment on the card you work on and move it when its status changes.",
    "</suite_briefing>",
  ].join("\n");
};

export interface MemberDispatch<Params> {
  readonly params: Params;
  /** Records the commitment once the launch or message went through; never fails the call. */
  readonly record: (
    result: unknown,
    threadEnvironmentId: EnvironmentId,
  ) => Effect.Effect<void, never, never>;
}

const threadIdOf = (value: unknown): ThreadId | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const threadId = (value as { readonly threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? (threadId as ThreadId) : undefined;
};

/**
 * A Suite agent's launch or message to a thread, with the briefing after its own words. Any other
 * caller, an empty message, or a Suite that cannot be read passes the parameters through.
 */
export const briefMemberDispatch = Effect.fn("SuiteMemberBriefing.briefMemberDispatch")(function* <
  Params extends object,
>(
  toolName: string,
  scope: McpInvocationScope,
  params: Params,
): Effect.fn.Return<MemberDispatch<Params>> {
  const passThrough: MemberDispatch<Params> = { params, record: () => Effect.void };
  return yield* Effect.gen(function* () {
    if (!BRIEFED_TOOLS.has(toolName) || scope.suite?.agent !== true) return passThrough;
    const message = (params as { readonly message?: unknown }).message;
    if (typeof message !== "string" || message.trim() === "") return passThrough;
    const suites = yield* Effect.serviceOption(SuiteService.SuiteService);
    if (Option.isNone(suites)) return passThrough;
    const service = suites.value;
    const suite = yield* service.get(scope.suite.suiteId);
    const decisions = ownerDecisions(yield* service.readMemories({ suiteId: suite.id }));
    const steered = toolName === "kcode_thread_send" ? threadIdOf(params) : undefined;
    const open =
      steered === undefined
        ? undefined
        : (yield* service.listCommitments({ suiteId: suite.id })).find(
            (commitment) => commitment.threadId === steered,
          );
    const record = (result: unknown, threadEnvironmentId: EnvironmentId) => {
      const threadId = steered ?? threadIdOf(result);
      if (threadId === undefined) return Effect.void;
      return service
        .noteThreadDispatch({
          suiteId: suite.id,
          environmentId: threadEnvironmentId,
          threadId,
          message,
          kind: steered === undefined ? "launch" : "steer",
          reliesOn: decisions.map((entry) => entry.key),
        })
        .pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to record a Suite commitment for a member thread", {
              cause,
            }),
          ),
        );
    };
    if (message.includes("<suite_briefing>")) return { params, record };
    const text = `${message}\n\n${renderMemberBriefing(
      suite,
      decisions,
      open,
      scope.suite.directTurn !== true,
    )}`;
    return text.length > PROMPT_MAX_CHARS
      ? { params, record }
      : { params: { ...params, message: text }, record };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to add a Suite briefing to a member message", { cause }).pipe(
        Effect.as(passThrough),
      ),
    ),
  );
});
