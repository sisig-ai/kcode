import { describe, expect, it } from "@effect/vitest";

import {
  SWEEP_REQUEST_WAIT_MS,
  SWEEP_STALL_MS,
  SUITE_TURN_OUTCOME_SCHEMA,
  commitmentConditions,
  decodeTurnOutcome,
  isInQuietHours,
  isoAt,
  needsYouDrafts,
  pullRequestPrefix,
  shouldNotify,
  threadConditions,
  threadLink,
  wakeBlocker,
  wakeMessage,
  type SweepCondition,
  type SweepThread,
} from "./sweep.ts";

const thread = (overrides: Partial<SweepThread> = {}): SweepThread => ({
  environmentId: "env-1",
  threadId: "thread-1",
  title: "Ship the release",
  status: "idle",
  activeRunId: null,
  latestRunId: "run-1",
  lastProgressAt: "2026-03-01T11:00:00.000Z",
  settled: false,
  pendingRequest: null,
  pullRequests: [],
  ...overrides,
});

const NOW = Date.parse("2026-03-01T12:00:00.000Z");

describe("isInQuietHours", () => {
  it("handles a window that crosses midnight in Asia/Manila", () => {
    const quiet = { start: "22:00", end: "07:00", timeZone: "Asia/Manila" };
    // 2026-01-15T15:20:00Z is 23:20 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T15:20:00Z"))).toBe(true);
    // 2026-01-14T22:30:00Z is 06:30 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-14T22:30:00Z"))).toBe(true);
    // 2026-01-14T23:00:00Z is exactly 07:00 in Manila, the end of the window.
    expect(isInQuietHours(quiet, Date.parse("2026-01-14T23:00:00Z"))).toBe(false);
    // 2026-01-15T04:00:00Z is 12:00 in Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T04:00:00Z"))).toBe(false);
    // 2026-01-15T14:00:00Z is exactly 22:00 in Manila, the start of the window.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T14:00:00Z"))).toBe(true);
  });

  it("follows daylight saving time in America/New_York", () => {
    const quiet = { start: "22:00", end: "07:00", timeZone: "America/New_York" };
    // Winter: 2026-01-15T04:30:00Z is 23:30 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T04:30:00Z"))).toBe(true);
    // Winter: 2026-01-15T11:59:00Z is 06:59 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T11:59:00Z"))).toBe(true);
    // Winter: 2026-01-15T13:00:00Z is 08:00 EST.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T13:00:00Z"))).toBe(false);
    // Summer: 2026-07-16T02:30:00Z is 22:30 EDT, and 2026-07-16T12:00:00Z is 08:00 EDT.
    expect(isInQuietHours(quiet, Date.parse("2026-07-16T02:30:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-07-16T12:00:00Z"))).toBe(false);
  });

  it("handles a window inside one day", () => {
    const quiet = { start: "09:00", end: "17:00", timeZone: "Asia/Manila" };
    // 02:00Z is 10:00 Manila; 01:00Z is 09:00 Manila; 09:00Z is 17:00 Manila.
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T02:00:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T01:00:00Z"))).toBe(true);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T09:00:00Z"))).toBe(false);
    expect(isInQuietHours(quiet, Date.parse("2026-01-15T00:59:00Z"))).toBe(false);
  });

  it("treats a missing, equal, or invalid window as no quiet hours", () => {
    expect(isInQuietHours(null, NOW)).toBe(false);
    expect(isInQuietHours({ start: "07:00", end: "07:00", timeZone: "Asia/Manila" }, NOW)).toBe(
      false,
    );
    expect(isInQuietHours({ start: "22:00", end: "07:00", timeZone: "Not/AZone" }, NOW)).toBe(
      false,
    );
    expect(isInQuietHours({ start: "22:00", end: "07:00", timeZone: "" }, NOW)).toBe(false);
  });
});

