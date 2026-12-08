/** Instructions every agent on this environment receives, set in Settings → Customization. */
import * as Schema from "effect/Schema";

export const AGENT_INSTRUCTIONS_MAX_LENGTH = 32_000;

export const AgentInstructionsContent = Schema.String.check(
  Schema.isMaxLength(AGENT_INSTRUCTIONS_MAX_LENGTH),
).annotate({ description: "Markdown added to every agent's instructions." });
export type AgentInstructionsContent = typeof AgentInstructionsContent.Type;

export const AgentInstructions = Schema.Struct({
  content: Schema.String,
  replaceGlobal: Schema.Boolean,
  updatedAt: Schema.NullOr(Schema.String),
});
export type AgentInstructions = typeof AgentInstructions.Type;

export const AgentInstructionsUpdateInput = Schema.Struct({
  content: AgentInstructionsContent,
  replaceGlobal: Schema.Boolean,
});
export type AgentInstructionsUpdateInput = typeof AgentInstructionsUpdateInput.Type;
