import {
  MAESTRO_PROJECT_ID,
  ProviderInstanceId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ThreadId,
} from "@kcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  MAESTRO_CHAT_INACTIVE_AFTER_MS,
  MAESTRO_DRAG_THRESHOLD,
  MAESTRO_PANEL_DEFAULT_WIDTH,
  MAESTRO_PANEL_MAX_WIDTH,
  MAESTRO_PANEL_MIN_WIDTH,
  MAESTRO_PILL_SIZE,
  MAESTRO_TOP_INSET,
  MAESTRO_VIEWPORT_MARGIN,
  adoptMaestroEnsure,
  buildMaestroStatusSentence,
  buildMaestroSuggestions,
  buildMaestroThreadFinderRows,
  clampMaestroPillPosition,
  composeMaestroSpawnMessage,
  composeMaestroSteerMessage,
  exceedsMaestroDragThreshold,
  groupMaestroChats,
  maestroChatIsAvailable,
  maestroGreeting,
  readMaestroDockState,
  resolveInitialMaestroPanelWidth,
  resolveMaestroChatTitle,
  resolveMaestroDockState,
  resolveMaestroEnsureDecision,
  resolveMaestroPanelFrame,
  resolveMaestroPanelMaximumWidth,
  resolveNewMaestroChatModel,
  selectNextMaestroConversation,
  shouldShowMaestroRunningBadge,
  summarizeMaestroThreads,
  type MaestroChatEntry,
  type MaestroStatusThread,
} from "./maestro.logic";

const env = "env-local" as EnvironmentId;
const thread = (id: string) => id as ThreadId;
const project = "project" as ProjectId;
const model = (instanceId: string, name: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: name,
});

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