describe("commitmentConditions", () => {
  it("reports due and retry times that have passed", () => {
    const conditions = commitmentConditions(
      [
        {
          id: "c1",
          outcome: "Ship the release",
          state: "open",
          dueAt: "2026-03-01T11:30:00.000Z",
          retryAt: "2026-03-01T10:00:00.000Z",
        },
        {
          id: "c2",
          outcome: "Later",
          state: "waiting_user",
          dueAt: "2026-03-02T11:30:00.000Z",
          retryAt: null,
        },
      ],
      NOW,
    );
    expect(conditions.map((condition) => condition.key)).toEqual([
      "due:c1:2026-03-01T11:30:00.000Z",
      "retry:c1:2026-03-01T10:00:00.000Z",
    ]);
    const due = conditions[0] as SweepCondition;
    expect(due.kind).toBe("due");
    expect(due.label).toBe('Commitment "Ship the release" is past its due time.');
    expect(due.since).toBe("2026-03-01T11:30:00.000Z");
    expect(conditions[1]?.kind).toBe("retry");
    expect(conditions[1]?.label).toBe('Commitment "Ship the release" is ready to try again.');
  });

  it("skips closed commitments and unparseable times", () => {
    expect(
      commitmentConditions(
        [
          {
            id: "done",
            outcome: "Done",
            state: "done",
            dueAt: "2026-03-01T00:00:00.000Z",
            retryAt: "2026-03-01T00:00:00.000Z",
          },
          {
            id: "dropped",
            outcome: "Dropped",
            state: "dropped",
            dueAt: "2026-03-01T00:00:00.000Z",
            retryAt: "2026-03-01T00:00:00.000Z",
          },
          {
            id: "garbage",
            outcome: "Garbage",
            state: "open",
            dueAt: "not a date",
            retryAt: "2026-13-45",
          },
        ],
        NOW,
      ),
    ).toEqual([]);
  });
});

describe("threadLink", () => {
  it("links a thread in the v2 scheme", () => {
    expect(threadLink({ environmentId: "env-1", threadId: "thread-1", title: "Ship" })).toBe(
      "[Ship](kcode-thread://v2/env-1/thread-1)",
    );
  });
});

describe("threadConditions", () => {
  it("reports a question after the wait threshold", () => {
    const conditions = threadConditions(
      [
        thread({
          pendingRequest: {
            id: "req-1",
            kind: "user_input",
            createdAt: isoAt(NOW - 11 * 60_000),
          },
        }),
      ],
      NOW,
    );
    expect(conditions).toEqual([
      {
        key: "question:req-1",
        kind: "question",
        label:
          "[Ship the release](kcode-thread://v2/env-1/thread-1) has waited 11 min for an answer.",
        since: isoAt(NOW - 11 * 60_000),
      },
    ]);
    expect(
      threadConditions(
        [
          thread({
            pendingRequest: {
              id: "req-1",
              kind: "user_input",
              createdAt: isoAt(NOW - SWEEP_REQUEST_WAIT_MS + 60_000),
            },
          }),
        ],
        NOW,
      ),
    ).toEqual([]);
  });

  it("reports an approval and ignores silent request kinds", () => {
    const createdAt = isoAt(NOW - 10 * 60_000);
    expect(
      threadConditions(
        [thread({ pendingRequest: { id: "req-2", kind: "tool_approval", createdAt } })],
        NOW,
      ),
    ).toEqual([
      {
        key: "approval:req-2",
        kind: "approval",
        label:
          "[Ship the release](kcode-thread://v2/env-1/thread-1) has waited 10 min for an approval.",
        since: createdAt,
      },
    ]);
    for (const kind of ["auth_refresh", "dynamic_tool_call"]) {
      expect(
        threadConditions([thread({ pendingRequest: { id: "req-3", kind, createdAt } })], NOW),
      ).toEqual([]);
    }
  });

  it("reports a stalled active run", () => {
    const conditions = threadConditions(
      [
        thread({
          status: "running",
          activeRunId: "run-active",
          lastProgressAt: isoAt(NOW - SWEEP_STALL_MS - 5 * 60_000),
        }),
      ],
      NOW,
    );
    expect(conditions).toHaveLength(1);
    expect(conditions[0]?.key).toBe("stalled:thread-1:run-active");
    expect(conditions[0]?.kind).toBe("stalled");
    expect(conditions[0]?.label).toBe(
      "[Ship the release](kcode-thread://v2/env-1/thread-1) has made no progress for 35 min.",
    );
    expect(conditions[0]?.since).toBe(isoAt(NOW - SWEEP_STALL_MS - 5 * 60_000));
  });

  it("does not call a thread stalled while it waits on a request or is fresh", () => {
    const stalled = {
      status: "running",
      activeRunId: "run-active",
      lastProgressAt: isoAt(NOW - SWEEP_STALL_MS - 60_000),
    };
    expect(
      threadConditions(
        [
          thread({
            ...stalled,
            pendingRequest: {
              id: "req-1",
              kind: "user_input",
              createdAt: isoAt(NOW - 60_000),
            },
          }),
        ],
        NOW,
      ),
    ).toEqual([]);
    expect(threadConditions([thread({ ...stalled, status: "idle" })], NOW)).toEqual([]);
    expect(threadConditions([thread({ ...stalled, activeRunId: null })], NOW)).toEqual([]);
    expect(
      threadConditions([thread({ ...stalled, lastProgressAt: isoAt(NOW - 60_000) })], NOW),
    ).toEqual([]);
  });

  it("reports every visible pull request state", () => {
    const conditions = threadConditions(
      [thread({ pullRequests: [{ key: "owner/repo#12", state: "merged" }] })],
      NOW,
    );
    expect(conditions).toEqual([
      {
        key: "pr:thread-1:owner/repo#12:merged",
        kind: "pull_request",
        label:
          "[Ship the release](kcode-thread://v2/env-1/thread-1): pull request owner/repo#12 is now merged.",
        since: isoAt(NOW),
      },
    ]);
  });

  it("keeps the pull request key prefix for sighting comparisons", () => {
    expect(pullRequestPrefix("pr:thread-1:owner/repo#12:open")).toBe("pr:thread-1:owner/repo#12:");
    expect(pullRequestPrefix("pr:thread:a:b:github:o/r#3:merged")).toBe(
      "pr:thread:a:b:github:o/r#3:",
    );
  });
});

