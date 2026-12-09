import { expect, it } from "vite-plus/test";

import { wikiLineDiff } from "./wikiDiff";

const shape = (before: string, after: string) =>
  wikiLineDiff(before, after).map((line) => `${line.kind}:${line.text}`);

it("marks an added and a removed line around a shared line", () => {
  expect(shape("Old line\nShared line", "New line\nShared line")).toEqual([
    "remove:Old line",
    "add:New line",
    "same:Shared line",
  ]);
});

it("treats every line of a new page as an addition", () => {
  expect(shape("", "Title\n\nBody")).toEqual(["add:Title", "add:", "add:Body"]);
});

it("reports no changes for equal bodies", () => {
  expect(shape("Same\nBody", "Same\nBody")).toEqual(["same:Same", "same:Body"]);
});

it("trims a long shared head and tail before diffing the middle", () => {
  const head = Array.from({ length: 5 }, (_, index) => `head-${index}`);
  const tail = Array.from({ length: 5 }, (_, index) => `tail-${index}`);
  const before = [...head, "old", ...tail].join("\n");
  const after = [...head, "new", ...tail].join("\n");

  expect(shape(before, after)).toEqual([
    ...head.map((line) => `same:${line}`),
    "remove:old",
    "add:new",
    ...tail.map((line) => `same:${line}`),
  ]);
});
