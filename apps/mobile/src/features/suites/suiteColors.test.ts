import { SuiteColor } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { SUITE_COLOR_OPTIONS, suiteColorDotClassName } from "./suiteColors";

describe("suite colours", () => {
  it("offers every Suite colour exactly once", () => {
    expect(SUITE_COLOR_OPTIONS.map((option) => option.value)).toEqual([...SuiteColor.literals]);
  });

  it("maps every colour to a dot class", () => {
    for (const color of SuiteColor.literals) {
      expect(suiteColorDotClassName(color)).toMatch(/^bg-/);
    }
  });
});
