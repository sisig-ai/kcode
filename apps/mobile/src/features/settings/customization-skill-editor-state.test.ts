import { EnvironmentId, type GlobalSkill } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveSkillSlug,
  draftFromSkill,
  emptySkillDraft,
  hasSkillDraftChanges,
  isSkillSlug,
  skillCreateInput,
  skillDraftProblem,
  skillUpdateInput,
  SKILL_SLUG_MAX_LENGTH,
  type SkillEditorDraft,
} from "./customization-skill-editor-state";

const skill: GlobalSkill = {
  slug: "deploy-check",
  name: "Deploy check",
  description: "Checks that a deploy went out",
  content: "Run the deploy checks.",
  enabled: false,
  revision: 7,
  createdAt: "2026-10-22T00:00:00.000Z",
  updatedAt: "2026-10-22T00:00:00.000Z",
  createdByThreadId: null,
  updatedByThreadId: null,
  sourceEnvironmentId: EnvironmentId.make("environment"),
  useCount: 2,
  lastUsedAt: null,
};

const draft = (overrides: Partial<SkillEditorDraft> = {}): SkillEditorDraft => ({
  name: "Deploy check",
  slug: "deploy-check",
  description: "Checks that a deploy went out",
  content: "Run the deploy checks.",
  enabled: true,
  ...overrides,
});

describe("deriveSkillSlug", () => {
  it.each([
    ["Deploy check", "deploy-check"],
    ["  Release   notes!  ", "release-notes"],
    ["Café résumé", "cafe-resume"],
    ["PR #42", "pr-42"],
    ["", ""],
  ])("%s", (name, slug) => {
    expect(deriveSkillSlug(name)).toBe(slug);
  });

  it("keeps the slug within the contract length", () => {
    const slug = deriveSkillSlug(`${"word ".repeat(40)}end`);
    expect(slug.length).toBeLessThanOrEqual(SKILL_SLUG_MAX_LENGTH);
    expect(slug.endsWith("-")).toBe(false);
    expect(isSkillSlug(slug)).toBe(true);
  });
});

describe("isSkillSlug", () => {
  it.each([
    ["deploy-check", true],
    ["deploy--check", false],
    ["Deploy-check", false],
    ["deploy_check", false],
    ["-deploy", false],
    ["deploy-", false],
    ["", false],
  ])("%s", (slug, valid) => {
    expect(isSkillSlug(slug)).toBe(valid);
  });
});

describe("skillDraftProblem", () => {
  it("accepts a complete draft", () => {
    expect(skillDraftProblem(draft())).toBeNull();
  });

  it.each([
    ["name", draft({ name: "   " })],
    ["slug", draft({ slug: "Deploy Check" })],
    ["content", draft({ content: "\n" })],
  ])("reports a missing %s", (problem, value) => {
    expect(skillDraftProblem(value)).toBe(problem);
  });
});

describe("inputs", () => {
  it("trims a create input", () => {
    expect(skillCreateInput(draft({ name: " Deploy check ", slug: " deploy-check " }))).toEqual({
      name: "Deploy check",
      slug: "deploy-check",
      description: "Checks that a deploy went out",
      content: "Run the deploy checks.",
      enabled: true,
    });
  });

  it("sends the revision it was opened with", () => {
    expect(skillUpdateInput(draft(), 7)).toEqual({
      name: "Deploy check",
      slug: "deploy-check",
      description: "Checks that a deploy went out",
      content: "Run the deploy checks.",
      enabled: true,
      expectedRevision: 7,
    });
  });
});

describe("hasSkillDraftChanges", () => {
  it("is false for an untouched edit", () => {
    expect(hasSkillDraftChanges(draftFromSkill(skill), draftFromSkill(skill))).toBe(false);
  });

  it("notices an enabled toggle", () => {
    expect(hasSkillDraftChanges(draftFromSkill(skill), draft({ enabled: true }))).toBe(true);
  });

  it("treats any content in a new skill as a change", () => {
    expect(hasSkillDraftChanges(null, emptySkillDraft)).toBe(false);
    expect(hasSkillDraftChanges(null, draft({ slug: "" }))).toBe(true);
  });
});
