import {
  ApprovalRequestId,
  EnvironmentId,
  type ProviderApprovalDecision,
  type ScopedThreadRef,
} from "@kcode/contracts";
import { requestOlderThreadTurns, threadHasOlderTurns } from "@kcode/client-runtime/state/threads";
import { derivePendingRequests } from "@kcode/client-runtime/pending-requests";
import { useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";

import { EmptyState } from "../components/EmptyState";
import { LoadingScreen } from "../components/LoadingScreen";
import { connectionTone } from "../features/connection/connectionTone";
import { ThreadDetailScreen } from "../features/threads/ThreadDetailScreen";
import { projectThreadContentPresentation } from "../features/threads/threadContentPresentation";
import { resolvePreferredThreadWorktreePath } from "../features/terminal/terminalLaunchContext";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  useRemoteConnectionStatus,
  useRemoteConnections,
} from "../state/use-remote-environment-registry";
import { useThreadComposerStateFor } from "../state/use-thread-composer-state";
import { useThreadSelectionForRef } from "../state/use-thread-selection";
import type { MaestroConversation } from "./maestro-state";

/**
 * The Maestro conversation rendered with the same feed + composer the thread
 * screen uses, but driven by an explicit thread ref instead of route params.
 *
 * maestro: reuses `ThreadDetailScreen` unchanged. Approvals are handled (the
 * Maestro thread runs `approval-required`, so a stray edit surfaces here);
 * the user-input questionnaire is not wired yet — Maestro's toolkit never asks
 * the user a structured question, so it stays a follow-up.
 */
