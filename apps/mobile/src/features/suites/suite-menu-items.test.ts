import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-react-native";

import { suiteMenuItems, suiteRowMenuItems } from "./suite-menu-items";

const suite = {
  color: "blue",
  archivedAt: null,
  needsYou: [],
} as unknown as ScopedSuite;

const actions = {
  canUpdate: true,
  standby: false,
  onOpenThreads: () => undefined,
  onOpenArtifacts: () => undefined,
  onOpenMemories: () => undefined,
  onOpenNeedsYou: () => undefined,
  onOpenCommitments: () => undefined,
  onOpenAutonomy: () => undefined,
  onOpenIcon: () => undefined,
  onSetColor: () => undefined,
  onSetArchived: () => undefined,
};

describe("suite menu", () => {
  it("puts the Icon entry right after Color", () => {
    const ids = suiteMenuItems(suite, actions, mSource).map((item) => item.id);
    expect(ids.indexOf("icon")).toBe(ids.indexOf("color") + 1);
  });

  it("keeps the Icon entry in the row menu", () => {
    expect(suiteRowMenuItems(suite, actions, mSource).map((item) => item.id)).toContain("icon");
  });
});
