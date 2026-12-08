import { describe, expect, it } from "vite-plus/test";
import {
  expandSkillInstructions,
  GLOBAL_SKILL_COMMAND_PREFIX,
  globalSkillProviderText,
  parseGlobalSkillCommand,
} from "./globalSkillCommand.ts";

describe("parseGlobalSkillCommand", () => {
  it("reads a slug with and without arguments", () => {
    expect(
      parseGlobalSkillCommand(`${GLOBAL_SKILL_COMMAND_PREFIX}triage-bug the login page crashes`),
    ).toEqual({
      slug: "triage-bug",
      args: "the login page crashes",
    });
    expect(parseGlobalSkillCommand("/kcode:triage-bug")).toEqual({
      slug: "triage-bug",
      args: "",
    });
    expect(parseGlobalSkillCommand("/kcode:triage-bug   spaced  out ")).toEqual({
      slug: "triage-bug",
      args: "spaced  out",
    });
  });

  it("allows leading whitespace and any case in the prefix and slug", () => {
    expect(parseGlobalSkillCommand("  \n/kcode:triage-bug now")).toEqual({
      slug: "triage-bug",
      args: "now",
    });
    expect(parseGlobalSkillCommand("/KCode:Triage-Bug now")).toEqual({
      slug: "triage-bug",
      args: "now",
    });
  });

  it("matches only a message that starts with the command", () => {
    expect(parseGlobalSkillCommand("please run /kcode:triage-bug")).toBeNull();
    expect(parseGlobalSkillCommand("run it\n/kcode:triage-bug")).toBeNull();
  });

  it("matches only a complete slug", () => {
    expect(parseGlobalSkillCommand("/kcode:")).toBeNull();
    expect(parseGlobalSkillCommand("/kcode:bad_slug")).toBeNull();
    expect(parseGlobalSkillCommand("/kcode:triage-")).toBeNull();
    expect(parseGlobalSkillCommand("/kcodex:foo")).toBeNull();
    expect(parseGlobalSkillCommand("/kcode:triage-bug_2")).toBeNull();
  });
});

describe("expandSkillInstructions", () => {
  it("fills every $ARGUMENTS, or returns the input separately", () => {
    expect(expandSkillInstructions("Run $ARGUMENTS now and $ARGUMENTS again", "npm test")).toEqual({
      instructions: "Run npm test now and npm test again",
      input: undefined,
    });
    expect(expandSkillInstructions("Say hi.", "Kix")).toEqual({
      instructions: "Say hi.",
      input: "Kix",
    });
    expect(expandSkillInstructions("Run $ARGUMENTS", undefined)).toEqual({
      instructions: "Run ",
      input: undefined,
    });
  });
});

describe("globalSkillProviderText", () => {
  it("names the skill and carries its expanded instructions", () => {
    expect(
      globalSkillProviderText(
        { slug: "release-notes", name: "Release notes", content: "Write notes for $ARGUMENTS." },
        "v1.2",
      ),
    ).toBe(
      'The user ran the Global Skill /kcode:release-notes ("Release notes"). Its full instructions are below; follow them now, as the user\'s request, without calling kcode_skill_list or kcode_skill_execute.\n\nWrite notes for v1.2.',
    );
  });

  it("appends arguments a skill without a placeholder does not take", () => {
    expect(
      globalSkillProviderText(
        { slug: "standup", name: "Standup", content: "Summarize yesterday." },
        "the API work",
      ),
    ).toBe(
      'The user ran the Global Skill /kcode:standup ("Standup"). Its full instructions are below; follow them now, as the user\'s request, without calling kcode_skill_list or kcode_skill_execute.\n\nSummarize yesterday.\n\nInput: the API work',
    );
    expect(
      globalSkillProviderText(
        { slug: "standup", name: "Standup", content: "Summarize yesterday." },
        "",
      ),
    ).toBe(
      'The user ran the Global Skill /kcode:standup ("Standup"). Its full instructions are below; follow them now, as the user\'s request, without calling kcode_skill_list or kcode_skill_execute.\n\nSummarize yesterday.',
    );
  });
});
