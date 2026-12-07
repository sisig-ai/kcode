import type { SuiteColor } from "@kcode/contracts";
import { msg, type Msg } from "gt-react-native";

export const SUITE_COLOR_OPTIONS: ReadonlyArray<{
  readonly value: SuiteColor;
  readonly label: string | Msg;
  readonly dotClassName: string;
}> = [
  {
    value: "blue",
    label: msg({ context: "colour name, suite colour" })`Blue`,
    dotClassName: "bg-blue-500",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, suite colour" })`Purple`,
    dotClassName: "bg-purple-500",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, suite colour" })`Pink`,
    dotClassName: "bg-pink-500",
  },
  {
    value: "red",
    label: msg({ context: "colour name, suite colour" })`Red`,
    dotClassName: "bg-red-500",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, suite colour" })`Orange`,
    dotClassName: "bg-orange-500",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, suite colour" })`Amber`,
    dotClassName: "bg-amber-500",
  },
  {
    value: "green",
    label: msg({ context: "colour name, suite colour" })`Green`,
    dotClassName: "bg-green-500",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, suite colour" })`Teal`,
    dotClassName: "bg-teal-500",
  },
  {
    value: "gray",
    label: msg({ context: "colour name, suite colour" })`Gray`,
    dotClassName: "bg-gray-500",
  },
];

export function suiteColorDotClassName(color: SuiteColor): string {
  return (
    SUITE_COLOR_OPTIONS.find((option) => option.value === color)?.dotClassName ?? "bg-blue-500"
  );
}
