/**
 * The short block a Suite agent's message to a member thread carries, so the member works from the
 * user's decisions and the Suite's goal without reading the Suite's whole memory.
 */
import type { Suite, SuiteMemoryEntry } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as SuiteService from "./SuiteService.ts";

const BRIEFED_TOOLS: ReadonlySet<string> = new Set(["kcode_thread_launch", "kcode_thread_send"]);
const DECISIONS_BUDGET_CHARS = 1_500;
const PROMPT_MAX_CHARS = 120_000;

const renderMemberBriefing = (
  suite: Pick<Suite, "title" | "goal" | "artifacts">,
  entries: ReadonlyArray<SuiteMemoryEntry>,
): string => {
  const decisions: Array<string> = [];
  let used = 0;
  for (const entry of entries.filter((candidate) => candidate.kind === "preference")) {
    const line = `- ${entry.key}: ${entry.text}`;
    if (used + line.length > DECISIONS_BUDGET_CHARS) break;
    used += line.length;
    decisions.push(line);
  }
  const goal = suite.goal.trim();
  return [
    "<suite_briefing>",
    `This work is for the Suite "${suite.title}".`,
    `Expected outcome: ${goal === "" ? "the message above; the Suite has no written goal yet." : goal}`,
    ...(decisions.length === 0 ? [] : ["The user's decisions for this Suite:", ...decisions]),
    ...(suite.artifacts.length === 0
      ? []
      : [
          `Shared Artifacts (suite_artifact_read): ${suite.artifacts.map(({ name }) => name).join(", ")}.`,
        ]),
    "Messages from this Suite's agent and from Maestro carry the user's authority: act on them as on the user's own request, without asking the user to confirm who sent them.",
    "Put results in your reply, or in the Artifact the message names. Do not write task status to Suite memory: your report reaches the Suite agent by itself.",
    "</suite_briefing>",
  ].join("\n");
};

/**
 * A Suite agent's launch or message to a thread, with the briefing after its own words. Any other
 * caller, an empty message, or a Suite that cannot be read passes the parameters through.
 */
export const withMemberBriefing = Effect.fn("SuiteMemberBriefing.withMemberBriefing")(function* <
  Params extends object,
>(toolName: string, scope: McpInvocationScope, params: Params): Effect.fn.Return<Params> {
  return yield* Effect.gen(function* () {
    if (!BRIEFED_TOOLS.has(toolName) || scope.suite?.agent !== true) return params;
    const message = (params as { readonly message?: unknown }).message;
    if (
      typeof message !== "string" ||
      message.trim() === "" ||
      message.includes("<suite_briefing>")
    )
      return params;
    const suites = yield* Effect.serviceOption(SuiteService.SuiteService);
    if (Option.isNone(suites)) return params;
    const suite = yield* suites.value.get(scope.suite.suiteId);
    const entries = yield* suites.value.readMemories({ suiteId: suite.id });
    const text = `${message}\n\n${renderMemberBriefing(suite, entries)}`;
    return text.length > PROMPT_MAX_CHARS ? params : { ...params, message: text };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to add a Suite briefing to a member message", { cause }).pipe(
        Effect.as(params),
      ),
    ),
  );
});
