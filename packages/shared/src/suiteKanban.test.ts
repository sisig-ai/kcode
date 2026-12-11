import { describe, expect, it } from "@effect/vitest";

import { deriveKanbanPrefix, formatKanbanCardKey, uniqueKanbanPrefix } from "./suiteKanban.ts";

describe("deriveKanbanPrefix", () => {
  it.each([
    ["Project KCode", "PK"],
    ["Village Caregiving Integration", "VCI"],
    ["KCode", "KCO"],
    ["R&D: Ops!", "RDO"],
    ["", "SK"],
    ["!!!", "SK"],
    ["日本語", "SK"],
    ["Café Olé", "CO"],
    ["One Two Three Four Five Six Seven", "OTTFFS"],
  ])("%s becomes %s", (title, expected) => {
    expect(deriveKanbanPrefix(title)).toBe(expected);
  });
});

describe("uniqueKanbanPrefix", () => {
  it("keeps the base when free", () => {
    expect(uniqueKanbanPrefix("PK", () => false)).toBe("PK");
  });

  it("counts up past every taken suffix", () => {
    const taken = new Set(["PK", "PK2", "PK3"]);
    expect(uniqueKanbanPrefix("PK", (prefix) => taken.has(prefix))).toBe("PK4");
  });
});

describe("formatKanbanCardKey", () => {
  it.each([
    [1, "PK-001"],
    [12, "PK-012"],
    [999, "PK-999"],
    [1000, "PK-1000"],
  ])("pads seq %s as %s", (seq, expected) => {
    expect(formatKanbanCardKey("PK", seq)).toBe(expected);
  });
});
