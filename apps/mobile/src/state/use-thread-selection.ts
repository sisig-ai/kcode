import { useAtomValue } from "@effect/atom-react";
import { useRoute, type RouteProp } from "@react-navigation/native";
import { useMemo, useState } from "react";
import { useMessages } from "gt-react-native";
import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@kcode/contracts";
import type {
  EnvironmentThreadStructure,
  ThreadStructure,
} from "@kcode/client-runtime/state/models";
import {
  EMPTY_THREAD_HISTORY_META,
  type EnvironmentThreadState,
  type EnvironmentThreadStatus,
  type ThreadSyncError,
} from "@kcode/client-runtime/state/threads";
import * as Option from "effect/Option";
import { presentThreadShell, type EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import {
  deriveLatestThreadRun,
  deriveThreadStructureRuntime,
} from "@kcode/client-runtime/state/thread-execution";
import { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../lib/scopedEntities";
import { useProject, useQuietThreadShell, useThreadShell } from "./entities";
import { environmentThreadDetails } from "./threads";
import {
  resolvePendingThreadCreation,
  pendingThreadCreationOutcomesAtom,
  pendingThreadCreationShell,
  selectThreadCreationDetail,
  type PendingThreadCreation,
} from "./pending-thread-creation";
import {
  useRemoteEnvironmentRuntime,
  useSavedRemoteConnection,
} from "./use-remote-environment-registry";
import { useThreadOutboxMessages } from "./use-thread-outbox";
type ThreadSelectionRouteParams = {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
};

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

const EMPTY_QUIET_THREAD_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("mobile-thread-selection-quiet:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadStatus>("empty");
const EMPTY_THREAD_ERROR_ATOM = Atom.make<Option.Option<ThreadSyncError>>(Option.none());
const EMPTY_THREAD_HISTORY_ATOM = Atom.make(EMPTY_THREAD_HISTORY_META);
const EMPTY_THREAD_SEQUENCE_ATOM = Atom.make(0);

function latestUserMessageAt(
  projection: ThreadStructure,
): OrchestrationV2ThreadShell["latestUserMessageAt"] {
  for (let index = projection.messages.length - 1; index >= 0; index -= 1) {
    const message = projection.messages[index];
    if (message?.role === "user") {
      return message.createdAt;
    }
  }

  return null;
}

function threadDetailToShell(
  environmentId: EnvironmentId,
  projection: ThreadStructure,
): EnvironmentThreadShell {
  const thread = projection.thread;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadStructureRuntime(projection);
  const pendingRequest =
    projection.runtimeRequests.find((request) => request.status === "pending") ?? null;
  const latestRunRecord = projection.runs.at(-1);
  return presentThreadShell(environmentId, {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    linkedPullRequest: thread.linkedPullRequest ?? null,
    pullRequests: thread.pullRequests,
    branchPullRequest: thread.branchPullRequest ?? null,
    activeProviderThreadId: thread.activeProviderThreadId,
    lineage: thread.lineage,
    forkedFrom: thread.forkedFrom,
    createdBy: thread.createdBy,
    creationSource: thread.creationSource,
    latestRunId: latestRun?.runId ?? null,
    activeRunId: runtime?.activeRunId ?? null,
    status: runtime?.status ?? "idle",
    pendingRuntimeRequest:
      pendingRequest === null
        ? null
        : { id: pendingRequest.id, kind: pendingRequest.kind, createdAt: pendingRequest.createdAt },
    latestVisibleMessage: null,
    latestUserMessageAt: latestUserMessageAt(projection),
    hasActionableProposedPlan: false,
    itemCount: projection.turnItems.length,
    visibleItemCount: projection.visibleTurnItems.length,
    createdAt: thread.createdAt,
    updatedAt:
      latestRunRecord?.completedAt ??
      latestRunRecord?.startedAt ??
      latestRunRecord?.requestedAt ??
      thread.createdAt,
    archivedAt: thread.archivedAt,
    settledOverride: thread.settledOverride,
    settledAt: thread.settledAt,
    unsettledAt: thread.unsettledAt,
    activeOrderKey: thread.activeOrderKey,
    autoSettleDisabledAt: thread.autoSettleDisabledAt,
    pinnedAt: thread.pinnedAt,
    pinOrderKey: thread.pinOrderKey,
    snoozedUntil: thread.snoozedUntil ?? null,
    snoozedAt: thread.snoozedAt ?? null,
    deletedAt: thread.deletedAt,
  });
}

/**
 * A null request (navigation params settling, a caller's ref clearing) must not
 * blank the thread mid-transition, so the previous ref wins until a new arrives.
 */
export function resolveStickyThreadRef(input: {
  readonly previous: ScopedThreadRef | null;
  readonly requested: ScopedThreadRef | null;
}): ScopedThreadRef | null {
  return input.requested ?? input.previous;
}

/** Stable identity for a caller that builds a fresh ref object each render. */
function useRequestedThreadRef(ref: ScopedThreadRef | null): ScopedThreadRef | null {
  const environmentId = ref?.environmentId ?? null;
  const threadId = ref?.threadId ?? null;
  return useMemo(
    () =>
      environmentId === null || threadId === null
        ? null
        : {
            environmentId: EnvironmentId.make(environmentId),
            threadId: ThreadId.make(threadId),
          },
    [environmentId, threadId],
  );
}

function useStickyThreadRef(requested: ScopedThreadRef | null): ScopedThreadRef | null {
  const [lastThreadRef, setLastThreadRef] = useState<ScopedThreadRef | null>(null);
  const selectedThreadRef = resolveStickyThreadRef({ previous: lastThreadRef, requested });
  if (requested !== null && requested !== lastThreadRef) {
    setLastThreadRef(requested);
  }
  return selectedThreadRef;
}

function useResolvedThreadSelection(
  selectedThreadRef: ScopedThreadRef | null,
  selectedThreadShell: EnvironmentThreadShell | null,
) {
  const resolve = useMessages();
  const selectedThreadKey =
    selectedThreadRef === null
      ? null
      : scopedThreadKey(selectedThreadRef.environmentId, selectedThreadRef.threadId);
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const creationOutcome = useAtomValue(pendingThreadCreationOutcomesAtom);
  const { pendingCreation, detailRef: selectedThreadDetailRef } = selectThreadCreationDetail({
    threadRef: selectedThreadRef,
    threadKey: selectedThreadKey,
    queuedMessagesByThreadKey,
    outcomes: creationOutcome,
  });
  const [previousCreation, setPreviousCreation] = useState<PendingThreadCreation | null>(null);
  const needsDetail =
    selectedThreadShell === null || pendingCreation !== null || previousCreation !== null;
  const detailRef = needsDetail ? selectedThreadDetailRef : null;
  const selectedThreadDetailStructure = useAtomValue(
    detailRef === null
      ? EMPTY_QUIET_THREAD_ATOM
      : environmentThreadDetails.quietThreadAtom(detailRef),
  );
  const selectedThreadDetail = selectedThreadDetailStructure?.projection ?? null;
  const selectedThreadDetailStatus = useAtomValue(
    detailRef === null ? EMPTY_THREAD_STATUS_ATOM : environmentThreadDetails.statusAtom(detailRef),
  );
  const selectedThreadDetailError = useAtomValue(
    detailRef === null
      ? EMPTY_THREAD_ERROR_ATOM
      : environmentThreadDetails.errorOptionAtom(detailRef),
  );
  const selectedThreadDetailHistory = useAtomValue(
    detailRef === null
      ? EMPTY_THREAD_HISTORY_ATOM
      : environmentThreadDetails.historyAtom(detailRef),
  );
  const selectedThreadDetailSequence = useAtomValue(
    detailRef === null
      ? EMPTY_THREAD_SEQUENCE_ATOM
      : environmentThreadDetails.sequenceAtom(detailRef),
  );
  // Maestro reads the route-shaped state; derive it from quiet atoms so streamed text stays out.
  const selectedThreadDetailState: EnvironmentThreadState = {
    data:
      selectedThreadDetail === null
        ? Option.none()
        : Option.some(selectedThreadDetail as unknown as OrchestrationV2ThreadProjection),
    status: selectedThreadDetailStatus,
    error: selectedThreadDetailError,
    history: selectedThreadDetailHistory,
    sequence: selectedThreadDetailSequence,
  };
  const selectedThread =
    selectedThreadShell ??
    (selectedThreadRef !== null && selectedThreadDetail !== null
      ? threadDetailToShell(selectedThreadRef.environmentId, selectedThreadDetail)
      : pendingCreation !== null
        ? pendingThreadCreationShell(pendingCreation.message, resolve)
        : null);
  const resolvedCreation = resolvePendingThreadCreation({
    threadKey: selectedThreadKey,
    pending: pendingCreation,
    previous: previousCreation,
    detail: selectedThreadDetail,
  });
  // Compare pendingCreation contents; new render-time objects would otherwise continually set state.
  const creationUnchanged =
    resolvedCreation === previousCreation ||
    (resolvedCreation !== null &&
      previousCreation !== null &&
      resolvedCreation.message === previousCreation.message &&
      resolvedCreation.outcome === previousCreation.outcome);
  if (!creationUnchanged) {
    setPreviousCreation(resolvedCreation);
  }
  const selectedThreadCreation = creationUnchanged ? previousCreation : resolvedCreation;
  const selectedProjectRef: ScopedProjectRef | null =
    selectedThread === null
      ? null
      : {
          environmentId: selectedThread.environmentId,
          projectId: selectedThread.projectId,
        };
  const selectedThreadProject = useProject(selectedProjectRef);
  const selectedEnvironmentId = selectedThread?.environmentId ?? null;
  const selectedEnvironmentConnection = useSavedRemoteConnection(selectedEnvironmentId);
  const selectedEnvironmentRuntime = useRemoteEnvironmentRuntime(selectedEnvironmentId);

  return {
    selectedThreadRef,
    selectedThread,
    /** Whether the shell rows hold the thread; `selectedThread` can also come from its detail. */
    selectedThreadListed: selectedThreadShell !== null,
    selectedThreadCreation,
    selectedThreadDetailRef,
    selectedThreadDetailState,
    selectedThreadProject,
    selectedEnvironmentConnection,
    selectedEnvironmentRuntime,
  };
}

/**
 * Resolve the full thread selection for an explicit thread ref.
 *
 * `useThreadSelection()` is the route wrapper; this variant lets a surface that
 * is not a thread route (e.g. the Maestro sheet) drive the same selection.
 */
export function useThreadSelectionForRef(
  ref: ScopedThreadRef | null,
): ReturnType<typeof useResolvedThreadSelection> {
  const requestedThreadRef = useRequestedThreadRef(ref);
  const selectedThreadRef = useStickyThreadRef(requestedThreadRef);
  const selectedThreadShell = useThreadShell(selectedThreadRef);
  return useResolvedThreadSelection(selectedThreadRef, selectedThreadShell);
}

export type ThreadSelectionState = ReturnType<typeof useResolvedThreadSelection>;

export function useThreadSelection(): ThreadSelectionState {
  const route = useRoute<RouteProp<Record<string, ThreadSelectionRouteParams | undefined>>>();
  const environmentId = firstRouteParam(route.params?.environmentId);
  const threadId = firstRouteParam(route.params?.threadId);
  const requestedThreadRef = useRequestedThreadRef(
    useMemo(
      () =>
        environmentId === null || threadId === null
          ? null
          : { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) },
      [environmentId, threadId],
    ),
  );
  const selectedThreadRef = useStickyThreadRef(requestedThreadRef);
  // Route reads use the quiet shell so streamed text does not re-render the screen.
  const selectedThreadShell = useQuietThreadShell(selectedThreadRef);
  return useResolvedThreadSelection(selectedThreadRef, selectedThreadShell);
}
