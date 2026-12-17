/**
 * A Suite agent coordinates its Suite and answers its members' questions. Approving, merging, and
 * pushing belong to the user except in a turn the user started by typing in the Suite chat. The
 * refusal is decided from the tool call and the turn alone: nothing a Suite remembers, or was told
 * to do, can widen it.
 */
import {
  type MessageId,
  type OrchestrationV2Actor,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2OutsideSender,
  type ScheduledTaskId,
  type ThreadId,
} from "@kcode/contracts";
import {
  isSuiteWakeMessageId,
  SUITE_NUDGE_MESSAGE_ID_PREFIX,
} from "@kcode/shared/suiteWakeMessage";

export type SuiteRefusedAction = "approve" | "merge" | "push";

const verdictOf = (params: unknown): unknown =>
  typeof params === "object" && params !== null && "verdict" in params ? params.verdict : undefined;

/** The action `tool` with `params` would take that a Suite agent may not, or null. */
export const suiteAuthorityRefusal = (tool: string, params: unknown): SuiteRefusedAction | null => {
  switch (tool) {
    case "pull_request_merge":
      // Auto-merge counts as merging: the user decides, even if the host merges later.
      return "merge";
    case "pull_request_create":
      // Opening the PR pushes the branch first.
      return "push";
    case "pull_request_review":
      return verdictOf(params) === "approve" ? "approve" : null;
    default:
      return null;
  }
};

export interface SuitePromptMessage {
  readonly id: MessageId;
  readonly createdBy: OrchestrationV2Actor;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  readonly outsideSender?: OrchestrationV2OutsideSender | undefined;
}

/**
 * True when the turn's prompt is one the user typed in the Suite chat, or an outside client sent
 * with the token's delegated authority. A Suite sweep, a Kanban nudge, a scheduled task, another
 * agent's message, an unattended outside client, or a prompt that cannot be read is unattended.
 */
export const isDirectUserPrompt = (message: SuitePromptMessage): boolean =>
  (message.createdBy === "user" || message.outsideSender?.authority === "delegated") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  !isSuiteWakeMessageId(message.id) &&
  !message.id.startsWith(SUITE_NUDGE_MESSAGE_ID_PREFIX);

const REFUSAL_MESSAGES: Record<SuiteRefusedAction, string> = {
  approve: "A Suite may not approve a request during a background check. Ask the user to do it.",
  merge: "A Suite may not merge during a background check. Ask the user to do it.",
  push: "A Suite may not push during a background check. Ask the user to do it.",
};

export const suiteAuthorityMessage = (action: SuiteRefusedAction): string =>
  REFUSAL_MESSAGES[action];
