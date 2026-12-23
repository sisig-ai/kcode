import type { ClientViewStateEntry } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideSharedViewStateSnapshot,
  decideSharedViewStateChanged,
  initialSharedViewState,
} from "./sharedViewState.logic";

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
