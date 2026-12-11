import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, KanbanCard, KanbanCardSummary } from "@kcode/contracts";
import { useEffect, useState } from "react";

import { suiteCommands } from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";

export type KanbanBoardState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly cards: ReadonlyArray<KanbanCardSummary> };

/**
 * Every card on the board, archived ones included only on request. It re-reads whenever the
 * Suite snapshot's kanban stamp changes, which is how a move or a new card announces itself.
 */
export function useKanbanBoard(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  includeArchived: boolean,
): { readonly state: KanbanBoardState; readonly reload: () => void } {
  const listCards = useAtomCommand(suiteCommands.kanbanList, { reportFailure: false });
  const [state, setState] = useState<KanbanBoardState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const stamp = suite.kanban?.stamp ?? "";

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the board's cards from the server, and again whenever the kanban stamp moves or archived cards are toggled
  useEffect(
    () => {
      let cancelled = false;
      void listCards({
        environmentId,
        input: { suiteId, includeArchived, limit: 500 },
      }).then((result) => {
        if (cancelled) return;
        setState(
          result._tag === "Success"
            ? { status: "ready", cards: result.value.cards }
            : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed kanban stamp, archived toggle, or explicit reload re-reads the board
    [environmentId, includeArchived, listCards, reloadNonce, stamp, suiteId],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export type KanbanCardState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly card: KanbanCard };

function kanbanCardLoadKey(suiteId: ScopedSuite["id"], cardRef: string | null): string {
  return `${suiteId}:${cardRef ?? ""}`;
}

/** One full card, re-read when the card, the kanban stamp, or an explicit reload changes. */
export function useKanbanCard(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  cardRef: string | null,
): { readonly state: KanbanCardState; readonly reload: () => void } {
  const readCard = useAtomCommand(suiteCommands.kanbanReadCard, { reportFailure: false });
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const stamp = suite.kanban?.stamp ?? "";
  const [stored, setStored] = useState<{
    readonly key: string;
    readonly state: KanbanCardState;
  }>(() => ({
    key: kanbanCardLoadKey(suiteId, cardRef),
    state: cardRef === null ? { status: "idle" } : { status: "loading" },
  }));

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the open card from the server, and again whenever the card, kanban stamp, or an explicit reload changes
  useEffect(
    () => {
      if (cardRef === null) return;
      let cancelled = false;
      void readCard({
        environmentId,
        input: { suiteId, card: cardRef, commentLimit: 500 },
      }).then((result) => {
        if (cancelled) return;
        setStored({
          key: kanbanCardLoadKey(suiteId, cardRef),
          state:
            result._tag === "Success"
              ? { status: "ready", card: result.value }
              : { status: "error" },
        });
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed card, kanban stamp, or explicit reload re-reads the card
    [cardRef, environmentId, readCard, reloadNonce, stamp, suiteId],
  );

  const state: KanbanCardState =
    cardRef === null
      ? { status: "idle" }
      : stored.key === kanbanCardLoadKey(suiteId, cardRef)
        ? stored.state
        : { status: "loading" };

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}
