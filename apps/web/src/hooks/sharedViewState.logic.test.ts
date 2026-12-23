import type {
  ClientViewStateEntry,
  ClientViewStateKey,
  ClientViewStateSetInput,
  ClientViewStateSetResult,
} from "@kcode/contracts";
import { EnvironmentId } from "@kcode/contracts";
import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  decideSharedViewStateSnapshot,
  decideSharedViewStateChanged,
  initialSharedViewState,
  type SharedViewStateRevs,
} from "./sharedViewState.logic";
import { createSharedViewStateSession } from "./sharedViewStateSession";

type WriteResult = AtomCommandResult<ClientViewStateSetResult, unknown>;
const ENTRY_KEY = "threadsSectionCollapsed" as const;
const THEME_KEY = "theme" as const;

const entry = (
  key: ClientViewStateEntry["key"],
  value: string | null,
  rev: number,
): ClientViewStateEntry => ({ key, value, rev });

describe("shared view state decisions", () => {
  it("adopts a snapshot entry on a fresh browser and never writes", () => {
    const decision = decideSharedViewStateSnapshot({
      state: initialSharedViewState(),
      entries: [entry("theme", "grove", 4), entry("threadsSectionCollapsed", "true", 5)],
      local: { theme: null, threadsSectionCollapsed: null },
      isDesktop: false,
    });

    expect(decision.adoptions).toEqual([
      { key: "theme", value: "grove" },
      { key: "threadsSectionCollapsed", value: "true" },
    ]);
    expect(decision.writes).toEqual([]);
    expect(decision.state.revs).toEqual({ theme: 4, threadsSectionCollapsed: 5 });
  });

  it("seeds only missing keys with non-empty local values on desktop", () => {
    const decision = decideSharedViewStateSnapshot({
      state: initialSharedViewState(),
      entries: [entry("theme", "grove", 7)],
      local: {
        theme: "dark",
        suitesExpanded: JSON.stringify(["local:suite"]),
        projectOrder: null,
        customThemes: "[]",
        threadsSectionCollapsed: "true",
      },
      isDesktop: true,
    });

    expect(decision.writes).toEqual([
      { key: "suitesExpanded", value: JSON.stringify(["local:suite"]), onlyIfMissing: true },
      { key: "threadsSectionCollapsed", value: "true", onlyIfMissing: true },
    ]);
    expect(decision.adoptions).toEqual([{ key: "theme", value: "grove" }]);
  });

  it("ignores an older rev for a key", () => {
    const state = {
      ...initialSharedViewState({ theme: 8 }),
      snapshotReceived: true,
    };
    const decision = decideSharedViewStateChanged({
      state,
      entry: entry("theme", "grove", 8),
      local: { theme: "dark" },
    });

    expect(decision.state).toBe(state);
    expect(decision.adoption).toBeNull();
  });

  it("forgets stored revs when the server's highest rev is lower", () => {
    const state = {
      ...initialSharedViewState({ theme: 12, projectOrder: 9 }),
      snapshotReceived: true,
    };
    const decision = decideSharedViewStateSnapshot({
      state,
      entries: [entry("theme", "grove", 2)],
      local: { theme: "dark", projectOrder: null },
      isDesktop: false,
    });

    expect(decision.resetRevs).toBe(true);
    expect(decision.state.revs).toEqual({ theme: 2 });
    expect(decision.adoptions).toEqual([{ key: "theme", value: "grove" }]);
  });

  it("adopts a differing browser snapshot entry whatever its rev", () => {
    const state = {
      ...initialSharedViewState({ theme: 8, projectOrder: 9 }),
      snapshotReceived: true,
    };
    const input = {
      state,
      entries: [entry("theme", "grove", 8), entry("projectOrder", '["a"]', 9)],
      local: { theme: "dark", projectOrder: '["a"]' },
    };

    expect(decideSharedViewStateSnapshot({ ...input, isDesktop: false }).adoptions).toEqual([
      { key: "theme", value: "grove" },
    ]);
    expect(decideSharedViewStateSnapshot({ ...input, isDesktop: true }).adoptions).toEqual([]);
  });

  it("adopts custom themes before the theme id in one snapshot", () => {
    const customThemes = JSON.stringify([
      {
        id: "nightfall",
        label: "Nightfall",
        appearance: "dark",
        colors: {},
      },
    ]);
    const decision = decideSharedViewStateSnapshot({
      state: initialSharedViewState(),
      entries: [entry("theme", "nightfall", 2), entry("customThemes", customThemes, 1)],
      local: { theme: "light", customThemes: null },
      isDesktop: false,
    });

    expect(decision.adoptions.map((adoption) => adoption.key)).toEqual(["customThemes", "theme"]);
  });

  it("writes the local value on desktop when the snapshot rev is not newer and local differs", () => {
    const state = {
      ...initialSharedViewState({ threadsSectionCollapsed: 4 }),
      snapshotReceived: true,
    };
    const decision = decideSharedViewStateSnapshot({
      state,
      entries: [entry("threadsSectionCollapsed", "false", 4)],
      local: { threadsSectionCollapsed: "true" },
      isDesktop: true,
    });

    expect(decision.adoptions).toEqual([]);
    expect(decision.writes).toEqual([{ key: "threadsSectionCollapsed", value: "true" }]);
  });

  it("lets a pending local write win over an older incoming entry", () => {
    const state = {
      ...initialSharedViewState({ theme: 1 }),
      snapshotReceived: true,
      pending: { theme: "grove" },
    };
    const decision = decideSharedViewStateChanged({
      state,
      entry: entry("theme", "dark", 2),
      local: { theme: "grove" },
    });

    expect(decision.adoption).toBeNull();
    expect(decision.state.pending).toEqual({ theme: "grove" });
  });
});

