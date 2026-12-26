import { describe, expect, it } from "vite-plus/test";

import {
  canStepPreviewFind,
  INITIAL_PREVIEW_FIND_SEARCH,
  mergePreviewFindResult,
  previewFindCompletionAction,
  previewFindCountLabel,
  PreviewFindQueue,
  reducePreviewFindSearch,
  type PreviewFindRequest,
} from "./previewFindBarLogic";

describe("preview find bar logic", () => {
  it("keeps the previous fields when a platform update reports -1", () => {
    expect(
      mergePreviewFindResult({ active: 2, matches: 12 }, { activeMatchOrdinal: -1, matches: 12 }),
    ).toEqual({
      active: 2,
      matches: 12,
    });
    expect(mergePreviewFindResult(null, { activeMatchOrdinal: 1, matches: 0 })).toEqual({
      active: 1,
      matches: 0,
    });
  });

  it("formats the active/total count only while a query is present", () => {
    expect(previewFindCountLabel("", { active: 1, matches: 3 })).toBe("");
    expect(previewFindCountLabel("needle", null)).toBe("");
    expect(previewFindCountLabel("needle", { active: 2, matches: 12 })).toBe("2/12");
    expect(previewFindCountLabel("needle", { active: 0, matches: 0 })).toBe("0/0");
  });

  it("replaces the count with an error marker while a search is failing", () => {
    expect(previewFindCountLabel("needle", { active: 2, matches: 12 }, "Search failed")).toBe("-");
    expect(previewFindCountLabel("", null, "Search failed")).toBe("");
  });
});

describe("preview find request queue", () => {
  const request = (sequence: number): PreviewFindRequest => ({
    sequence,
    text: `needle ${sequence}`,
    forward: true,
    newSession: true,
  });

  it("keeps only the newest request queued behind an in-flight search", () => {
    const queue = new PreviewFindQueue();
    expect(queue.enqueue(request(1))).toBe(true);
    expect(queue.take()).toEqual(request(1));
    expect(queue.enqueue(request(2))).toBe(false);
    expect(queue.enqueue(request(3))).toBe(false);
    expect(queue.take()).toEqual(request(3));
    expect(queue.take()).toBeNull();
    queue.finish();
  });

  it("drops only the pending request when stopped", () => {
    const queue = new PreviewFindQueue();
    expect(queue.enqueue(request(1))).toBe(true);
    expect(queue.take()).toEqual(request(1));
    expect(queue.enqueue(request(2))).toBe(false);
    queue.dropPending();
    expect(queue.take()).toBeNull();
    queue.finish();
  });

  it("starts a fresh drain on the next enqueue once the loop finishes", () => {
    const queue = new PreviewFindQueue();
    expect(queue.enqueue(request(1))).toBe(true);
    expect(queue.take()).toEqual(request(1));
    queue.finish();
    expect(queue.enqueue(request(2))).toBe(true);
    expect(queue.take()).toEqual(request(2));
  });
});

describe("preview find completion action", () => {
  const completion = {
    closed: false,
    stopped: false,
    currentSequence: 2,
    requestSequence: 1,
    sessionId: "session-1",
    ownedSessionId: null,
  };

  it("keeps a superseded search's session so a later stop still clears the page", () => {
    expect(previewFindCompletionAction(completion)).toEqual({
      kind: "own",
      sessionId: "session-1",
    });
  });

  it("stops the session when the bar closed or stopped before the result arrived", () => {
    expect(previewFindCompletionAction({ ...completion, closed: true })).toEqual({
      kind: "stop",
      sessionId: "session-1",
    });
    expect(previewFindCompletionAction({ ...completion, stopped: true })).toEqual({
      kind: "stop",
      sessionId: "session-1",
    });
  });

  it("adopts the session of the latest search", () => {
    expect(previewFindCompletionAction({ ...completion, requestSequence: 2 })).toEqual({
      kind: "adopt",
      sessionId: "session-1",
    });
  });

  it("ignores a result with no session or one the bar already owns", () => {
    expect(previewFindCompletionAction({ ...completion, sessionId: null })).toEqual({
      kind: "ignore",
    });
    expect(previewFindCompletionAction({ ...completion, ownedSessionId: "session-1" })).toEqual({
      kind: "ignore",
    });
    expect(previewFindCompletionAction({ ...completion, closed: true, sessionId: null })).toEqual({
      kind: "ignore",
    });
  });
});