describe("new Maestro chat model", () => {
  it("prefers the configured Maestro model", () => {
    const configured = model("codex", "gpt-5");
    expect(
      resolveNewMaestroChatModel({
        configured,
        current: model("claude", "sonnet"),
        fallback: model("cursor", "auto"),
      }),
    ).toBe(configured);
  });

  it("falls back to the outgoing chat model, then the environment default", () => {
    const current = model("claude", "sonnet");
    expect(
      resolveNewMaestroChatModel({
        configured: null,
        current,
        fallback: model("cursor", "auto"),
      }),
    ).toBe(current);
    expect(
      resolveNewMaestroChatModel({ configured: null, current: null, fallback: null }),
    ).toBeNull();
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

const chat = (id: string, hoursAgo: number, running = false): MaestroChatEntry => ({
  threadId: thread(id),
  title: id,
  updatedAt: new Date(Date.parse("2026-03-10T12:00:00Z") - hoursAgo * 3_600_000).toISOString(),
  running,
});

describe("maestro chats", () => {
  it("groups recent and inactive chats by age, newest first, and keeps running chats recent", () => {
    const groups = groupMaestroChats({
      chats: [
        chat("recent", 1),
        chat("inactive", 73),
        chat("edge", 72),
        chat("long-run", 100, true),
      ],
      nowMs: Date.parse("2026-03-10T12:00:00Z"),
    });

    expect(MAESTRO_CHAT_INACTIVE_AFTER_MS).toBe(72 * 60 * 60 * 1000);
    expect(groups.recent.map((entry) => entry.threadId)).toEqual([
      thread("recent"),
      thread("long-run"),
    ]);
    expect(groups.inactive.map((entry) => entry.threadId)).toEqual([
      thread("edge"),
      thread("inactive"),
    ]);
  });

  it("falls back to the next newest chat after an archive, or null when none is left", () => {
    const chats = [chat("newest", 1), chat("older", 2), chat("oldest", 3)];

    expect(selectNextMaestroConversation(chats, thread("newest"))).toBe(thread("older"));
    expect(selectNextMaestroConversation([chat("only", 1)], thread("only"))).toBeNull();
    expect(maestroChatIsAvailable(chats, thread("older"))).toBe(true);
    expect(maestroChatIsAvailable(chats, thread("missing"))).toBe(false);
  });

  it("names the default title as a friendly new chat", () => {
    expect(resolveMaestroChatTitle(null)).toBe("New chat");
    expect(resolveMaestroChatTitle("Maestro")).toBe("New chat");
    expect(resolveMaestroChatTitle("Fix the sidebar")).toBe("Fix the sidebar");
  });
});

function statusThread(
  id: string,
  overrides: Partial<Omit<MaestroStatusThread, "id">> = {},
): MaestroStatusThread {
  return {
    id: thread(id),
    projectId: project,
    archivedAt: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: thread(id),
    },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    ...overrides,
  };
}

describe("maestro thread status", () => {
  it("counts listed user threads and leaves out Maestro chats, subagents and archives", () => {
    expect(
      summarizeMaestroThreads([
        statusThread("run-1", { remoteWorking: true }),
        statusThread("run-2", { remoteWorking: true }),
        statusThread("needs", { hasPendingUserInput: true }),
        statusThread("maestro", { projectId: MAESTRO_PROJECT_ID, remoteWorking: true }),
        statusThread("subagent", {
          lineage: {
            parentThreadId: thread("run-1"),
            relationshipToParent: "subagent",
            rootThreadId: thread("run-1"),
          },
          remoteWorking: true,
        }),
        statusThread("archived", {
          archivedAt: "2026-03-01T00:00:00Z",
          remoteWorking: true,
        }),
      ]),
    ).toEqual({ running: 2, waitingOnYou: 1 });
  });

  it("turns the counts into one sentence", () => {
    expect(buildMaestroStatusSentence({ running: 3, waitingOnYou: 1 })).toBe(
      "3 threads running, 1 waiting on you.",
    );
    expect(buildMaestroStatusSentence({ running: 1, waitingOnYou: 0 })).toBe("1 thread running.");
    expect(buildMaestroStatusSentence({ running: 0, waitingOnYou: 2 })).toBe(
      "2 threads waiting on you.",
    );
    expect(buildMaestroStatusSentence({ running: 0, waitingOnYou: 0 })).toBe(
      "All quiet. What should we start?",
    );
  });

  it("picks up to three contextual suggestions", () => {
    expect(
      buildMaestroSuggestions({ running: 2, waitingOnYou: 1 }).map((entry) => entry.text),
    ).toEqual([
      "What needs me right now?",
      "How are my running threads doing?",
      "Start a thread to…",
    ]);
    expect(buildMaestroSuggestions({ running: 0, waitingOnYou: 0 })).toHaveLength(1);
    expect(buildMaestroSuggestions({ running: 0, waitingOnYou: 1 })).toHaveLength(2);
  });

  it("greets by the time of day", () => {
    const atHour = (hour: number) => new Date(2026, 0, 1, hour);
    expect(maestroGreeting(atHour(8))).toBe("Morning.");
    expect(maestroGreeting(atHour(13))).toBe("Afternoon.");
    expect(maestroGreeting(atHour(20))).toBe("Evening.");
  });
});

describe("maestro ensure decision", () => {
  const decision = (overrides: Partial<Parameters<typeof resolveMaestroEnsureDecision>[0]> = {}) =>
    resolveMaestroEnsureDecision({
      environmentId: env,
      threadRef: null,
      connectionPhase: "connecting",
      connectionGeneration: 0,
      failure: null,
      attempt: 0,
      ...overrides,
    });

  it("waits for the environment to connect instead of failing a cold start", () => {
    expect(decision()).toEqual({ kind: "wait" });
  });

  it("ensures once the environment is connected", () => {
    expect(decision({ connectionPhase: "connected", connectionGeneration: 1 })).toEqual({
      kind: "ensure",
      key: `${env}:0`,
    });
  });

  it("shows the error when the ensure fails on the current connection", () => {
    expect(
      decision({
        connectionPhase: "connected",
        connectionGeneration: 3,
        failure: { environmentId: env, generation: 3 },
      }),
    ).toEqual({ kind: "error" });
    expect(
      decision({
        connectionPhase: "reconnecting",
        connectionGeneration: 3,
        failure: { environmentId: env, generation: 3 },
      }),
    ).toEqual({ kind: "error" });
  });

  it("retries once the environment reconnects on a newer generation", () => {
    expect(
      decision({
        connectionPhase: "connected",
        connectionGeneration: 4,
        failure: { environmentId: env, generation: 3 },
      }),
    ).toEqual({ kind: "ensure", key: `${env}:reconnect:4` });
  });

  it("keeps the error while a newer generation has not connected yet", () => {
    expect(
      decision({
        connectionPhase: "connecting",
        connectionGeneration: 4,
        failure: { environmentId: env, generation: 3 },
      }),
    ).toEqual({ kind: "error" });
  });

  it("ignores a failure recorded under another environment", () => {
    expect(
      decision({
        connectionPhase: "connected",
        connectionGeneration: 2,
        failure: { environmentId: "env-other" as EnvironmentId, generation: 1 },
      }),
    ).toEqual({ kind: "ensure", key: `${env}:0` });
  });

  it("starts a fresh key for a manual retry", () => {
    expect(decision({ connectionPhase: "connected", connectionGeneration: 2, attempt: 1 })).toEqual(
      { kind: "ensure", key: `${env}:1` },
    );
  });

  it("leaves an already chosen chat alone", () => {
    expect(
      decision({
        threadRef: { environmentId: env, threadId: thread("chat") },
        connectionPhase: "connected",
        connectionGeneration: 5,
        failure: { environmentId: env, generation: 3 },
      }),
    ).toEqual({ kind: "ready" });
  });
});

describe("maestro ensure request", () => {
  it("adopts the in-flight request across StrictMode's second mount", async () => {
    const start = vi.fn(() => Promise.resolve("thread-1"));
    const first = adoptMaestroEnsure(null, "env:0", start);
    const second = adoptMaestroEnsure(first, "env:0", start);

    expect(second).toBe(first);
    expect(second.applied).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
    await expect(second.result).resolves.toBe("thread-1");
  });

  it("keeps the consumed answer from being replayed", () => {
    const start = vi.fn(() => Promise.resolve("thread-1"));
    const request = adoptMaestroEnsure(null, "env:0", start);
    request.applied = true;

    expect(adoptMaestroEnsure(request, "env:0", start)).toBe(request);
    expect(adoptMaestroEnsure(request, "env:0", start).applied).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh request for a new environment or retry", () => {
    const start = vi.fn(() => Promise.resolve("thread"));
    const first = adoptMaestroEnsure(null, "env:0", start);
    expect(first.key).toBe("env:0");
    expect(start).toHaveBeenCalledTimes(1);

    const otherEnvironment = adoptMaestroEnsure(first, "env-2:0", start);
    expect(otherEnvironment.key).toBe("env-2:0");
    expect(start).toHaveBeenCalledTimes(2);

    const retried = adoptMaestroEnsure(otherEnvironment, "env-2:1", start);
    expect(retried.key).toBe("env-2:1");
    expect(start).toHaveBeenCalledTimes(3);
  });
});

describe("maestro pill geometry", () => {
  it("keeps a dragged pill fully inside the viewport", () => {
    const viewport = { width: 800, height: 600 };
    const bounds = {
      x: viewport.width - MAESTRO_VIEWPORT_MARGIN - MAESTRO_PILL_SIZE,
      y: viewport.height - MAESTRO_VIEWPORT_MARGIN - MAESTRO_PILL_SIZE,
    };

    expect(clampMaestroPillPosition({ x: -40, y: -40 }, viewport)).toEqual({
      x: MAESTRO_VIEWPORT_MARGIN,
      y: MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
    });
    expect(clampMaestroPillPosition({ x: 900, y: 700 }, viewport)).toEqual(bounds);
    expect(clampMaestroPillPosition({ x: 200, y: 300 }, viewport)).toEqual({ x: 200, y: 300 });
  });

  it("keeps the pill below the workspace top bar", () => {
    const viewport = { width: 800, height: 600 };
    expect(clampMaestroPillPosition({ x: 200, y: 8 }, viewport)).toEqual({
      x: 200,
      y: MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
    });
  });

  it("stays below the top inset when the viewport cannot fit the pill", () => {
    expect(clampMaestroPillPosition({ x: 0, y: 0 }, { width: 40, height: 40 })).toEqual({
      x: MAESTRO_VIEWPORT_MARGIN,
      y: MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
    });
  });

  it("treats a press as a drag only past the threshold", () => {
    const start = { x: 100, y: 100 };
    expect(exceedsMaestroDragThreshold(start, { x: 102, y: 102 })).toBe(false);
    expect(exceedsMaestroDragThreshold(start, { x: 100 + MAESTRO_DRAG_THRESHOLD, y: 100 })).toBe(
      false,
    );
    expect(
      exceedsMaestroDragThreshold(start, { x: 100 + MAESTRO_DRAG_THRESHOLD + 1, y: 100 }),
    ).toBe(true);
    expect(exceedsMaestroDragThreshold(start, { x: 103, y: 103 })).toBe(true);
  });
});

describe("maestro panel frame", () => {
  const viewport = { width: 1000, height: 1400 };

  it("maximizes to 80% of the width by 80% of the height, centered", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: true,
        viewport,
        pillPosition: null,
        panelPosition: null,
        width: MAESTRO_PANEL_DEFAULT_WIDTH,
      }),
    ).toEqual({ left: 100, top: 140, width: 800, height: 1120 });
  });

  it("keeps the maximized frame exact at 1280x800", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: true,
        viewport: { width: 1280, height: 800 },
        pillPosition: null,
        panelPosition: null,
        width: MAESTRO_PANEL_DEFAULT_WIDTH,
      }),
    ).toEqual({ left: 128, top: 80, width: 1024, height: 640 });
  });

  it("keeps a maximized frame below the top bar and inside a short viewport", () => {
    const frame = resolveMaestroPanelFrame({
      maximized: true,
      viewport: { width: 1000, height: 400 },
      pillPosition: null,
      panelPosition: null,
      width: MAESTRO_PANEL_DEFAULT_WIDTH,
    });

    expect(frame).toEqual({ left: 100, top: 60, width: 800, height: 320 });
    expect(frame!.top).toBeGreaterThanOrEqual(MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN);
    expect(frame!.top + frame!.height).toBeLessThanOrEqual(400 - MAESTRO_VIEWPORT_MARGIN);
  });

  it("ignores a dragged panel position while maximized", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: true,
        viewport,
        pillPosition: null,
        panelPosition: { x: 120, y: 200 },
        width: MAESTRO_PANEL_DEFAULT_WIDTH,
      }),
    ).toEqual({ left: 100, top: 140, width: 800, height: 1120 });
  });

  it("keeps the default CSS placement when the pill was never moved", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: false,
        viewport,
        pillPosition: null,
        panelPosition: null,
        width: MAESTRO_PANEL_DEFAULT_WIDTH,
      }),
    ).toBeNull();
  });

  it("uses the dragged panel position", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: false,
        viewport,
        pillPosition: null,
        panelPosition: { x: 120, y: 200 },
        width: 400,
      }),
    ).toEqual({ left: 120, top: 200, width: 400, height: 720 });
  });

  it("clamps a dragged panel inside the viewport and below the top bar", () => {
    const frameAt = (x: number, y: number) =>
      resolveMaestroPanelFrame({
        maximized: false,
        viewport,
        pillPosition: null,
        panelPosition: { x, y },
        width: 400,
      });

    expect(frameAt(-50, -50)).toEqual({
      left: MAESTRO_VIEWPORT_MARGIN,
      top: MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
      width: 400,
      height: 720,
    });
    expect(frameAt(980, 1390)).toEqual({
      left: viewport.width - MAESTRO_VIEWPORT_MARGIN - 400,
      top: viewport.height - MAESTRO_VIEWPORT_MARGIN - 720,
      width: 400,
      height: 720,
    });
  });

  it("clamps a stored panel position when the viewport shrinks without rewriting it", () => {
    const position = { x: 900, y: 1200 };
    const wide = resolveMaestroPanelFrame({
      maximized: false,
      viewport: { width: 1400, height: 2000 },
      pillPosition: null,
      panelPosition: position,
      width: 400,
    });
    const narrow = resolveMaestroPanelFrame({
      maximized: false,
      viewport: { width: 1000, height: 800 },
      pillPosition: null,
      panelPosition: position,
      width: 400,
    });

    expect(wide).toEqual({ left: 900, top: 1200, width: 400, height: 720 });
    expect(narrow).toEqual({
      left: 1000 - MAESTRO_VIEWPORT_MARGIN - 400,
      top: 800 - MAESTRO_VIEWPORT_MARGIN - 720,
      width: 400,
      height: 720,
    });
    expect(position).toEqual({ x: 900, y: 1200 });
  });

  it("prefers the dragged panel position over the pill anchor", () => {
    expect(
      resolveMaestroPanelFrame({
        maximized: false,
        viewport,
        pillPosition: { x: 800, y: 1300 },
        panelPosition: { x: 120, y: 200 },
        width: 400,
      }),
    ).toEqual({ left: 120, top: 200, width: 400, height: 720 });
  });

  it("anchors the panel to the pill in each quadrant", () => {
    const frameFor = (x: number, y: number) =>
      resolveMaestroPanelFrame({
        maximized: false,
        viewport,
        pillPosition: { x, y },
        panelPosition: null,
        width: 400,
      });

    expect(frameFor(100, 100)).toEqual({ left: 100, top: 100, width: 400, height: 720 });
    expect(frameFor(800, 100)).toEqual({ left: 436, top: 100, width: 400, height: 720 });
    expect(frameFor(100, 1300)).toEqual({ left: 100, top: 616, width: 400, height: 720 });
    expect(frameFor(800, 1300)).toEqual({ left: 436, top: 616, width: 400, height: 720 });
  });

  it("clamps the anchored panel inside a viewport that cannot fit it, below the top bar", () => {
    const frame = resolveMaestroPanelFrame({
      maximized: false,
      viewport: { width: 600, height: 500 },
      pillPosition: { x: 300, y: 300 },
      panelPosition: null,
      width: 900,
    });

    expect(frame).toEqual({
      left: MAESTRO_VIEWPORT_MARGIN,
      top: MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN,
      width: 600 - 2 * MAESTRO_VIEWPORT_MARGIN,
      height: 500 - MAESTRO_TOP_INSET - 2 * MAESTRO_VIEWPORT_MARGIN,
    });
  });

  it("never places the compact panel above the top bar", () => {
    const frame = resolveMaestroPanelFrame({
      maximized: false,
      viewport,
      pillPosition: { x: 100, y: 8 },
      panelPosition: null,
      width: 400,
    });

    expect(frame?.top).toBe(MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN);
    expect(frame!.top).toBeGreaterThanOrEqual(MAESTRO_TOP_INSET + MAESTRO_VIEWPORT_MARGIN);
  });
});
