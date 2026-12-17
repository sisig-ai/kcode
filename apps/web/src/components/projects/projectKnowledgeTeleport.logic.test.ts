import { ProjectKnowledgeError, type ProjectKnowledgeErrorCode } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  importProjectKnowledgeSnapshotErrorMessage,
  inspectProjectKnowledgeSnapshotErrorMessage,
} from "./projectKnowledgeTeleport.logic";

const error = (code: ProjectKnowledgeErrorCode) =>
  new ProjectKnowledgeError({ message: "server reason", code });

describe("inspectProjectKnowledgeSnapshotErrorMessage", () => {
  it.each([
    [
      "digest-mismatch",
      error("digest-mismatch"),
      "This file is damaged or was edited. Its checksum does not match.",
    ],
    [
      "malformed-snapshot",
      error("malformed-snapshot"),
      "This file is not a valid project knowledge snapshot.",
    ],
    ["not-found", error("not-found"), "This project no longer exists on its machine."],
    [
      "cap-exceeded",
      error("cap-exceeded"),
      "This snapshot would put the project over the limit of 200 memory entries or 100 Artifacts.",
    ],
    ["unknown error", new Error("server reason"), "server reason"],
  ])("maps %s", (_label, input, expected) => {
    expect(inspectProjectKnowledgeSnapshotErrorMessage(input)).toBe(expected);
  });
});

describe("importProjectKnowledgeSnapshotErrorMessage", () => {
  it.each([
    [
      "digest-mismatch",
      error("digest-mismatch"),
      "This file is damaged or was edited. Its checksum does not match.",
    ],
    [
      "malformed-snapshot",
      error("malformed-snapshot"),
      "This file is not a valid project knowledge snapshot.",
    ],
    [
      "wiki-run-in-progress",
      error("wiki-run-in-progress"),
      "A wiki run is in progress for this project. Wait for it to finish, then try again.",
    ],
    [
      "cap-exceeded",
      error("cap-exceeded"),
      "This snapshot would put the project over the limit of 200 memory entries or 100 Artifacts.",
    ],
    ["not-found", error("not-found"), "This project no longer exists on its machine."],
    ["unknown error", new Error("server reason"), "server reason"],
  ])("maps %s", (_label, input, expected) => {
    expect(importProjectKnowledgeSnapshotErrorMessage(input)).toBe(expected);
  });
});
