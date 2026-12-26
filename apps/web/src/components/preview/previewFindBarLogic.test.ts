import { describe, expect, it } from "vite-plus/test";

import { mergePreviewFindResult, previewFindCountLabel } from "./previewFindBarLogic";

describe("preview find bar logic", () => {
  it("keeps the previous fields when a platform update reports -1", () => {
    expect(
      mergePreviewFindResult({ active: 2, matches: 12 }, { activeMatchOrdinal: -1, matches: 12 }),
    ).toEqual({
      active: 2,
      matches: 12,
    });
    expect(mergePreviewFindResult(null, { activeMatchOrdinal: 1, matches: 0 })).toEqual({
      active: 1,
      matches: 0,
    });
  });

  it("formats the active/total count only while a query is present", () => {
    expect(previewFindCountLabel("", { active: 1, matches: 3 })).toBe("");
    expect(previewFindCountLabel("needle", null)).toBe("");
    expect(previewFindCountLabel("needle", { active: 2, matches: 12 })).toBe("2/12");
    expect(previewFindCountLabel("needle", { active: 0, matches: 0 })).toBe("0/0");
  });
});