export function MaestroThreadSurface(props: { readonly conversation: MaestroConversation }) {
  const conversationEnvironmentId = EnvironmentId.make(props.conversation.environmentId);
  // Rebuilt from the two ids so a fresh conversation object for the same thread
  // does not resubscribe.
  const ref = useMemo<ScopedThreadRef>(
    () => ({
      environmentId: props.conversation.environmentId,
      threadId: props.conversation.threadId,
    }),
    [props.conversation.environmentId, props.conversation.threadId],
  );
  const selection = useThreadSelectionForRef(ref);
  const composer = useThreadComposerStateFor(ref);
  const navigation = useNavigation();
  const { connectionState: workspaceConnectionState } = useRemoteConnectionStatus();
  const { onReconnectEnvironment } = useRemoteConnections();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, "maestro:interrupt");
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, "maestro:approval");
  const [respondingApprovalId, setRespondingApprovalId] = useState<ApprovalRequestId | null>(null);

  const selectedThread = selection.selectedThread;
  const selectedThreadDetail = Option.getOrNull(selection.selectedThreadDetailState.data);
  const detailState = selection.selectedThreadDetailState;
  const connectionState =
    selection.selectedEnvironmentRuntime?.connectionState ?? workspaceConnectionState;

  const threadShellWorktreePath = selectedThread?.worktreePath ?? null;
  const threadDetailWorktreePath = selectedThreadDetail?.worktreePath ?? null;
  const projectWorkspaceRoot = selection.selectedThreadProject?.workspaceRoot ?? null;
  const threadCwd = useMemo(
    () =>
      resolvePreferredThreadWorktreePath({
        threadShellWorktreePath,
        threadDetailWorktreePath,
      }) ?? projectWorkspaceRoot,
    [projectWorkspaceRoot, threadDetailWorktreePath, threadShellWorktreePath],
  );

  const hasOlderTurns = threadHasOlderTurns(detailState);
  const loadingOlderTurns = detailState.page._tag === "Some" && detailState.page.value.loadingOlder;
  const loadEarlier = useMemo(() => {
    if (selectedThread === null || !hasOlderTurns) return null;
    return {
      loading: loadingOlderTurns,
      onLoadEarlier: () => {
        requestOlderThreadTurns(selectedThread.environmentId, selectedThread.id);
      },
    };
  }, [hasOlderTurns, loadingOlderTurns, selectedThread]);

  const pendingApprovals = useMemo(
    () => derivePendingRequests(selectedThreadDetail?.activities ?? []).approvals,
    [selectedThreadDetail?.activities],
  );
  const activePendingApproval = pendingApprovals[0] ?? null;

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      if (selectedThread === null) return;
      setRespondingApprovalId(requestId);
      try {
        return await respondToApproval({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, requestId, decision },
        });
      } finally {
        setRespondingApprovalId(null);
      }
    },
    [respondToApproval, selectedThread],
  );

  const onStopThread = useCallback(() => {
    if (
      selectedThread === null ||
      (selectedThread.session?.status !== "running" &&
        selectedThread.session?.status !== "starting")
    ) {
      return;
    }
    return interruptTurn({
      environmentId: selectedThread.environmentId,
      input: {
        threadId: selectedThread.id,
        ...(selectedThread.session.activeTurnId
          ? { turnId: selectedThread.session.activeTurnId }
          : {}),
      },
    });
  }, [interruptTurn, selectedThread]);

  // Nothing to answer for a structured question in v1; the composer stays the
  // only input surface, so these resolve immediately.
  const noPendingUserInput = useCallback(async () => undefined, []);

  if (selectedThread === null) {
    return (
      <View className="flex-1 bg-screen">
        {detailState.status === "empty" || detailState.status === "synchronizing" ? (
          <LoadingScreen message="Opening Maestro…" messagePlacement="above-spinner" />
        ) : (
          <View className="flex-1 justify-center px-6">
            <EmptyState
              title="Maestro isn't reachable"
              detail={
                Option.getOrNull(detailState.error) ??
                "Reconnect this environment to open the Maestro conversation."
              }
              actionLabel="Reconnect environment"
              onAction={() => onReconnectEnvironment(conversationEnvironmentId)}
            />
          </View>
        )}
      </View>
    );
  }

  const selectedThreadWithDraftSettings = {
    ...selectedThread,
    modelSelection: composer.modelSelection ?? selectedThread.modelSelection,
    runtimeMode: composer.runtimeMode ?? selectedThread.runtimeMode,
    interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
  };
  const contentPresentation = projectThreadContentPresentation({
    hasDetail: selectedThreadDetail !== null,
    detailError: Option.getOrNull(detailState.error),
    detailDeleted: detailState.status === "deleted",
    connectionState,
  });

  return (
    <View className="flex-1 bg-screen">
      <ThreadDetailScreen
        selectedThread={selectedThreadWithDraftSettings}
        contentPresentation={contentPresentation}
        screenTone={connectionTone(connectionState)}
        connectionError={selection.selectedEnvironmentRuntime?.connectionError ?? null}
        environmentLabel={selection.selectedEnvironmentConnection?.environmentLabel ?? null}
        feedbackSubmissions={composer.feedbackSubmissions}
        onDismissFeedback={composer.dismissFeedback}
        selectedThreadFeed={composer.selectedThreadFeed}
        activeWorkStartedAt={composer.activeWorkStartedAt}
        isCompacting={composer.isCompacting}
        creationState={null}
        activePendingApproval={activePendingApproval}
        respondingApprovalId={respondingApprovalId}
        activePendingUserInput={null}
        activePendingUserInputDrafts={{}}
        activePendingUserInputAnswers={null}
        respondingUserInputId={null}
        draftMessage={composer.draftMessage}
        draftAttachments={composer.draftAttachments}
        connectionStateLabel={connectionState}
        threadSyncStatus={detailState.status}
        loadEarlier={loadEarlier}
        environmentId={selectedThread.environmentId}
        projectWorkspaceRoot={projectWorkspaceRoot}
        threadCwd={threadCwd}
        selectedThreadQueueCount={composer.selectedThreadQueueCount}
        queuedMessages={composer.selectedThreadQueuedMessages}
        dispatchingMessageId={composer.dispatchingQueuedMessageId}
        serverConfig={selection.selectedEnvironmentRuntime?.serverConfig ?? null}
        usesAutomaticContentInsets={false}
        onOpenConnectionEditor={() => navigation.navigate("Connections")}
        onChangeDraftMessage={composer.onChangeDraftMessage}
        onPickDraftMedia={composer.onPickDraftMedia}
        onPickDraftFiles={composer.onPickDraftFiles}
        onNativePasteImages={composer.onNativePasteImages}
        onNativePasteText={composer.onNativePasteText}
        onRemoveDraftImage={composer.onRemoveDraftImage}
        onStopThread={onStopThread}
        onSendMessage={composer.onSendMessage}
        onReconnectEnvironment={() => onReconnectEnvironment(selectedThread.environmentId)}
        onUpdateThreadModelSelection={composer.onUpdateModelSelection}
        onUpdateThreadRuntimeMode={composer.onUpdateRuntimeMode}
        onUpdateThreadInteractionMode={composer.onUpdateInteractionMode}
        onRespondToApproval={onRespondToApproval}
        onSelectUserInputOption={() => undefined}
        onChangeUserInputCustomAnswer={() => undefined}
        onSubmitUserInput={noPendingUserInput}
        onDismissUserInput={noPendingUserInput}
      />
    </View>
  );
}
