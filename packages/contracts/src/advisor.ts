import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";
import { ModelSelection } from "./modelSelection.ts";

export const AdvisorMode = Schema.Literals(["auto", "off", "custom"]);
export type AdvisorMode = typeof AdvisorMode.Type;

export const ADVISOR_DEFAULT_MAX_USES = 3;
export const ADVISOR_TOOL_NAME = "kcode_advisor";
export const ADVISOR_FABLE_MODEL_SLUG = "claude-fable-5-2";

export const ThreadAdvisorSettings = Schema.Struct({
  mode: AdvisorMode,
  modelSelection: Schema.optional(ModelSelection),
  maxUses: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
});
export type ThreadAdvisorSettings = typeof ThreadAdvisorSettings.Type;

export const AdvisorConsultInput = Schema.Struct({
  question: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  focus: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
});
export type AdvisorConsultInput = typeof AdvisorConsultInput.Type;

export const AdvisorConsultResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    advisor: Schema.Struct({
      instanceId: ProviderInstanceId,
      model: Schema.String,
      displayName: Schema.String,
    }),
    question: Schema.optional(Schema.String),
    focus: Schema.optional(Schema.String),
    advice: Schema.String,
    usesRemaining: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    status: Schema.Literal("max_uses_exceeded"),
    maxUses: Schema.Int,
    message: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals(["off", "unavailable", "same-model"]),
    message: Schema.String,
  }),
]);
export type AdvisorConsultResult = typeof AdvisorConsultResult.Type;
