import { describe, expect, it } from "vite-plus/test";

import { artifactDraftIsStale } from "./artifactDraft";

describe("artifact draft staleness", () => {
  it("is stale only when the loaded artifact revision is newer than the draft base", () => {
    expect(artifactDraftIsStale(3, 4)).toBe(true);
    expect(artifactDraftIsStale(3, 3)).toBe(false);
    expect(artifactDraftIsStale(4, 3)).toBe(false);
    expect(artifactDraftIsStale(3, null)).toBe(false);
    expect(artifactDraftIsStale(undefined, 4)).toBe(false);
  });
});