describe("preview find search state", () => {
  const started = reducePreviewFindSearch(INITIAL_PREVIEW_FIND_SEARCH, {
    type: "start",
    sequence: 1,
    newSession: true,
  });
  const searched = reducePreviewFindSearch(started, {
    type: "result",
    sequence: 1,
    activeMatchOrdinal: 2,
    matches: 5,
    sessionId: "session-1",
  });

  it("clears the previous count and session when a new query starts", () => {
    expect(searched).toEqual({
      sequence: 1,
      result: { active: 2, matches: 5 },
      error: null,
      sessionId: "session-1",
    });
    expect(
      reducePreviewFindSearch(searched, { type: "start", sequence: 2, newSession: true }),
    ).toEqual({
      sequence: 2,
      result: null,
      error: null,
      sessionId: null,
    });
  });

  it("allows stepping only with a live session and matches", () => {
    expect(canStepPreviewFind(searched, "needle")).toBe(true);
    expect(canStepPreviewFind(started, "needle")).toBe(false);
    expect(canStepPreviewFind(searched, "")).toBe(false);
    expect(
      canStepPreviewFind(
        reducePreviewFindSearch(searched, {
          type: "result",
          sequence: 1,
          activeMatchOrdinal: 0,
          matches: 0,
          sessionId: "session-1",
        }),
        "needle",
      ),
    ).toBe(false);
    expect(
      canStepPreviewFind(
        reducePreviewFindSearch(searched, {
          type: "failure",
          sequence: 1,
          message: "Another viewer started a new search",
          clearSession: true,
        }),
        "needle",
      ),
    ).toBe(false);
  });

  it("keeps the count and session while a step runs", () => {
    const stepped = reducePreviewFindSearch(searched, {
      type: "start",
      sequence: 2,
      newSession: false,
    });
    expect(stepped).toEqual({
      sequence: 2,
      result: { active: 2, matches: 5 },
      error: null,
      sessionId: "session-1",
    });
    expect(
      reducePreviewFindSearch(stepped, {
        type: "result",
        sequence: 2,
        activeMatchOrdinal: 3,
        matches: 5,
        sessionId: "session-1",
      }),
    ).toEqual({
      sequence: 2,
      result: { active: 3, matches: 5 },
      error: null,
      sessionId: "session-1",
    });
  });

  it("clears the count and records the error when the latest search fails", () => {
    expect(
      reducePreviewFindSearch(searched, { type: "failure", sequence: 1, message: "Search failed" }),
    ).toEqual({
      sequence: 1,
      result: null,
      error: "Search failed",
      sessionId: "session-1",
    });
  });

  it("drops the session when a failure reports it stale", () => {
    expect(
      reducePreviewFindSearch(searched, {
        type: "failure",
        sequence: 1,
        message: "Another viewer started a new search",
        clearSession: true,
      }),
    ).toEqual({
      sequence: 1,
      result: null,
      error: "Another viewer started a new search",
      sessionId: null,
    });
  });

  it("keeps the session when a step result omits it", () => {
    expect(
      reducePreviewFindSearch(searched, {
        type: "result",
        sequence: 1,
        activeMatchOrdinal: 3,
        matches: 5,
      }),
    ).toEqual({
      sequence: 1,
      result: { active: 3, matches: 5 },
      error: null,
      sessionId: "session-1",
    });
  });

  it("ignores replies and stops from a superseded search", () => {
    const current = reducePreviewFindSearch(searched, {
      type: "start",
      sequence: 2,
      newSession: true,
    });
    expect(
      reducePreviewFindSearch(current, {
        type: "result",
        sequence: 1,
        activeMatchOrdinal: 9,
        matches: 9,
        sessionId: "session-1",
      }),
    ).toBe(current);
    expect(
      reducePreviewFindSearch(current, { type: "failure", sequence: 1, message: "Search failed" }),
    ).toBe(current);
    expect(reducePreviewFindSearch(current, { type: "stop", sequence: 1 })).toBe(current);
    expect(reducePreviewFindSearch(current, { type: "stop", sequence: 2 })).toEqual({
      sequence: 2,
      result: null,
      error: null,
      sessionId: null,
    });
  });
});
