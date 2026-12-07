import { SuiteColor } from "@kcode/contracts";

import { PROJECT_ICON_COLORS } from "../../projectIconColors";

/** The Suite palette, in `SuiteColor` order, borrowing the project swatch classes. */
export const SUITE_COLOR_OPTIONS = SuiteColor.literals.flatMap((value) => {
  const option = PROJECT_ICON_COLORS.find((candidate) => candidate.value === value);
  return option === undefined ? [] : [{ ...option, value }];
});

export function suiteSwatchClassName(color: SuiteColor): string {
  return (
    SUITE_COLOR_OPTIONS.find((option) => option.value === color)?.swatchClassName ?? "bg-blue-500"
  );
}

export function suiteIconTextClassName(color: SuiteColor): string {
  return (
    SUITE_COLOR_OPTIONS.find((option) => option.value === color)?.className ??
    "text-blue-600 dark:text-blue-400"
  );
}
