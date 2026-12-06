import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  MAESTRO_RUNTIME_MODE,
  type ScopedThreadRef,
} from "@kcode/contracts";
import { threadErrorText } from "@kcode/client-runtime/state/threads";
import { useNavigation } from "@react-navigation/native";
import * as Option from "effect/Option";
import { useCallback, useMemo } from "react";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { EmptyState } from "../components/ui/EmptyState";
import { LoadingScreen } from "../components/LoadingScreen";
import { connectionTone } from "../features/connection/connectionTone";
import { ThreadDetailScreen } from "../features/threads/ThreadDetailScreen";
import { projectThreadContentPresentation } from "../features/threads/threadContentPresentation";
import { resolvePreferredThreadWorktreePath } from "../features/terminal/terminalLaunchContext";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  useRemoteConnectionStatus,
  useRemoteConnections,
} from "../state/use-remote-environment-registry";
import { useThreadPendingRequestsFor } from "../state/use-thread-detail";
import { useThreadComposerStateFor } from "../state/use-thread-composer-state";
import { useThreadSelectionForRef } from "../state/use-thread-selection";
import { useThreadRequestsFor } from "../state/use-selected-thread-requests";
import type { MaestroConversation } from "./maestro-state";

/**
 * The Maestro conversation with the thread screen's feed + composer, driven by
 * an explicit thread ref. Approvals and user input are handled here too.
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
  const composer = useThreadComposerStateFor(ref, { forcedRuntimeMode: MAESTRO_RUNTIME_MODE });
  const pendingRequests = useThreadPendingRequestsFor(selection.selectedThreadDetailRef);
  const requests = useThreadRequestsFor(selection.selectedThread, pendingRequests);
  const navigation = useNavigation();
  const messages = useMessages();
  const gt = useGT();
  const { connectionState: workspaceConnectionState } = useRemoteConnectionStatus();
  const { onReconnectEnvironment } = useRemoteConnections();
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, "maestro:interrupt");
  const loadEarlierHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: "maestro:earlier-history",
    reportFailure: false,
  });

  const selectedThread = selection.selectedThread;
  const selectedThreadDetail = Option.getOrNull(selection.selectedThreadDetailState.data);
  const detailState = selection.selectedThreadDetailState;
  const connectionState =
    selection.selectedEnvironmentRuntime?.connectionState ?? workspaceConnectionState;
  const canOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );

  const threadShellWorktreePath = selectedThread?.worktreePath ?? null;
  const threadDetailWorktreePath = selectedThreadDetail?.thread.worktreePath ?? null;
  const projectWorkspaceRoot = selection.selectedThreadProject?.workspaceRoot ?? null;
  const threadCwd = useMemo(
    () =>
      resolvePreferredThreadWorktreePath({
        threadShellWorktreePath,
        threadDetailWorktreePath,
      }) ?? projectWorkspaceRoot,
    [projectWorkspaceRoot, threadDetailWorktreePath, threadShellWorktreePath],
  );

  const historyControls = useMemo(() => {
    if (selectedThread === null) return undefined;
    const history = detailState.history;
    const gaps = history.gaps ?? [];
    if (!history.hasMoreHistory && history.error === null && gaps.length === 0) {
      return undefined;
    }
    return {
      hasMoreHistory: history.hasMoreHistory,
      loading: history.loading,
      error: history.error === null ? null : threadErrorText(history.error, messages),
      gaps,
      onLoadGap: (gapSeamItemId: string) =>
        loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, gapSeamItemId },
        }),
      onLoadEarlier: () => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id },
        });
      },
      onLoadThrough: (throughEntryId: string) => {
        void loadEarlierHistory({
          environmentId: selectedThread.environmentId,
          input: { threadId: selectedThread.id, throughEntryId, detach: true },
        });
      },
    };
  }, [detailState.history, loadEarlierHistory, messages, selectedThread]);

  const onStopThread = useCallback(() => {
    if (selectedThread === null || composer.interruptibleRunId === null) return;
    return interruptTurn({
      environmentId: selectedThread.environmentId,
      input: { threadId: selectedThread.id, runId: composer.interruptibleRunId },
    });
  }, [composer.interruptibleRunId, interruptTurn, selectedThread]);

  if (selectedThread === null) {
    return (
      <View className="flex-1 bg-screen">
        {detailState.status === "empty" || detailState.status === "synchronizing" ? (
          <LoadingScreen message={gt`Opening Maestro…`} messagePlacement="above-spinner" />
        ) : (
          <View className="flex-1 justify-center px-6">
            <EmptyState
              title={gt`Maestro isn't reachable`}
              detail={
                Option.getOrNull(detailState.error) ??
                gt`Reconnect this environment to open the Maestro conversation.`
              }
              actionLabel={gt`Reconnect environment`}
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
    runtimeMode: MAESTRO_RUNTIME_MODE,
    interactionMode: composer.interactionMode ?? selectedThread.interactionMode,
  };
  const contentPresentation = projectThreadContentPresentation({
    hasDetail: selectedThreadDetail !== null,
    detailError: Option.getOrNull(detailState.error),
    detailDeleted: detailState.status === "deleted",
    connectionState,
    resolve: messages,
  });

  return (
    <View className="flex-1 bg-screen">
      <ThreadDetailScreen
        hideRuntimeSettings
        selectedThread={selectedThreadWithDraftSettings}
        selectedThreadDetailRef={selection.selectedThreadDetailRef}
        canOperateThread={canOperateThread}
        contentPresentation={contentPresentation}
        screenTone={connectionTone(connectionState, undefined, messages)}
        connectionError={selection.selectedEnvironmentRuntime?.connectionError ?? null}
        environmentLabel={selection.selectedEnvironmentConnection?.environmentLabel ?? null}
        feedbackSubmissions={composer.feedbackSubmissions}
        onDismissFeedback={composer.dismissFeedback}
        selectedThreadFeed={composer.selectedThreadFeed}
        pendingHandoff={composer.pendingHandoff}
        activityRun={composer.selectedThreadActivityRun}
        activeWorkStartedAt={composer.activeWorkStartedAt}
        runlessWorkActive={composer.runlessWorkActive}
        providerSubagentStatus={composer.providerSubagentStatus}
        extensionStatuses={composer.extensionStatuses}
        isCompacting={composer.isCompacting}
        compactBeforeSend={composer.compactBeforeSend}
        creationState={null}
        activePendingApproval={requests.activePendingApproval}
        activePendingApprovals={requests.activePendingApprovals}
        respondingApprovalId={requests.respondingApprovalId}
        activePendingUserInput={requests.activePendingUserInput}
        activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
        activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        connectionStateLabel={connectionState}
        historyControls={historyControls}
        activeThreadBusy={composer.activeThreadBusy}
        canStopThread={composer.interruptibleRunId !== null}
        queuedRunEdit={composer.queuedRunEdit}
        composerDraftKey={composer.composerDraftKey}
        followUpBehavior={composer.followUpBehavior}
        canSteerActiveTurn={composer.canSteerActiveTurn}
        isSavingQueuedEdit={composer.isSavingQueuedEdit}
        onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
        onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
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
        onAttachPreviewFile={composer.onAttachPreviewFile}
        onNativePasteText={composer.onNativePasteText}
        onRemoveDraftImage={composer.onRemoveDraftImage}
        onStopThread={onStopThread}
        onResumeQueue={null}
        offersSideChat={false}
        onSendMessage={composer.onSendMessage}
        onSendCommand={composer.onSendCommand}
        onReconnectEnvironment={() => onReconnectEnvironment(selectedThread.environmentId)}
        canSwitchThreadProvider={composer.canSwitchThreadProvider}
        onRespondToApproval={requests.onRespondToApproval}
        onSelectUserInputOption={requests.onSelectUserInputOption}
        onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmitUserInput={requests.onSubmitUserInput}
        onDismissUserInput={requests.onDismissUserInput}
      />
    </View>
  );
}
