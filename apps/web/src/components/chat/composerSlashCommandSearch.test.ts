import { EnvironmentId, type GlobalSkill } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerCommandItem } from "./ComposerCommandMenu";
import {
  globalSkillSlashInsertion,
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "./composerSlashCommandSearch";

const environmentId = EnvironmentId.make("laptop");

const skill: GlobalSkill = {
  slug: "triage-bug",
  name: "Triage a bug",
  description: "Walk the bug through triage",
  content: "1. Reproduce",
  enabled: true,
  revision: 1,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  createdByThreadId: null,
  updatedByThreadId: null,
  sourceEnvironmentId: environmentId,
  useCount: 0,
  lastUsedAt: null,
};

const globalSkillItem: Extract<ComposerCommandItem, { type: "global-skill" }> = {
  id: `global-skill:${skill.slug}`,
  type: "global-skill",
  skill,
  label: `/kcode:${skill.slug}`,
  description: skill.description || skill.name,
};

const modelItem: Extract<ComposerCommandItem, { type: "slash-command" }> = {
  id: "slash:model",
  type: "slash-command",
  command: "model",
  label: "/model",
  description: "Switch response model for this thread",
};

describe("searchSlashCommandItems", () => {
  it.each(["triage-bug", "tb", "kcode:triage"])("ranks the Global Skill for %s", (query) => {
    expect(searchSlashCommandItems([globalSkillItem, modelItem], query)).toEqual([globalSkillItem]);
  });

  it("lists the Global Skill for the bare namespace", () => {
    expect(searchSlashCommandItems([globalSkillItem], "kcode:")).toEqual([globalSkillItem]);
  });

  it("drops an unrelated Global Skill", () => {
    expect(searchSlashCommandItems([globalSkillItem], "deploy")).toEqual([]);
  });
});

describe("slashCommandItemsForPromptPosition", () => {
  it("drops Global Skills away from the prompt start", () => {
    expect(
      slashCommandItemsForPromptPosition([globalSkillItem, modelItem], false).map(
        (item) => item.type,
      ),
    ).toEqual(["slash-command"]);
  });

  it("keeps Global Skills at the prompt start", () => {
    expect(slashCommandItemsForPromptPosition([globalSkillItem], true)).toEqual([globalSkillItem]);
  });
});

describe("globalSkillSlashInsertion", () => {
  it("inserts the namespace, the slug and a trailing space", () => {
    expect(globalSkillSlashInsertion("triage-bug")).toBe("/kcode:triage-bug ");
  });
});
