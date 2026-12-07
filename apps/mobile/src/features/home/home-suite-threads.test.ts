import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { describe, expect, it } from "vite-plus/test";

import { homeThreadsForList } from "./home-suite-threads";

const thread = (environmentId: string, id: string) =>
  ({ environmentId, id }) as unknown as EnvironmentThreadShell;

describe("homeThreadsForList", () => {
  const threads = [thread("env-a", "one"), thread("env-a", "two"), thread("env-b", "three")];

  it("keeps every thread when nothing is a Suite member", () => {
    expect(homeThreadsForList(threads, new Set(), false)).toBe(threads);
  });

  it("drops Suite members from the regular groups", () => {
    expect(homeThreadsForList(threads, new Set(["env-a:two"]), false)).toEqual([
      threads[0],
      threads[2],
    ]);
  });

  it("keeps Suite members in a search, where the results are one flat list", () => {
    expect(homeThreadsForList(threads, new Set(["env-a:two"]), true)).toBe(threads);
  });
});
