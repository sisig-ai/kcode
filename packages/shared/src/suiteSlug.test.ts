import { describe, expect, it } from "@effect/vitest";

import {
  SUITE_SLUG_MAX_LENGTH,
  isValidSuiteSlug,
  looksLikeSuiteId,
  slugifySuiteTitle,
  uniqueSuiteSlug,
} from "./suiteSlug.ts";

describe("slugifySuiteTitle", () => {
  it.each([
    ["Project KCode", "project-kcode"],
    ["  Ship the release!  ", "ship-the-release"],
    ["Café Olé", "cafe-ole"],
    ["A / B ... C", "a-b-c"],
    ["", "suite"],
    ["***", "suite"],
    ["Maestro", "maestro-suite"],
    ["suites", "suites-suite"],
    ["New", "new-suite"],
    ["ALL", "all-suite"],
  ])("%s becomes %s", (title, expected) => {
    expect(slugifySuiteTitle(title)).toBe(expected);
  });

  it("cuts a long title at a dash boundary", () => {
    const slug = slugifySuiteTitle(`${"word ".repeat(12)}tail`);
    expect(slug.length).toBeLessThanOrEqual(SUITE_SLUG_MAX_LENGTH);
    expect(slug.endsWith("-")).toBe(false);
    expect(slug).toBe("word-word-word-word-word-word-word-word-word");
  });

  it("cuts a long single word without a trailing dash", () => {
    const slug = slugifySuiteTitle("x".repeat(80));
    expect(slug).toBe("x".repeat(SUITE_SLUG_MAX_LENGTH));
  });
});

describe("isValidSuiteSlug", () => {
  it.each([
    ["project-kcode", true],
    ["suite", true],
    ["a", true],
    ["a-2", true],
    ["Project-KCode", false],
    ["-a", false],
    ["a-", false],
    ["a--b", false],
    ["a b", false],
    ["", false],
    ["x".repeat(SUITE_SLUG_MAX_LENGTH + 1), false],
    ["maestro", false],
    ["suites", false],
    ["new", false],
    ["all", false],
  ])("%s is %s", (slug, expected) => {
    expect(isValidSuiteSlug(slug)).toBe(expected);
  });
});

describe("uniqueSuiteSlug", () => {
  it("keeps the base when free", () => {
    expect(uniqueSuiteSlug("project-kcode", () => false)).toBe("project-kcode");
  });

  it("counts up past every taken suffix", () => {
    const taken = new Set(["project-kcode", "project-kcode-2", "project-kcode-3"]);
    expect(uniqueSuiteSlug("project-kcode", (slug) => taken.has(slug))).toBe("project-kcode-4");
  });

  it("keeps the numbered slug within the limit", () => {
    const base = "x".repeat(SUITE_SLUG_MAX_LENGTH);
    const slug = uniqueSuiteSlug(base, (candidate) => candidate === base);
    expect(slug.length).toBeLessThanOrEqual(SUITE_SLUG_MAX_LENGTH);
    expect(slug).toBe(`${"x".repeat(SUITE_SLUG_MAX_LENGTH - 2)}-2`);
  });
});

describe("looksLikeSuiteId", () => {
  it("accepts a UUID and rejects a slug", () => {
    expect(looksLikeSuiteId("6f1d0c8e-8a0b-4c2d-9e3f-0a1b2c3d4e5f")).toBe(true);
    expect(looksLikeSuiteId(" 6f1d0c8e-8a0b-4c2d-9e3f-0a1b2c3d4e5f ")).toBe(true);
    expect(looksLikeSuiteId("project-kcode")).toBe(false);
    expect(looksLikeSuiteId("6f1d0c8e-8a0b-4c2d-9e3f")).toBe(false);
  });
});
