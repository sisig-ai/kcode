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
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  decideSharedViewStateSnapshot,
  decideSharedViewStateChanged,
  initialSharedViewState,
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

  it("keeps the last local value through an in-flight write and emits accepted writes", async () => {
    vi.useFakeTimers();
    const local: Partial<Record<ClientViewStateKey, string | null>> = {};
    const writes: Array<ClientViewStateSetInput> = [];
    const replies: Array<(result: WriteResult) => void> = [];
    let emitCount = 0;
    let themeChanges = 0;
    let canWrite = true;
    let writeFailures = 0;
    let rejectedWrites = 0;
    const session = createSharedViewStateSession({
      envId: EnvironmentId.make("env-1"),
      initialState: initialSharedViewState(),
      isDesktop: true,
      readLocal: (key) => local[key] ?? null,
      readAllLocal: () => ({ ...local }),
      canWrite: () => canWrite,
      applyAdoptions: (adoptions) => {
        for (const adoption of adoptions) local[adoption.key] = adoption.value;
      },
      onRevs: () => {},
      onThemeChanged: () => {
        themeChanges += 1;
      },
      emitChange: () => {
        emitCount += 1;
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
      isConnectionFailure: () => false,
      onWriteFailure: () => {
        writeFailures += 1;
      },
      onRejectedWrite: () => {
        rejectedWrites += 1;
      },
    });
    try {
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
      const emittedBeforeReply = emitCount;
      replies.shift()!(
        AsyncResult.success({
          entry: { key: ENTRY_KEY, value: "true", rev: 2 },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(local[ENTRY_KEY]).toBe("false");
      expect(emitCount).toBeGreaterThan(emittedBeforeReply);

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
      const emittedBeforeThemeReply = emitCount;
      replies.shift()!(
        AsyncResult.success({
          entry: { key: THEME_KEY, value: "grove", rev: 4 },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(emitCount).toBeGreaterThan(emittedBeforeThemeReply);
      expect(themeChanges).toBeGreaterThan(0);
      expect(session.state.pending).toEqual({});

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

      await vi.advanceTimersByTimeAsync(400);
      expect(writes.at(-1)).toEqual({ key: ENTRY_KEY, value: "second" });
      replies.shift()!(
        AsyncResult.success({
          entry: { key: ENTRY_KEY, value: "second", rev: 5 },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(session.state.pending).toEqual({});

      local[ENTRY_KEY] = "third";
      session.handleEvent({
        type: "snapshot",
        entries: [
          { key: ENTRY_KEY, value: "second", rev: 5 },
          { key: THEME_KEY, value: "grove", rev: 4 },
        ],
      });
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
    } finally {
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
      expect(writeFailures).toBe(1);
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
      const writesBeforeDenied = writes.length;
      const rejectedBeforeDenied = rejectedWrites;
      canWrite = false;
      local[ENTRY_KEY] = "local-only";
      session.recordLocalChange(ENTRY_KEY);
      await vi.advanceTimersByTimeAsync(400);
      expect(writes).toHaveLength(writesBeforeDenied);
      expect(session.state.pending).toEqual({});
      session.handleEvent({
        type: "changed",
        entry: { key: ENTRY_KEY, value: "remote", rev: 7 },
      });
      expect(local[ENTRY_KEY]).toBe("remote");
      expect(rejectedWrites).toBe(rejectedBeforeDenied);
      session.dispose();
    }
  });
});
