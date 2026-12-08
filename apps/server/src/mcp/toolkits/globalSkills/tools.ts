/** The tools that read and run the user's Global Skills: saved procedures shared by every thread. */
import {
  GlobalSkill,
  GlobalSkillContent,
  GlobalSkillDeleteResult,
  GlobalSkillDescription,
  GlobalSkillMutationResult,
  GlobalSkillName,
  GlobalSkillSlug,
  IsoDateTime,
  OrchestratorMcpFailure,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    GlobalSkillService.GlobalSkillService,
  ],
};

const GlobalSkillSummary = Schema.Struct({
  slug: GlobalSkillSlug,
  name: GlobalSkillName,
  description: GlobalSkillDescription,
  enabled: Schema.Boolean,
  revision: Schema.Int,
  updatedAt: IsoDateTime,
});

const GlobalSkillListTool = Tool.make("kcode_skill_list", {
  ...shared,
  description:
    "List the user's Global Skills: saved procedures shared by every thread on every linked machine. Returns no bodies; call `kcode_skill_execute` to run one or `kcode_skill_get` to read one.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(Schema.String).annotate({
      description:
        "Only skills whose slug, name, or description contains this text, ignoring case.",
    }),
    includeDisabled: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Include disabled skills. Defaults to false.",
    }),
  }),
  success: Schema.Struct({ skills: Schema.Array(GlobalSkillSummary) }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const GlobalSkillGetTool = Tool.make("kcode_skill_get", {
  ...shared,
  description:
    "Read one Global Skill in full: its content, revision, and usage. Call `kcode_skill_execute` instead when the skill is meant to be followed now.",
  parameters: Schema.Struct({
    slug: GlobalSkillSlug.annotate({ description: "The skill to read." }),
  }),
  success: GlobalSkill,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const GlobalSkillCreateTool = Tool.make("kcode_skill_create", {
  ...shared,
  description:
    "Save a new Global Skill: a reusable procedure shared by every thread and linked machine. `content` is what `kcode_skill_execute` later returns; write it as instructions for an agent. Use `$ARGUMENTS` where the caller's input goes.",
  parameters: Schema.Struct({
    slug: GlobalSkillSlug.annotate({
      description: "Lowercase words joined by hyphens, such as deploy-check.",
    }),
    name: GlobalSkillName.annotate({ description: "A short human title." }),
    description: Schema.optionalKey(GlobalSkillDescription).annotate({
      description: "One line on what the skill does.",
    }),
    content: GlobalSkillContent.annotate({ description: "The instructions to save." }),
    enabled: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Whether threads may run it. Defaults to true.",
    }),
  }),
  success: GlobalSkillMutationResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const GlobalSkillUpdateTool = Tool.make("kcode_skill_update", {
  ...shared,
  description:
    "Change a Global Skill. Only the fields you pass change. Pass `expectedRevision` (the revision you read) so someone else's change is refused instead of overwritten.",
  parameters: Schema.Struct({
    slug: GlobalSkillSlug.annotate({ description: "The skill to change." }),
    name: Schema.optionalKey(GlobalSkillName),
    description: Schema.optionalKey(GlobalSkillDescription),
    content: Schema.optionalKey(GlobalSkillContent),
    enabled: Schema.optionalKey(Schema.Boolean),
    expectedRevision: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    ).annotate({ description: "The revision you read; omit to overwrite whatever is there." }),
  }),
  success: GlobalSkillMutationResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

const GlobalSkillDeleteTool = Tool.make("kcode_skill_delete", {
  ...shared,
  description:
    "Delete a Global Skill by slug, for every thread and linked machine. `expectedRevision` refuses when someone changed it since you read it.",
  parameters: Schema.Struct({
    slug: GlobalSkillSlug.annotate({ description: "The skill to delete." }),
    expectedRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  success: GlobalSkillDeleteResult,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true);

const GlobalSkillExecuteTool = Tool.make("kcode_skill_execute", {
  ...shared,
  description:
    "Run a Global Skill: returns its instructions with your input filled in, for you to follow now in this thread. Works the same for every provider. Disabled skills are refused.",
  parameters: Schema.Struct({
    slug: GlobalSkillSlug.annotate({ description: "The skill to run." }),
    input: Schema.optionalKey(Schema.String).annotate({
      description: "Text the skill needs, filled into its `$ARGUMENTS` placeholders.",
    }),
  }),
  success: Schema.Struct({
    slug: GlobalSkillSlug,
    name: GlobalSkillName,
    revision: Schema.Int,
    instructions: Schema.String,
    input: Schema.optionalKey(Schema.String),
    next: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const GlobalSkillsToolkit = Toolkit.make(
  GlobalSkillListTool,
  GlobalSkillGetTool,
  GlobalSkillCreateTool,
  GlobalSkillUpdateTool,
  GlobalSkillDeleteTool,
  GlobalSkillExecuteTool,
);
