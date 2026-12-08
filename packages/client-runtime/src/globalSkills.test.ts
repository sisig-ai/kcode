import { EnvironmentId, type GlobalSkill } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scoreGlobalSkillQuery, searchGlobalSkillsForSlashMenu } from "./globalSkills.ts";

const environmentId = EnvironmentId.make("laptop");

function skill(overrides: Partial<GlobalSkill> = {}): GlobalSkill {
  return {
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
    ...overrides,
  };
}

describe("scoreGlobalSkillQuery", () => {
  it.each(["triage-bug", "triage", "tb", "kcode:triage", "/kcode:triage-bug"])(
    "matches %s",
    (query) => {
      expect(scoreGlobalSkillQuery(skill(), query)).not.toBeNull();
    },
  );

  it("matches a name word", () => {
    expect(scoreGlobalSkillQuery(skill(), "Triage")).not.toBeNull();
  });

  it("does not match an unrelated query", () => {
    expect(scoreGlobalSkillQuery(skill(), "deploy")).toBeNull();
  });

  it("scores a slug match better than a description match", () => {
    const slugScore = scoreGlobalSkillQuery(skill(), "triage-bug");
    const descriptionScore = scoreGlobalSkillQuery(skill(), "walk");
    if (slugScore === null || descriptionScore === null) throw new Error("Expected both matches");
    expect(slugScore).toBeLessThan(descriptionScore);
  });
});

describe("searchGlobalSkillsForSlashMenu", () => {
  it("hides disabled skills", () => {
    const result = searchGlobalSkillsForSlashMenu(
      [skill(), skill({ slug: "deploy-check", enabled: false })],
      "deploy",
    );
    expect(result).toEqual([]);
  });

  it("lists every enabled skill for the namespace alone", () => {
    const result = searchGlobalSkillsForSlashMenu(
      [skill(), skill({ slug: "deploy-check", name: "Deploy check" })],
      "kcode",
    );
    expect(result.map((entry) => entry.slug)).toEqual(["deploy-check", "triage-bug"]);
  });

  it("sorts by score then slug", () => {
    const result = searchGlobalSkillsForSlashMenu(
      [
        skill({ slug: "deploy-check", name: "Deploy check", description: "Verify the deploy" }),
        skill(),
        skill({ slug: "triage-deploy", name: "Triage a deploy" }),
      ],
      "triage",
    );
    expect(result.map((entry) => entry.slug)).toEqual(["triage-bug", "triage-deploy"]);
  });
});
