import { describe, expect, it } from "vite-plus/test";

import {
  acceptSlashDropdown,
  BUILTIN_SLASH_COMMANDS,
  completeSlash,
  createSlashRegistry,
  initSlashDropdown,
  parseSlashCommand,
  slashDropdownReduce,
  withGlobalSkills,
} from "./slashCommands.ts";

describe("parseSlashCommand", () => {
  it("parses a known command with and without args", () => {
    expect(parseSlashCommand("/model claude-x")?.name).toBe("model");
    expect(parseSlashCommand("/model claude-x")?.args).toBe("claude-x");
    expect(parseSlashCommand("/help")?.args).toBe("");
    expect(parseSlashCommand("/exit")?.name).toBe("exit");
  });

  it("resolves aliases to the canonical name", () => {
    const registry = createSlashRegistry([
      { name: "exit", description: "Exit", aliases: ["quit"] },
    ]);
    expect(parseSlashCommand("/quit now", registry)?.name).toBe("exit");
  });

  it("treats unknown slash text as a normal message", () => {
    expect(parseSlashCommand("/path/to/file")).toBeNull();
    expect(parseSlashCommand("/bogus")).toBeNull();
    expect(parseSlashCommand("plain message")).toBeNull();
    expect(parseSlashCommand("/")).toBeNull();
  });
});

describe("withGlobalSkills and completeSlash", () => {
  it("adds /kcode:<slug> entries without duplicates", () => {
    const registry = withGlobalSkills(BUILTIN_SLASH_COMMANDS, [
      { slug: "morning", description: "Morning brief" },
      { slug: "morning" },
      { slug: "plain", name: "Plain Skill" },
    ]);
    expect(registry.filter((command) => command.name === "kcode:morning")).toHaveLength(1);
    expect(registry.find((command) => command.name === "kcode:morning")?.description).toBe(
      "Morning brief",
    );
    expect(registry.find((command) => command.name === "kcode:plain")?.description).toBe(
      "Plain Skill",
    );
    expect(parseSlashCommand("/kcode:morning go", registry)?.name).toBe("kcode:morning");
  });

  it("orders prefix matches before substring matches", () => {
    const matches = completeSlash(BUILTIN_SLASH_COMMANDS, "/m");
    expect(matches.map((command) => command.name)).toEqual(["model"]);
    const sub = completeSlash(BUILTIN_SLASH_COMMANDS, "odel");
    expect(sub.map((command) => command.name)).toEqual(["model"]);
    const all = completeSlash(BUILTIN_SLASH_COMMANDS, "/");
    expect(all.map((command) => command.name)).toEqual(
      BUILTIN_SLASH_COMMANDS.map((command) => command.name),
    );
    expect(completeSlash(BUILTIN_SLASH_COMMANDS, "/model x")).toEqual([]);
  });
});

describe("slash dropdown", () => {
  it("wraps selection in both directions and accepts to completed text", () => {
    let state = initSlashDropdown(completeSlash(BUILTIN_SLASH_COMMANDS, "/"));
    state = slashDropdownReduce(state, { type: "move-up" });
    expect(state.selectedIndex).toBe(BUILTIN_SLASH_COMMANDS.length - 1);
    state = slashDropdownReduce(state, { type: "move-down" });
    expect(state.selectedIndex).toBe(0);
    expect(acceptSlashDropdown(state)).toBe("/help ");
    expect(acceptSlashDropdown(initSlashDropdown([]))).toBeNull();
  });
});
