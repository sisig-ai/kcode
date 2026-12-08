import type { GlobalSkill, GlobalSkillCreateInput, GlobalSkillUpdateInput } from "@kcode/contracts";

export const SKILL_SLUG_MAX_LENGTH = 64;

const SKILL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SkillEditorDraft = {
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly content: string;
  readonly enabled: boolean;
};

export type SkillDraftProblem = "name" | "slug" | "content";

export const emptySkillDraft: SkillEditorDraft = {
  name: "",
  slug: "",
  description: "",
  content: "",
  enabled: true,
};

export function draftFromSkill(skill: GlobalSkill): SkillEditorDraft {
  return {
    name: skill.name,
    slug: skill.slug,
    description: skill.description,
    content: skill.content,
    enabled: skill.enabled,
  };
}

/** A name typed into the create form becomes a slug until the person edits the slug itself. */
export function deriveSkillSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SKILL_SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
  return slug;
}

export function isSkillSlug(slug: string): boolean {
  return SKILL_SLUG_PATTERN.test(slug);
}

export function skillDraftProblem(draft: SkillEditorDraft): SkillDraftProblem | null {
  if (!draft.name.trim()) return "name";
  if (!isSkillSlug(draft.slug.trim())) return "slug";
  if (!draft.content.trim()) return "content";
  return null;
}

export function hasSkillDraftChanges(
  initial: SkillEditorDraft | null,
  current: SkillEditorDraft,
): boolean {
  if (initial === null) {
    return (
      current.name.trim() !== "" ||
      current.slug.trim() !== "" ||
      current.description.trim() !== "" ||
      current.content.trim() !== ""
    );
  }
  return (
    current.name !== initial.name ||
    current.slug !== initial.slug ||
    current.description !== initial.description ||
    current.content !== initial.content ||
    current.enabled !== initial.enabled
  );
}

export function skillCreateInput(draft: SkillEditorDraft): GlobalSkillCreateInput {
  return {
    slug: draft.slug.trim(),
    name: draft.name.trim(),
    description: draft.description.trim(),
    content: draft.content.trim(),
    enabled: draft.enabled,
  };
}

export function skillUpdateInput(
  draft: SkillEditorDraft,
  expectedRevision: number,
): GlobalSkillUpdateInput {
  return { ...skillCreateInput(draft), expectedRevision };
}
