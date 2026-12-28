import { ProjectId, type WikiRunCounts, type WikiRunSummary } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  autoApplyToggleState,
  canUndoWikiRun,
  selectWikiRuns,
  WIKI_PAGE_LINK_PREFIX,
  wikiAutoApplyAfterChange,
  wikiMarkdownToReaderMarkdown,
  wikiPageSlugFromHref,
  wikiRunBadges,
  wikiScheduleAfterChange,
  wikiScheduleInput,
} from "./projectWiki";

const run = (
  runId: string,
  overrides: Partial<Pick<WikiRunSummary, "kind" | "state" | "counts" | "autoApplied">> = {},
): WikiRunSummary => ({
  runId,
  kind: "ingest",
  trigger: "user",
  state: "planned",
  localDate: "2026-12-17",
  calls: 1,
  createdAt: "2026-12-17T10:00:00.000Z",
  appliedAt: null,
  summary: null,
  undoesRunId: null,
  ...overrides,
});

const counts = (overrides: Partial<WikiRunCounts> = {}): WikiRunCounts => ({
  sources: 1,
  pagesPlanned: 1,
  pagesApplied: 0,
  pagesRejected: 0,
  pagesRestored: 0,
  claimsWaiting: 0,
  ...overrides,
});

describe("wiki run selection", () => {
  it("shows the newest run, offers review on the newest planned run, and offers undo on the newest applied ingest run", () => {
    const selection = selectWikiRuns([
      run("newest", { state: "noop" }),
      run("planned-older", { state: "planned" }),
      run("applied-older", { state: "applied" }),
      run("applied-oldest", { state: "applied" }),
    ]);

    expect(selection.latest?.runId).toBe("newest");
    expect(selection.planned?.runId).toBe("planned-older");
    expect(selection.latestApplied?.runId).toBe("applied-older");
  });

  it("does not select an undo run or a non-ingest run for undo", () => {
    const selection = selectWikiRuns([
      run("undo-run", { kind: "undo", state: "applied" }),
      run("lint-run", { kind: "lint", state: "applied" }),
      run("ingest-undone", { state: "undone" }),
    ]);

    expect(selection.latest?.runId).toBe("undo-run");
    expect(selection.planned).toBeNull();
    expect(selection.latestApplied).toBeNull();
  });

  it("offers undo on a planned ingest run that applied pages and keeps it as the planned run", () => {
    const partlyApplied = run("planned-auto", {
      state: "planned",
      counts: counts({ pagesPlanned: 2, pagesApplied: 1, pagesHeld: 1 }),
    });
    const selection = selectWikiRuns([partlyApplied, run("applied-older", { state: "applied" })]);

    expect(canUndoWikiRun(partlyApplied)).toBe(true);
    expect(selection.latest?.runId).toBe("planned-auto");
    expect(selection.planned?.runId).toBe("planned-auto");
    expect(selection.latestApplied?.runId).toBe("planned-auto");
  });

  it("does not offer undo on a planned run with no applied pages or a non-ingest run", () => {
    const planned = run("planned");
    const plannedZero = run("planned-zero", {
      state: "planned",
      counts: counts({ pagesApplied: 0 }),
    });
    const applied = run("applied", { state: "applied" });
    const appliedLint = run("lint", { kind: "lint", state: "applied" });
    const appliedUndo = run("undo", { kind: "undo", state: "applied" });

    expect(canUndoWikiRun(planned)).toBe(false);
    expect(canUndoWikiRun(plannedZero)).toBe(false);
    expect(canUndoWikiRun(appliedLint)).toBe(false);
    expect(canUndoWikiRun(appliedUndo)).toBe(false);
    expect(canUndoWikiRun(applied)).toBe(true);
    expect(selectWikiRuns([planned, appliedLint, appliedUndo]).latestApplied).toBeNull();
  });
});

describe("wiki run badges", () => {
  it("shows Auto-applied, held and skipped counts from the run", () => {
    expect(wikiRunBadges(run("auto", { autoApplied: true }))).toEqual({
      autoApplied: true,
      heldCount: 0,
      skippedCount: 0,
    });
    expect(wikiRunBadges(run("held", { counts: counts({ pagesHeld: 1 }) }))).toEqual({
      autoApplied: false,
      heldCount: 1,
      skippedCount: 0,
    });
    expect(wikiRunBadges(run("skipped", { counts: counts({ pagesSkipped: 2 }) }))).toEqual({
      autoApplied: false,
      heldCount: 0,
      skippedCount: 2,
    });
  });

  it("shows no badges for a plain run", () => {
    expect(wikiRunBadges(run("plain"))).toEqual({
      autoApplied: false,
      heldCount: 0,
      skippedCount: 0,
    });
    expect(wikiRunBadges(run("plain-counts", { counts: counts() }))).toEqual({
      autoApplied: false,
      heldCount: 0,
      skippedCount: 0,
    });
  });
});