describe("wakeBlocker", () => {
  const base = {
    archived: false,
    enabled: true,
    paused: false,
    dailyLimit: 12,
    quietHours: null,
    outstandingTurn: false,
    turnsInLastDay: 0,
    pendingCount: 3,
    nowMs: NOW,
  };

  it("checks blockers in order", () => {
    expect(wakeBlocker({ ...base, archived: true, enabled: false })).toBe("archived");
    expect(wakeBlocker({ ...base, enabled: false, paused: true })).toBe("disabled");
    expect(wakeBlocker({ ...base, paused: true, outstandingTurn: true })).toBe("paused");
    expect(wakeBlocker({ ...base, outstandingTurn: true, turnsInLastDay: 12 })).toBe("outstanding");
    expect(
      wakeBlocker({
        ...base,
        turnsInLastDay: 12,
        quietHours: { start: "00:00", end: "23:59", timeZone: "UTC" },
      }),
    ).toBe("limit");
  });

  it("limits at exactly the daily limit", () => {
    expect(wakeBlocker({ ...base, dailyLimit: 12, turnsInLastDay: 11 })).toBeNull();
    expect(wakeBlocker({ ...base, dailyLimit: 12, turnsInLastDay: 12 })).toBe("limit");
  });

  it("blocks quiet hours and empty sweeps", () => {
    expect(
      wakeBlocker({
        ...base,
        quietHours: { start: "00:00", end: "13:00", timeZone: "UTC" },
      }),
    ).toBe("quiet");
    expect(wakeBlocker({ ...base, pendingCount: 0 })).toBe("nothing_due");
    expect(wakeBlocker(base)).toBeNull();
  });
});

