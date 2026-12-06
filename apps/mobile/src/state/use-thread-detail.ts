import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequests } from "@kcode/client-runtime/state/thread-requests";
import type { EnvironmentThreadStructure } from "@kcode/client-runtime/state/models";
import type { EnvironmentThread } from "@kcode/client-runtime/state/shell";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
} from "@kcode/contracts";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails, useEnvironmentThread } from "./threads";
import { useThreadSelection } from "./use-thread-selection";

const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("mobile-thread-projection:empty"),
);
const EMPTY_THREAD_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-thread-structure:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make<
  OrchestrationV2ThreadProjection["visibleTurnItems"]
>(Object.freeze([])).pipe(Atom.withLabel("mobile-thread-visible-turn-items:empty"));

export interface ThreadDetailTarget {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}

export function useSelectedThreadDetailState() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useEnvironmentThread(
    selectedThreadDetailRef?.environmentId ?? null,
    selectedThreadDetailRef?.threadId ?? null,
  );
}

function useThreadProjection(target: ThreadDetailTarget): EnvironmentThread | null {
  const thread = useAtomValue(
    target.environmentId === null || target.threadId === null
      ? EMPTY_THREAD_PROJECTION_ATOM
      : environmentThreadDetails.threadAtom({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
  );
  return thread !== null && thread.projection !== undefined ? thread : null;
}

/** Keeps its value through streamed text; runs, sessions, and item status still update. */
export function useQuietThreadStructure(
  ref: ScopedThreadRef | null,
): EnvironmentThreadStructure | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_STRUCTURE_ATOM : environmentThreadDetails.quietThreadAtom(ref),
  );
}

export function useThreadProjectionForRef(ref: ScopedThreadRef | null): EnvironmentThread | null {
  return useThreadProjection({
    environmentId: ref?.environmentId ?? null,
    threadId: ref?.threadId ?? null,
  });
}

export function useSelectedThreadProjection(): EnvironmentThread | null {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadProjectionForRef(selectedThreadDetailRef);
}

function useThreadVisibleTurnItems(
  target: ThreadDetailTarget,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const items = useAtomValue(
    target.environmentId === null || target.threadId === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.visibleTurnItemsAtom({
          environmentId: target.environmentId,
          threadId: target.threadId,
        }),
  );
  return Array.isArray(items) ? items : [];
}

export function useThreadVisibleTurnItemsForRef(
  ref: ScopedThreadRef | null,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  return useThreadVisibleTurnItems({
    environmentId: ref?.environmentId ?? null,
    threadId: ref?.threadId ?? null,
  });
}

export function useSelectedThreadVisibleTurnItems(): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadVisibleTurnItemsForRef(selectedThreadDetailRef);
}

const EMPTY_WORKTREE_PATH_ATOM = Atom.make<string | null>(null);
const EMPTY_PENDING_REQUESTS_ATOM = Atom.make<PendingThreadRequests | null>(null);

export function useThreadWorktreePath(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_WORKTREE_PATH_ATOM : environmentThreadDetails.worktreePathAtom(ref),
  );
}

export function useSelectedThreadWorktreePath() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadWorktreePath(selectedThreadDetailRef);
}

export function useThreadPendingRequestsFor(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_PENDING_REQUESTS_ATOM : environmentThreadDetails.pendingRequestsAtom(ref),
  );
}

export function useSelectedThreadPendingRequests() {
  const { selectedThreadDetailRef } = useThreadSelection();
  return useThreadPendingRequestsFor(selectedThreadDetailRef);
}
