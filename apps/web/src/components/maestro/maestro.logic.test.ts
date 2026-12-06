import type { EnvironmentId, ThreadId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MAESTRO_PANEL_DEFAULT_WIDTH,
  MAESTRO_PANEL_MAX_WIDTH,
  MAESTRO_PANEL_MIN_WIDTH,
  buildMaestroThreadFinderRows,
  composeMaestroSpawnMessage,
  composeMaestroSteerMessage,
  readMaestroDockState,
  resolveInitialMaestroPanelWidth,
  resolveMaestroDockState,
  resolveMaestroPanelMaximumWidth,
  shouldShowMaestroRunningBadge,
} from "./maestro.logic";

const env = "env-local" as EnvironmentId;
const thread = (id: string) => id as ThreadId;

describe("maestro dock state machine", () => {
  it("starts as the collapsed pill and toggles straight to the panel", () => {
    expect(readMaestroDockState(undefined)).toBe("collapsed");
    expect(resolveMaestroDockState("collapsed", "toggle")).toBe("expanded");
  });

  it("toggles between the pill and the panel without ever hiding itself", () => {
    expect(resolveMaestroDockState("expanded", "toggle")).toBe("collapsed");
    expect(resolveMaestroDockState("collapsed", "toggle")).toBe("expanded");
    expect(resolveMaestroDockState("collapsed", "collapse")).toBe("collapsed");
  });

  it("hides only on the explicit close", () => {
    expect(resolveMaestroDockState("expanded", "hide")).toBe("hidden");
    expect(resolveMaestroDockState("collapsed", "hide")).toBe("hidden");
    expect(resolveMaestroDockState("hidden", "expand")).toBe("expanded");
    expect(resolveMaestroDockState("hidden", "collapse")).toBe("collapsed");
  });

  it("falls back to hidden for a persisted value it cannot read", () => {
    expect(readMaestroDockState("expanded")).toBe("expanded");
    expect(readMaestroDockState("nonsense")).toBe("collapsed");
    expect(readMaestroDockState(null)).toBe("collapsed");
  });
});

describe("maestro panel width", () => {
  it("keeps the default width when nothing is stored", () => {
    expect(resolveInitialMaestroPanelWidth(null, 1600)).toBe(MAESTRO_PANEL_DEFAULT_WIDTH);
  });

  it("clamps the widened panel to the viewport", () => {
    expect(resolveMaestroPanelMaximumWidth(1600)).toBe(MAESTRO_PANEL_MAX_WIDTH);
    expect(resolveMaestroPanelMaximumWidth(700)).toBe(340);
    // Never below the minimum, even when the viewport cannot fit it.
    expect(resolveMaestroPanelMaximumWidth(320)).toBe(MAESTRO_PANEL_MIN_WIDTH);
  });

  it("clamps a stored width on both sides", () => {
    expect(resolveInitialMaestroPanelWidth(120, 1600)).toBe(MAESTRO_PANEL_MIN_WIDTH);
    expect(resolveInitialMaestroPanelWidth(900, 1600)).toBe(MAESTRO_PANEL_MAX_WIDTH);
    expect(resolveInitialMaestroPanelWidth(900, 700)).toBe(340);
    expect(resolveInitialMaestroPanelWidth(Number.NaN, 1600)).toBe(MAESTRO_PANEL_DEFAULT_WIDTH);
  });
});

describe("maestro running badge", () => {
  it("lights up for a running Maestro turn or any running project thread", () => {
    expect(
      shouldShowMaestroRunningBadge({ maestroTurnState: "running", projectRunningThreadCount: 0 }),
    ).toBe(true);
    expect(
      shouldShowMaestroRunningBadge({
        maestroTurnState: "completed",
        projectRunningThreadCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldShowMaestroRunningBadge({ maestroTurnState: null, projectRunningThreadCount: 0 }),
    ).toBe(false);
  });
});

describe("maestro prompt composition", () => {
  it("names the project, model and runtime mode before the task", () => {
    expect(
      composeMaestroSpawnMessage({
        projectTitle: "Flappy",
        projectId: "flappy",
        providerLabel: "Claude Code",
        modelLabel: "Opus 4.6",
        runtimeModeLabel: "approval-required",
        prompt: "Build a flappy bird clone.",
      }),
    ).toBe(
      'Spawn a thread in the "Flappy" project (flappy) using Claude Code / Opus 4.6 with runtime mode approval-required, then report its thread link.\n\nBuild a flappy bird clone.',
    );
  });

  it("omits choices the user left to Maestro", () => {
    expect(
      composeMaestroSpawnMessage({
        projectTitle: "Flappy",
        projectId: "flappy",
        runtimeModeLabel: "approval-required",
        prompt: "  Fix the test  ",
      }),
    ).toBe(
      'Spawn a thread in the "Flappy" project (flappy) with runtime mode approval-required, then report its thread link.\n\nFix the test',
    );
  });

  it("steers by thread id and keeps the title for the agent's benefit", () => {
    expect(
      composeMaestroSteerMessage({
        threadId: thread("thread-7"),
        title: "Fix the failing test",
        message: "Rebase on main first.",
      }),
    ).toBe('Steer thread thread-7 ("Fix the failing test"): Rebase on main first.');
    expect(composeMaestroSteerMessage({ threadId: thread("thread-7"), message: "Stop." })).toBe(
      "Steer thread thread-7: Stop.",
    );
  });
});

describe("maestro thread finder rows", () => {
  const source = [
    {
      environmentId: env,
      threadId: thread("a"),
      title: "Older",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      environmentId: env,
      threadId: thread("b"),
      title: "Newer",
      updatedAt: "2026-02-01T00:00:00Z",
    },
  ];

  it("sorts running threads first, then by recency", () => {
    const rows = buildMaestroThreadFinderRows({
      source,
      runningThreadKeys: new Set([`${env}:a`]),
    });
    expect(rows.map((row) => row.title)).toEqual(["Older", "Newer"]);
  });

  it("drops the excluded conversation and folds snippets onto known rows", () => {
    const rows = buildMaestroThreadFinderRows({
      source,
      excludeThreadKey: `${env}:a`,
      matches: [{ environmentId: env, threadId: thread("b"), snippet: "…fix the test…" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe("Newer");
    expect(rows[0]?.snippet).toBe("…fix the test…");
  });

  it("keeps a match the shell index has not seen yet", () => {
    const rows = buildMaestroThreadFinderRows({
      source: [],
      matches: [{ environmentId: env, threadId: thread("c"), snippet: "…elsewhere…" }],
    });
    expect(rows.map((row) => row.ref.threadId)).toEqual(["c"]);
  });

  it("honours the row limit", () => {
    expect(buildMaestroThreadFinderRows({ source, limit: 1 })).toHaveLength(1);
  });
});
