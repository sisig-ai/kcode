import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  [WS_METHODS.previewCaptureScreenshot]: AuthPreviewOperateScope,
  [WS_METHODS.previewFindInPage]: AuthPreviewOperateScope,
  [WS_METHODS.previewStopFindInPage]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  // Forgetting a fact changes what Maestro remembers, as running it does.
  [WS_METHODS.maestroForgetMemory]: AuthOrchestrationOperateScope,
  // A Suite is a running coordinator and its record, so changing it is running it.
  [WS_METHODS.suitesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesRemoveThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWriteArtifact]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesDeleteArtifact]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesForgetMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWriteMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesUndoMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesUpdateCommitment]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesDismissNeedsYou]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWriteMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeForgetMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeUndoMemory]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWriteArtifact]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeDeleteArtifact]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeImportSnapshot]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiSetSchedule]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiSynthesize]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiLint]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiApplyRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiRejectRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectKnowledgeWikiUndoRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationUndoRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationApplyLosslessSet]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationApproveProposal]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationDismissProposal]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationApproveAllProposals]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationEraseJournalEntry]: AuthOrchestrationOperateScope,
  [WS_METHODS.memoryConsolidationRunNow]: AuthOrchestrationOperateScope,
  // A wiki run reads the Suite's sources and writes pages, as the Suite agent's own work does.
  [WS_METHODS.suitesWikiSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiSetSchedule]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiSynthesize]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiLint]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiApplyRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiRejectRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesWikiUndoRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesKanbanCreateCard]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesKanbanUpdateCard]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesKanbanAddComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.suitesKanbanSetArtifactLink]: AuthOrchestrationOperateScope,
  // Listing reveals who can reach this environment, so it needs the same grant as creating one.
  [WS_METHODS.mcpApiTokensList]: AuthAccessWriteScope,
  [WS_METHODS.mcpApiTokensCreate]: AuthAccessWriteScope,
  [WS_METHODS.mcpApiTokensRevoke]: AuthAccessWriteScope,
  // Taking a Suite from another machine, and forcing it back, changes which machine runs it.
  [WS_METHODS.controlPlaneTransplantHere]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneResolveWait]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneForceUnlock]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  [WS_METHODS.clientConnectionsList]: AuthAccessWriteScope,
  [WS_METHODS.clientConnectionsShare]: AuthAccessWriteScope,
  [WS_METHODS.clientConnectionsUnshare]: AuthAccessWriteScope,
  [WS_METHODS.clientConnectionsPair]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.clientViewStateSet]: AuthSettingsWriteScope,
  [WS_METHODS.subscribeClientViewState]: AuthOrchestrationReadScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
