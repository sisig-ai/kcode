import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  MessageId,
  type EnvironmentId,
  type KanbanCardStatus,
  type KanbanCardSummary,
} from "@kcode/contracts";
import { SUITE_NUDGE_MESSAGE_ID_PREFIX } from "@kcode/shared/suiteWakeMessage";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { newMessageId } from "~/lib/utils";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "~/types";
import { threadEnvironment } from "../../../state/threads";
import { useOrchestrationCommand } from "../../../state/use-orchestration-command";
import { toastManager } from "../../ui/toast";

const NUDGEABLE_STATUSES: ReadonlySet<KanbanCardStatus> = new Set([
  "todo",
  "in_progress",
  "blocked",
]);

export interface KanbanNudgeController {
  readonly canNudge: boolean;
  readonly pendingCardIds: ReadonlySet<string>;
  readonly nudge: (card: KanbanCardSummary) => Promise<void>;
}

export function canNudgeKanbanCard(
  card: Pick<KanbanCardSummary, "status" | "archivedAt">,
): boolean {
  return card.archivedAt === null && NUDGEABLE_STATUSES.has(card.status);
}

export function kanbanNudgeMessage(
  card: Pick<KanbanCardSummary, "cardKey" | "title" | "status">,
): string {
  // oxlint-disable-next-line kcode/no-untranslated-copy -- agent prompt text stays English
  return `Nudge on ${card.cardKey} ("${card.title}", status: ${card.status}): please check on this card and keep the work going.`;
}

export function useKanbanNudge({
  environmentId,
  suite,
  canNudge,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly canNudge: boolean;
}): KanbanNudgeController {
  const gt = useGT();
  const m = useMessages();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [pendingCardIds, setPendingCardIds] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRef = useRef<Set<string>>(new Set());

  const markPending = (cardId: string, pending: boolean) => {
    if (pending) pendingRef.current.add(cardId);
    else pendingRef.current.delete(cardId);
    setPendingCardIds(new Set(pendingRef.current));
  };

  async function nudge(card: KanbanCardSummary): Promise<void> {
    if (pendingRef.current.has(card.id)) return;
    markPending(card.id, true);
    const result = await startTurn({
      environmentId,
      input: {
        threadId: suite.coordinatorThreadId,
        message: {
          messageId: MessageId.make(`${SUITE_NUDGE_MESSAGE_ID_PREFIX}${newMessageId()}`),
          role: "user",
          text: kanbanNudgeMessage(card),
          attachments: [],
        },
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "auto",
        createdAt: new Date().toISOString(),
      },
    }).catch((error: unknown) => AsyncResult.failure(Cause.die(error)));
    markPending(card.id, false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Nudged ${{ cardKey: card.cardKey }}`,
      });
      return;
    }
    const unknownOutcome = isAtomCommandOutcomeUnknown(result);
    toastManager.add({
      type: "error",
      title: unknownOutcome
        ? gt`Nudge ${{ cardKey: card.cardKey }}`
        : gt`Couldn't nudge ${{ cardKey: card.cardKey }}`,
      description: unknownOutcome
        ? gt`Delivery unconfirmed. Check Suite chat before nudging again.`
        : (thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`),
    });
  }

  return { canNudge, pendingCardIds, nudge };
}
