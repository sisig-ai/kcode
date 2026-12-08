/** A reusable procedure the user keeps on the KCode server and agents run by slug. */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const GlobalSkillSlug = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
).annotate({
  description: "Lowercase words joined by single hyphens, such as deploy-check.",
});
export type GlobalSkillSlug = typeof GlobalSkillSlug.Type;

export const GlobalSkillName = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
export type GlobalSkillName = typeof GlobalSkillName.Type;

export const GlobalSkillDescription = Schema.String.check(Schema.isMaxLength(500));
export type GlobalSkillDescription = typeof GlobalSkillDescription.Type;

export const GlobalSkillContent = Schema.String.check(Schema.isMaxLength(64_000));
export type GlobalSkillContent = typeof GlobalSkillContent.Type;

export const GlobalSkill = Schema.Struct({
  slug: GlobalSkillSlug,
  name: GlobalSkillName,
  description: GlobalSkillDescription,
  content: GlobalSkillContent,
  enabled: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  createdByThreadId: Schema.NullOr(ThreadId),
  updatedByThreadId: Schema.NullOr(ThreadId),
  sourceEnvironmentId: EnvironmentId,
  useCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastUsedAt: Schema.NullOr(IsoDateTime),
});
export type GlobalSkill = typeof GlobalSkill.Type;

export const GlobalSkillListInput = Schema.Struct({});
export type GlobalSkillListInput = typeof GlobalSkillListInput.Type;

export const GlobalSkillListResult = Schema.Struct({
  skills: Schema.Array(GlobalSkill),
});
export type GlobalSkillListResult = typeof GlobalSkillListResult.Type;

export const GlobalSkillCreateInput = Schema.Struct({
  slug: GlobalSkillSlug,
  name: GlobalSkillName,
  description: Schema.optional(GlobalSkillDescription).pipe(
    Schema.withConstructorDefault(Effect.succeed("")),
  ),
  content: GlobalSkillContent,
  enabled: Schema.optional(Schema.Boolean).pipe(
    Schema.withConstructorDefault(Effect.succeed(true)),
  ),
});
export type GlobalSkillCreateInput = typeof GlobalSkillCreateInput.Type;

export const GlobalSkillUpdateInput = Schema.Struct({
  slug: GlobalSkillSlug,
  name: Schema.optional(GlobalSkillName),
  description: Schema.optional(GlobalSkillDescription),
  content: Schema.optional(GlobalSkillContent),
  enabled: Schema.optional(Schema.Boolean),
  expectedRevision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type GlobalSkillUpdateInput = typeof GlobalSkillUpdateInput.Type;

export const GlobalSkillDeleteInput = Schema.Struct({
  slug: GlobalSkillSlug,
  expectedRevision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type GlobalSkillDeleteInput = typeof GlobalSkillDeleteInput.Type;

export const GlobalSkillDeleteResult = Schema.Struct({
  slug: GlobalSkillSlug,
  deleted: Schema.Boolean,
});
export type GlobalSkillDeleteResult = typeof GlobalSkillDeleteResult.Type;

export const GlobalSkillMutationResult = Schema.Struct({
  skill: GlobalSkill,
});
export type GlobalSkillMutationResult = typeof GlobalSkillMutationResult.Type;

export class GlobalSkillError extends Schema.TaggedError<GlobalSkillError>()("GlobalSkillError", {
  code: Schema.Literals([
    "not_found",
    "already_exists",
    "revision_conflict",
    "invalid",
    "disabled",
    "store",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
