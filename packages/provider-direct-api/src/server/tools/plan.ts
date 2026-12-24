import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type {
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolPolicyInput,
} from "../types.ts";
import { denyReason, makeDeniedToolCall, parseToolArguments, type ToolServices } from "./paths.ts";
import { decide } from "./policy.ts";

export const proposePlanDefinition: ToolDefinition = {
  name: "propose_plan",
  description:
    "Show a proposed plan to the user and wait for their answer. Use in plan mode instead of editing files or running commands.",
  parameters: {
    type: "object",
    properties: {
      plan: { type: "string", description: "The plan in markdown." },
    },
    required: ["plan"],
    additionalProperties: false,
  },
};

const ProposePlanArguments = Schema.Struct({
  plan: Schema.String.check(Schema.isMinLength(1)),
});
const decodeProposePlanArguments = Schema.decodeUnknownOption(ProposePlanArguments, {
  onExcessProperty: "error",
});

export const prepareProposePlan = (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.Effect<PreparedToolCall, never, ToolServices> =>
  Effect.sync(() => {
    const parsed = parseToolArguments(call);
    if (!parsed.ok) {
      return makeDeniedToolCall({
        call,
        display: { kind: "plan", subject: "Plan" },
        reason: denyReason(context, "Arguments must be valid JSON."),
        sessionGrantKey: "plan",
      });
    }
    const decoded = decodeProposePlanArguments(parsed.value);
    if (Option.isNone(decoded)) {
      return makeDeniedToolCall({
        call,
        display: { kind: "plan", subject: "Plan" },
        reason: denyReason(context, "Invalid arguments for propose_plan."),
        sessionGrantKey: "plan",
      });
    }
    const decision = decide("propose_plan", policy);
    if (decision.type === "deny") {
      return makeDeniedToolCall({
        call,
        display: { kind: "plan", subject: "Plan" },
        reason: denyReason(context, decision.reason),
        sessionGrantKey: "plan",
      });
    }
    const planMarkdown = context.redact(decoded.value.plan);
    return {
      call,
      display: { kind: "plan", subject: "Plan" },
      decision,
      parallelSafe: false,
      sessionGrantKey: "plan",
      run: () =>
        Effect.succeed({
          isError: false,
          output: "The plan was shown to the user. Stop here and wait for their answer.",
          planMarkdown,
        }),
    };
  });
