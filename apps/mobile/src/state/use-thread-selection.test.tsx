import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@kcode/contracts";
import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

// The selection hook only needs the shapes below; mocking keeps the atom
// runtime, the connection registry, and the outbox out of this unit test.
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => ({}) }));
// React Navigation ships native bindings that cannot load in the node test env.
vi.mock("@react-navigation/native", () => ({ useRoute: () => ({ params: {} }) }));
vi.mock("./use-thread-outbox", () => ({ useThreadOutboxMessages: () => ({}) }));
vi.mock("./use-remote-environment-registry", () => ({
  useSavedRemoteConnection: () => null,
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("./entities", () => ({
  useThreadShell: (ref: ScopedThreadRef | null) =>
    ref === null
      ? null
      : ({
          id: ref.threadId,
          environmentId: ref.environmentId,
          projectId: "project",
          title: "Thread",
        } as EnvironmentThreadShell),
  useProject: () => null,
}));
vi.mock("./threads", () => ({
  useEnvironmentThread: () => ({
    data: Option.none(),
    status: "empty",
    error: Option.none(),
    page: Option.none(),
  }),
}));

import { resolveStickyThreadRef, useThreadSelectionForRef } from "./use-thread-selection";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-1"),
};

function SelectionProbe(props: { readonly threadRef: ScopedThreadRef | null }) {
  const selection = useThreadSelectionForRef(props.threadRef);
  const selectedRef = selection.selectedThreadRef;
  const shell = selection.selectedThread;
  return (
    <span>
      {selectedRef === null
        ? "ref:none"
        : `ref:${selectedRef.environmentId}:${selectedRef.threadId}`}
      {"|"}
      {shell === null ? "shell:none" : `shell:${shell.environmentId}:${shell.id}`}
    </span>
  );
}

describe("useThreadSelectionForRef", () => {
  it("resolves a selection for an explicit ref instead of route params", () => {
    expect(renderToStaticMarkup(<SelectionProbe threadRef={threadRef} />)).toBe(
      "<span>ref:env-local:thread-1|shell:env-local:thread-1</span>",
    );
  });

  it("renders an empty selection when the caller has no ref", () => {
    expect(renderToStaticMarkup(<SelectionProbe threadRef={null} />)).toBe(
      "<span>ref:none|shell:none</span>",
    );
  });

  it("treats a ref rebuilt from the same ids as the same selection", () => {
    const rebuilt = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-1"),
    };
    expect(renderToStaticMarkup(<SelectionProbe threadRef={rebuilt} />)).toBe(
      renderToStaticMarkup(<SelectionProbe threadRef={threadRef} />),
    );
  });
});

describe("resolveStickyThreadRef", () => {
  it("keeps the previous ref while the caller's ref is null", () => {
    expect(resolveStickyThreadRef({ previous: threadRef, requested: null })).toBe(threadRef);
  });

  it("prefers a new ref over the previous one", () => {
    const next: ScopedThreadRef = {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-2"),
    };
    expect(resolveStickyThreadRef({ previous: threadRef, requested: next })).toBe(next);
  });

  it("returns null when there is no previous ref and none was requested", () => {
    expect(resolveStickyThreadRef({ previous: null, requested: null })).toBeNull();
  });
});