describe("decodeTurnOutcome", () => {
  it("accepts the schema's shape", () => {
    expect(
      decodeTurnOutcome({ outcome: "acted", summary: "  Replied to the question.  " }),
    ).toEqual({ outcome: "acted", summary: "Replied to the question.", checked: [] });
    expect(
      decodeTurnOutcome({
        outcome: "nothing",
        summary: "Nothing due.",
        checked: ["commitments", 7, null, "threads"],
      }),
    ).toEqual({ outcome: "nothing", summary: "Nothing due.", checked: ["commitments", "threads"] });
  });

  it("trims to the schema's limits", () => {
    const decoded = decodeTurnOutcome({
      outcome: "needs_user",
      summary: "x".repeat(600),
      checked: Array.from({ length: 25 }, (_, index) => `item-${index}`),
    });
    expect(decoded?.summary).toHaveLength(500);
    expect(decoded?.checked).toHaveLength(20);
  });

  it("rejects any other shape", () => {
    for (const value of [
      null,
      undefined,
      42,
      "acted",
      [],
      {},
      { outcome: "acted" },
      { summary: "No outcome." },
      { outcome: "maybe", summary: "Bad outcome." },
      { outcome: "acted", summary: 12 },
      { outcome: "acted", summary: "ok", checked: "nope" },
      { outcome: "acted", summary: "ok", extra: true },
    ]) {
      expect(decodeTurnOutcome(value)).toBeNull();
    }
  });

  it("publishes a strict JSON schema", () => {
    expect(SUITE_TURN_OUTCOME_SCHEMA).toMatchObject({
      type: "object",
      required: ["outcome", "summary"],
      additionalProperties: false,
    });
    expect(
      (SUITE_TURN_OUTCOME_SCHEMA.properties as Record<string, { enum?: ReadonlyArray<string> }>)
        .outcome?.enum,
    ).toEqual(["nothing", "acted", "needs_user"]);
  });
});

describe("wakeMessage", () => {
  const instruction =
    'Act only inside the Suite goal. You may launch or steer threads and answer a member thread\'s question. You may not approve, merge, or push. When you are done, call kcode_submit_output once with outcome "nothing" (nothing to do), "acted" (you handled it), or "needs_user" (the user must decide), a one-line summary, and the list of what you checked. Do not write a reply beyond one short line.';

  it("lists the reasons for a normal wake", () => {
    expect(wakeMessage(["Ship the release is due.", "A thread stalled."], false)).toBe(
      [
        "Background check from the server.",
        "Due now:",
        "- Ship the release is due.",
        "- A thread stalled.",
        instruction,
      ].join("\n"),
    );
  });

  it("says so when the server was offline", () => {
    const message = wakeMessage(["Ship the release is due."], true);
    expect(message.split("\n")[0]).toBe(
      "Background check from the server. The server was offline, so this check covers everything that came due meanwhile.",
    );
    expect(message.endsWith(instruction)).toBe(true);
  });
});

