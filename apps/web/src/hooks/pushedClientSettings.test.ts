import { describe, expect, it, vi } from "vite-plus/test";

import {
  desktopViewSettingsToApply,
  pushedClientSettingsToApply,
  readAppliedPushedClientSettings,
  writeAppliedPushedClientSettings,
} from "./pushedClientSettings";

const SET_AT = "2026-12-08T00:00:00.000Z";

describe("pushed client settings", () => {
  it("applies an entry it has not applied yet", () => {
    expect(
      pushedClientSettingsToApply({
        pushed: { diffIgnoreWhitespace: { value: true, setAt: SET_AT } },
        applied: {},
      }),
    ).toEqual({
      patch: { diffIgnoreWhitespace: true },
      applied: { diffIgnoreWhitespace: SET_AT },
      invalidKeys: [],
    });
  });

  it("skips an entry whose set time it already applied", () => {
    const applied = { diffIgnoreWhitespace: SET_AT };
    const decision = pushedClientSettingsToApply({
      pushed: { diffIgnoreWhitespace: { value: true, setAt: SET_AT } },
      applied,
    });
    expect(decision).toEqual({ patch: {}, applied, invalidKeys: [] });
    // Same map, so the caller skips rewriting local storage.
    expect(decision.applied).toBe(applied);
  });

  it("re-applies a newer set time for the same key", () => {
    expect(
      pushedClientSettingsToApply({
        pushed: { diffIgnoreWhitespace: { value: false, setAt: "2026-12-08T01:00:00.000Z" } },
        applied: { diffIgnoreWhitespace: SET_AT },
      }),
    ).toEqual({
      patch: { diffIgnoreWhitespace: false },
      applied: { diffIgnoreWhitespace: "2026-12-08T01:00:00.000Z" },
      invalidKeys: [],
    });
  });

  it("marks an invalid value applied without patching it", () => {
    expect(
      pushedClientSettingsToApply({
        pushed: { diffIgnoreWhitespace: { value: "yes", setAt: SET_AT } },
        applied: {},
      }),
    ).toEqual({
      patch: {},
      applied: { diffIgnoreWhitespace: SET_AT },
      invalidKeys: ["diffIgnoreWhitespace"],
    });
  });
});

describe("desktop view settings", () => {
  it.each([
    {
      label: "applies a desktop value on first adoption",
      desktop: { chatWidth: "wide" },
      applied: {},
      patch: { chatWidth: "wide" },
      appliedAfter: { chatWidth: '"wide"' },
      invalidKeys: [],
    },
    {
      label: "keeps a local change while the desktop value is unchanged",
      desktop: { chatWidth: "wide" },
      applied: { chatWidth: '"wide"' },
      patch: {},
      appliedAfter: { chatWidth: '"wide"' },
      invalidKeys: [],
    },
    {
      label: "applies a desktop change again",
      desktop: { chatWidth: "full" },
      applied: { chatWidth: '"wide"' },
      patch: { chatWidth: "full" },
      appliedAfter: { chatWidth: '"full"' },
      invalidKeys: [],
    },
    {
      label: "returns an applied key to its default when the desktop removes it",
      desktop: {},
      applied: { chatWidth: '"wide"' },
      patch: { chatWidth: "comfortable" },
      appliedAfter: { chatWidth: '"comfortable"' },
      invalidKeys: [],
    },
    {
      label: "ignores an invalid desktop value",
      desktop: { chatWidth: "enormous" },
      applied: {},
      patch: {},
      appliedAfter: { chatWidth: '"enormous"' },
      invalidKeys: ["chatWidth"],
    },
  ])("$label", ({ desktop, applied, patch, appliedAfter, invalidKeys }) => {
    expect(desktopViewSettingsToApply({ desktop, applied })).toEqual({
      patch,
      applied: appliedAfter,
      invalidKeys,
    });
  });
});

describe("applied set time storage", () => {
  const stubStorage = () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });
    return store;
  };

  it("keeps each environment's applied map separate", () => {
    stubStorage();
    try {
      expect(writeAppliedPushedClientSettings("env-a", { diffIgnoreWhitespace: SET_AT })).toBe(
        true,
      );
      expect(readAppliedPushedClientSettings("env-a")).toEqual({
        diffIgnoreWhitespace: SET_AT,
      });
      expect(readAppliedPushedClientSettings("env-b")).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads an unreadable map as empty", () => {
    const store = stubStorage();
    try {
      store.set("kcode:pushed-client-settings-applied:v1:env-a", "not json");
      expect(readAppliedPushedClientSettings("env-a")).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
