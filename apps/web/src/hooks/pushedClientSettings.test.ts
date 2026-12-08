import { describe, expect, it, vi } from "vite-plus/test";

import {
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
