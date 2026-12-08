import { type GlobalSkillError, OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { GlobalSkillsToolkit } from "./tools.ts";

const SKILL_NEXT =
  "Follow these instructions now, in this thread, as the user's request. Apply them to `input` when it is given.";

const failureOf = (error: GlobalSkillError) =>
  new OrchestratorMcpFailure({
    code: error.code === "store" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

/** Fills `input` into every `$ARGUMENTS`; without a placeholder the input comes back separately. */
export const expandSkill = (
  content: string,
  input: string | undefined,
): { readonly instructions: string; readonly input: string | undefined } =>
  content.includes("$ARGUMENTS")
    ? { instructions: content.split("$ARGUMENTS").join(input ?? ""), input: undefined }
    : { instructions: content, input };

const callingThreadId = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.thread?.threadId,
);

export const layer = McpToolAccess.toLayer(GlobalSkillsToolkit, {
  kcode_skill_list: McpToolAccess.reads(({ query, includeDisabled }) =>
    Effect.gen(function* () {
      const skills = yield* GlobalSkillService.GlobalSkillService;
      const listed = yield* skills
        .list({
          includeDisabled: includeDisabled === true,
          ...(query === undefined ? {} : { query }),
        })
        .pipe(Effect.mapError(failureOf));
      return {
        skills: listed.map(({ slug, name, description, enabled, revision, updatedAt }) => ({
          slug,
          name,
          description,
          enabled,
          revision,
          updatedAt,
        })),
      };
    }),
  ),
  kcode_skill_get: McpToolAccess.reads(({ slug }) =>
    Effect.gen(function* () {
      const skills = yield* GlobalSkillService.GlobalSkillService;
      return yield* skills.get(slug).pipe(Effect.mapError(failureOf));
    }),
  ),
  kcode_skill_create: McpToolAccess.writes(
    ({ slug, name, description, content, enabled }) =>
      Effect.gen(function* () {
        const threadId = yield* callingThreadId;
        const skills = yield* GlobalSkillService.GlobalSkillService;
        const skill = yield* skills
          .create({
            slug,
            name,
            description: description ?? "",
            content,
            enabled: enabled ?? true,
            ...(threadId === undefined ? {} : { threadId }),
          })
          .pipe(Effect.mapError(failureOf));
        return { skill };
      }),
    { linkedCallers: "allowed" },
  ),
  kcode_skill_update: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThreadId;
        const skills = yield* GlobalSkillService.GlobalSkillService;
        const skill = yield* skills
          .update({ ...input, ...(threadId === undefined ? {} : { threadId }) })
          .pipe(Effect.mapError(failureOf));
        return { skill };
      }),
    { linkedCallers: "allowed" },
  ),
  kcode_skill_delete: McpToolAccess.writes(
    ({ slug, expectedRevision }) =>
      Effect.gen(function* () {
        const threadId = yield* callingThreadId;
        const skills = yield* GlobalSkillService.GlobalSkillService;
        return yield* skills
          .remove({
            slug,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            ...(threadId === undefined ? {} : { threadId }),
          })
          .pipe(Effect.mapError(failureOf));
      }),
    { linkedCallers: "allowed" },
  ),
  kcode_skill_execute: McpToolAccess.reads(({ slug, input }) =>
    Effect.gen(function* () {
      const skills = yield* GlobalSkillService.GlobalSkillService;
      const skill = yield* skills.recordUse(slug).pipe(Effect.mapError(failureOf));
      const expanded = expandSkill(skill.content, input);
      return {
        slug: skill.slug,
        name: skill.name,
        revision: skill.revision,
        instructions: expanded.instructions,
        ...(expanded.input === undefined ? {} : { input: expanded.input }),
        next: SKILL_NEXT,
      };
    }),
  ),
});