describe("wiki schedule toggles", () => {
  const projectId = ProjectId.make("project");

  it("shows Apply automatically whenever auto-apply is on, independent of daily", () => {
    expect(
      autoApplyToggleState({
        schedule: "daily",
        autoApply: true,
        canSetSchedule: true,
        enabled: true,
        pending: false,
      }),
    ).toEqual({ value: true, disabled: false });
    expect(
      autoApplyToggleState({
        schedule: "daily",
        autoApply: false,
        canSetSchedule: true,
        enabled: true,
        pending: false,
      }),
    ).toEqual({ value: false, disabled: false });
    expect(
      autoApplyToggleState({
        schedule: "off",
        autoApply: true,
        canSetSchedule: true,
        enabled: true,
        pending: false,
      }),
    ).toEqual({ value: true, disabled: false });
  });

  it.each([
    { name: "the wiki is off", overrides: { enabled: false } },
    { name: "schedule permission is missing", overrides: { canSetSchedule: false } },
    { name: "a change is pending", overrides: { pending: true } },
  ])("disables Apply automatically when $name", ({ overrides }) => {
    expect(
      autoApplyToggleState({
        schedule: "daily",
        autoApply: true,
        canSetSchedule: true,
        enabled: true,
        pending: false,
        ...overrides,
      }).disabled,
    ).toBe(true);
  });

  it("sends the current schedule with autoApply for Apply automatically and the schedule alone for Compile daily", () => {
    expect(wikiScheduleInput(projectId, "daily", true)).toEqual({
      projectId,
      schedule: "daily",
      autoApply: true,
    });
    expect(wikiScheduleInput(projectId, "off", false)).toEqual({
      projectId,
      schedule: "off",
      autoApply: false,
    });
    const compileOff = wikiScheduleInput(projectId, "off");
    const compileOn = wikiScheduleInput(projectId, "daily");
    expect(compileOff).toEqual({ projectId, schedule: "off" });
    expect(compileOn).toEqual({ projectId, schedule: "daily" });
    expect(compileOff).not.toHaveProperty("autoApply");
    expect(compileOn).not.toHaveProperty("autoApply");
  });

  it("keeps the returned auto-apply value on both a Compile daily and an auto-apply change", () => {
    expect(wikiScheduleAfterChange({ schedule: "daily", autoApply: true })).toEqual({
      schedule: "daily",
      autoApply: true,
    });
    expect(wikiScheduleAfterChange({ schedule: "off" })).toEqual({
      schedule: "off",
      autoApply: false,
    });
    expect(wikiAutoApplyAfterChange({ schedule: "daily", autoApply: true })).toEqual({
      schedule: "daily",
      autoApply: true,
    });
    expect(wikiAutoApplyAfterChange({ schedule: "daily", autoApply: false })).toEqual({
      schedule: "daily",
      autoApply: false,
    });
    expect(wikiAutoApplyAfterChange({ schedule: "daily" })).toEqual({
      schedule: "daily",
      autoApply: false,
    });
  });
});

describe("wiki markdown for the mobile renderer", () => {
  const known = new Set(["alpha", "beta-page"]);

  it("links known wiki pages and renders unknown wiki pages as text", () => {
    const markdown = wikiMarkdownToReaderMarkdown(
      "See [[alpha]], [[beta-page|Beta page]] and [[missing|Nowhere]].",
      known,
    );

    expect(markdown).toBe(
      `See [alpha](${WIKI_PAGE_LINK_PREFIX}/alpha), [Beta page](${WIKI_PAGE_LINK_PREFIX}/beta-page) and _Nowhere_.`,
    );
    expect(wikiPageSlugFromHref(`${WIKI_PAGE_LINK_PREFIX}/beta-page`)).toBe("beta-page");
    expect(wikiPageSlugFromHref("#cite-s1")).toBeNull();
  });

  it("numbers citations by first appearance and leaves fenced code alone", () => {
    const body = [
      "First [^s2], second [^s1], again [^s2].",
      "```md",
      "See [[alpha]] and [^s1].",
      "```",
    ].join("\n");

    expect(wikiMarkdownToReaderMarkdown(body, known)).toBe(
      [
        "First [1](#cite-s2), second [2](#cite-s1), again [1](#cite-s2).",
        "```md",
        "See [[alpha]] and [^s1].",
        "```",
      ].join("\n"),
    );
  });
});