describe("needsYouDrafts", () => {
  it("lists thread decisions without a wait threshold", () => {
    const drafts = needsYouDrafts({
      threads: [
        thread({
          pendingRequest: {
            id: "req-1",
            kind: "user_input",
            createdAt: "2026-03-01T11:59:00.000Z",
          },
        }),
        thread({
          threadId: "thread-2",
          title: "Deploy",
          pendingRequest: {
            id: "req-2",
            kind: "tool_approval",
            createdAt: "2026-03-01T11:58:00.000Z",
          },
        }),
        thread({
          threadId: "thread-3",
          pendingRequest: {
            id: "req-3",
            kind: "auth_refresh",
            createdAt: "2026-03-01T11:57:00.000Z",
          },
        }),
      ],
      waitingCommitments: [],
      needsUserTurns: [],
    });
    expect(drafts.map((draft) => draft.id)).toEqual(["approval:req-2", "question:req-1"]);
    expect(drafts[1]).toEqual({
      id: "question:req-1",
      kind: "question",
      title: "Ship the release asks a question",
      detail: null,
      threadEnvironmentId: "env-1",
      threadId: "thread-1",
      commitmentId: null,
      activityId: null,
      since: "2026-03-01T11:59:00.000Z",
    });
    expect(drafts[0]?.kind).toBe("approval");
    expect(drafts[0]?.title).toBe("Deploy needs an approval");
  });

  it("lists failed threads that are not settled", () => {
    const drafts = needsYouDrafts({
      threads: [
        thread({ status: "failed", latestRunId: null, lastProgressAt: null }),
        thread({ threadId: "thread-2", status: "failed", settled: true }),
      ],
      waitingCommitments: [],
      needsUserTurns: [],
    });
    expect(drafts).toEqual([
      {
        id: "failed:thread-1:unknown",
        kind: "failed",
        title: "Ship the release failed",
        detail: null,
        threadEnvironmentId: "env-1",
        threadId: "thread-1",
        commitmentId: null,
        activityId: null,
        since: isoAt(0),
      },
    ]);
  });

  it("walks waiting commitments but keeps one item per thread decision", () => {
    const drafts = needsYouDrafts({
      threads: [
        thread({
          pendingRequest: {
            id: "req-1",
            kind: "tool_approval",
            createdAt: "2026-03-01T11:00:00.000Z",
          },
        }),
      ],
      waitingCommitments: [
        {
          id: "c1",
          outcome: "Ship the release",
          threadEnvironmentId: "env-1",
          threadId: "thread-1",
          updatedAt: "2026-03-01T10:00:00.000Z",
          evidence: "Waiting on the reviewer.",
          resolution: "ignored",
        },
        {
          id: "c2",
          outcome: "Ping the designer",
          threadEnvironmentId: "env-1",
          threadId: null,
          updatedAt: "2026-03-01T09:00:00.000Z",
        },
      ],
      needsUserTurns: [],
    });
    expect(drafts.map((draft) => draft.id)).toEqual(["commitment:c2", "approval:req-1"]);
    expect(drafts[0]).toEqual({
      id: "commitment:c2",
      kind: "waiting_user",
      title: "Ping the designer",
      detail: null,
      threadEnvironmentId: "env-1",
      threadId: null,
      commitmentId: "c2",
      activityId: null,
      since: "2026-03-01T09:00:00.000Z",
    });
  });

  it("uses evidence, then resolution, for a waiting commitment's detail", () => {
    const drafts = needsYouDrafts({
      threads: [],
      waitingCommitments: [
        {
          id: "c1",
          outcome: "One",
          threadEnvironmentId: null,
          threadId: null,
          updatedAt: "2026-03-01T10:00:00.000Z",
          evidence: "Evidence",
          resolution: "Resolution",
        },
        {
          id: "c2",
          outcome: "Two",
          threadEnvironmentId: null,
          threadId: null,
          updatedAt: "2026-03-01T10:00:00.000Z",
          resolution: "Resolution only",
        },
      ],
      needsUserTurns: [],
    });
    expect(drafts.map((draft) => draft.detail)).toEqual(["Evidence", "Resolution only"]);
  });

  it("lists needs_user turns and dedupes by id", () => {
    const drafts = needsYouDrafts({
      threads: [],
      waitingCommitments: [],
      needsUserTurns: [
        { id: "turn-2", summary: "Pick a launch date", recordedAt: "2026-03-01T11:30:00.000Z" },
        { id: "turn-1", summary: null, recordedAt: "2026-03-01T11:00:00.000Z" },
        { id: "turn-2", summary: "Again", recordedAt: "2026-03-01T11:30:00.000Z" },
      ],
    });
    expect(drafts.map((draft) => [draft.id, draft.title])).toEqual([
      ["turn:turn-1", "The Suite needs you"],
      ["turn:turn-2", "Pick a launch date"],
    ]);
    expect(drafts[1]?.kind).toBe("needs_user");
    expect(drafts[1]?.activityId).toBe("turn-2");
    expect(drafts[1]?.since).toBe("2026-03-01T11:30:00.000Z");
  });
});

describe("shouldNotify", () => {
  const attention = { notifyApprovals: true, notifyFailures: true };

  it("notifies approvals even in quiet hours", () => {
    expect(shouldNotify("approval", attention, true)).toBe(true);
    expect(shouldNotify("approval", { ...attention, notifyApprovals: false }, false)).toBe(false);
  });

  it("notifies failures only outside quiet hours", () => {
    expect(shouldNotify("failed", attention, false)).toBe(true);
    expect(shouldNotify("failed", attention, true)).toBe(false);
    expect(shouldNotify("failed", { ...attention, notifyFailures: false }, false)).toBe(false);
  });

  it("never notifies the rest", () => {
    for (const kind of ["question", "waiting_user", "needs_user"] as const) {
      expect(shouldNotify(kind, attention, false)).toBe(false);
    }
  });
});