describe("shared view state session", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const setupSession = () => {
    vi.useFakeTimers();
    const local: Partial<Record<ClientViewStateKey, string | null>> = {};
    const writes: Array<ClientViewStateSetInput> = [];
    const replies: Array<(result: WriteResult) => void> = [];
    const storedRevs: SharedViewStateRevs[] = [];
    const counts = { emits: 0, themeChanges: 0, writeFailures: 0, rejectedWrites: 0 };
    const flags = { canWrite: true, connectionFailure: false, deferTheme: false };
    const session = createSharedViewStateSession({
      envId: EnvironmentId.make("env-1"),
      initialState: initialSharedViewState(),
      isDesktop: true,
      readLocal: (key) => local[key] ?? null,
      readAllLocal: () => ({ ...local }),
      canWrite: () => flags.canWrite,
      applyAdoptions: (adoptions) => {
        const deferred: ClientViewStateKey[] = [];
        for (const adoption of adoptions) {
          if (flags.deferTheme && adoption.key === "theme") deferred.push(adoption.key);
          else local[adoption.key] = adoption.value;
        }
        return deferred;
      },
      onRevs: (revs) => {
        storedRevs.push({ ...revs });
      },
      onThemeChanged: () => {
        counts.themeChanges += 1;
      },
      emitChange: () => {
        counts.emits += 1;
      },
      write: (input) => {
        const { onlyIfMissing, ...setInput } = input;
        writes.push({ ...setInput, ...(onlyIfMissing === true ? { onlyIfMissing: true } : {}) });
        return new Promise<WriteResult>((resolve) => {
          replies.push(resolve);
        });
      },
      scheduleTimer: (callback, delayMs) => setTimeout(callback, delayMs) as unknown as number,
      clearTimer: (handle) => clearTimeout(handle),
      isConnectionFailure: () => flags.connectionFailure,
      onWriteFailure: () => {
        counts.writeFailures += 1;
      },
      onRejectedWrite: () => {
        counts.rejectedWrites += 1;
      },
    });
    onTestFinished(() => session.dispose());
    return { session, local, writes, replies, storedRevs, counts, flags };
  };

  it("keeps the last local value through an in-flight write and emits accepted writes", async () => {
    const { session, local, writes, replies, counts } = setupSession();
    session.handleEvent({
      type: "snapshot",
      entries: [{ key: ENTRY_KEY, value: "false", rev: 1 }],
    });

    local[ENTRY_KEY] = "true";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual([{ key: ENTRY_KEY, value: "true" }]);

    local[ENTRY_KEY] = "false";
    session.recordLocalChange(ENTRY_KEY);
    const emittedBeforeReply = counts.emits;
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "true", rev: 2 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(local[ENTRY_KEY]).toBe("false");
    expect(counts.emits).toBeGreaterThan(emittedBeforeReply);

    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual([
      { key: ENTRY_KEY, value: "true" },
      { key: ENTRY_KEY, value: "false" },
    ]);
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "false", rev: 3 },
      }),
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toHaveLength(2);

    local[THEME_KEY] = "grove";
    session.recordLocalChange(THEME_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: THEME_KEY, value: "grove" });
    const emittedBeforeThemeReply = counts.emits;
    replies.shift()!(
      AsyncResult.success({
        entry: { key: THEME_KEY, value: "grove", rev: 4 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(counts.emits).toBeGreaterThan(emittedBeforeThemeReply);
    expect(counts.themeChanges).toBeGreaterThan(0);
    expect(session.state.pending).toEqual({});
  });

  it("retries a rejected write with the latest local value", async () => {
    const { session, local, writes, replies, counts } = setupSession();
    session.handleEvent({
      type: "snapshot",
      entries: [{ key: ENTRY_KEY, value: "false", rev: 1 }],
    });

    local[ENTRY_KEY] = "first";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: ENTRY_KEY, value: "first" });

    local[ENTRY_KEY] = "second";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(session.state.pending).toEqual({ [ENTRY_KEY]: "second" });
    replies.shift()!(AsyncResult.failure(Cause.fail(new Error("rejected"))));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({ [ENTRY_KEY]: "second" });
    expect(counts.rejectedWrites).toBe(1);

    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: ENTRY_KEY, value: "second" });
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "second", rev: 5 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
  });

  it("writes a desktop catch-up change after a snapshot", async () => {
    const { session, local, writes, replies } = setupSession();
    const entries = [
      { key: ENTRY_KEY, value: "second", rev: 5 },
      { key: THEME_KEY, value: "grove", rev: 4 },
    ];
    session.handleEvent({ type: "snapshot", entries });
    local[ENTRY_KEY] = "third";
    session.handleEvent({ type: "snapshot", entries });
    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: ENTRY_KEY, value: "third" });
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "third", rev: 6 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
    expect(
      writes.filter((write) => write.key === ENTRY_KEY && write.value === "third"),
    ).toHaveLength(1);
  });

  it("seeds missing desktop keys and keeps a local change during a seed", async () => {
    const { session, local, writes, replies, counts } = setupSession();
    const seeded = JSON.stringify(["local:suite"]);
    local.suitesExpanded = seeded;
    session.handleEvent({
      type: "snapshot",
      entries: [
        { key: ENTRY_KEY, value: "third", rev: 6 },
        { key: THEME_KEY, value: "grove", rev: 4 },
      ],
    });
    expect(writes.at(-1)).toEqual({
      key: "suitesExpanded",
      value: seeded,
      onlyIfMissing: true,
    });

    local.suitesExpanded = null;
    session.recordLocalChange("suitesExpanded");
    replies.shift()!(
      AsyncResult.success({
        entry: { key: "suitesExpanded", value: seeded, rev: 7 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(local.suitesExpanded).toBeNull();
    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: "suitesExpanded", value: null });
    replies.shift()!(
      AsyncResult.success({
        entry: { key: "suitesExpanded", value: null, rev: 8 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});

    local.projectOrder = '["p"]';
    session.handleEvent({
      type: "snapshot",
      entries: [
        { key: ENTRY_KEY, value: "third", rev: 6 },
        { key: THEME_KEY, value: "grove", rev: 4 },
        { key: "suitesExpanded", value: null, rev: 8 },
      ],
    });
    expect(writes.at(-1)).toEqual({
      key: "projectOrder",
      value: '["p"]',
      onlyIfMissing: true,
    });
    replies.shift()!(AsyncResult.failure(Cause.fail(new Error("seed failed"))));
    await vi.advanceTimersByTimeAsync(0);
    expect(counts.writeFailures).toBe(1);

    local.projectOrder = '["q"]';
    session.recordLocalChange("projectOrder");
    await vi.advanceTimersByTimeAsync(400);
    expect(writes.at(-1)).toEqual({ key: "projectOrder", value: '["q"]' });
    replies.shift()!(
      AsyncResult.success({
        entry: { key: "projectOrder", value: '["q"]', rev: 9 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
  });

  it("sends nothing when the scope is denied", async () => {
    const { session, local, writes, counts, flags } = setupSession();
    session.handleEvent({
      type: "snapshot",
      entries: [{ key: ENTRY_KEY, value: "false", rev: 1 }],
    });
    flags.canWrite = false;
    local[ENTRY_KEY] = "local-only";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual([]);
    expect(session.state.pending).toEqual({});
    session.handleEvent({
      type: "changed",
      entry: { key: ENTRY_KEY, value: "remote", rev: 2 },
    });
    expect(local[ENTRY_KEY]).toBe("remote");
    expect(counts.rejectedWrites).toBe(0);
  });

  it("drops a failed write without a toast when the scope is denied", async () => {
    const { session, local, writes, replies, counts, flags } = setupSession();
    session.handleEvent({
      type: "snapshot",
      entries: [{ key: ENTRY_KEY, value: "false", rev: 1 }],
    });
    local[ENTRY_KEY] = "true";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toHaveLength(1);
    flags.canWrite = false;
    replies.shift()!(AsyncResult.failure(Cause.fail(new Error("denied"))));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
    expect(counts.rejectedWrites).toBe(0);
  });

  it("keeps a pending change through a connection failure and writes it after the next snapshot", async () => {
    const { session, local, writes, replies, counts, flags } = setupSession();
    const entries = [{ key: ENTRY_KEY, value: "false", rev: 1 }];
    session.handleEvent({ type: "snapshot", entries });
    local[ENTRY_KEY] = "true";
    session.recordLocalChange(ENTRY_KEY);
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toHaveLength(1);
    flags.connectionFailure = true;
    replies.shift()!(AsyncResult.failure(Cause.fail(new Error("offline"))));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({ [ENTRY_KEY]: "true" });
    expect(counts.rejectedWrites).toBe(0);

    flags.connectionFailure = false;
    session.handleEvent({ type: "snapshot", entries });
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toHaveLength(2);
    expect(writes.at(-1)).toEqual({ key: ENTRY_KEY, value: "true" });
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "true", rev: 2 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
  });

  it("keeps a change recorded before the first snapshot and writes it after the snapshot", async () => {
    const { session, local, writes, replies } = setupSession();
    local[ENTRY_KEY] = "true";
    session.recordLocalChange(ENTRY_KEY);
    expect(session.state.pending).toEqual({ [ENTRY_KEY]: "true" });
    expect(writes).toEqual([]);

    session.handleEvent({
      type: "snapshot",
      entries: [{ key: ENTRY_KEY, value: "false", rev: 1 }],
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual([{ key: ENTRY_KEY, value: "true" }]);
    replies.shift()!(
      AsyncResult.success({
        entry: { key: ENTRY_KEY, value: "true", rev: 2 },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state.pending).toEqual({});
  });

  it("does not write a deferred theme back on the next snapshot", async () => {
    const { session, local, writes, storedRevs, flags } = setupSession();
    flags.deferTheme = true;
    local[THEME_KEY] = "dark";
    const entries = [
      { key: ENTRY_KEY, value: "false", rev: 1 },
      { key: THEME_KEY, value: "nightfall", rev: 2 },
    ];
    session.handleEvent({ type: "snapshot", entries });
    expect(storedRevs.at(-1)).toEqual({ [ENTRY_KEY]: 1 });
    session.handleEvent({ type: "snapshot", entries });
    await vi.advanceTimersByTimeAsync(400);
    expect(writes).toEqual([]);
    expect(storedRevs.at(-1)).toEqual({ [ENTRY_KEY]: 1 });
  });
});
