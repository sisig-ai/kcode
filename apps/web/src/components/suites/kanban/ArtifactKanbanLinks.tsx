import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, KanbanCardSummary } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { LinkIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { suiteCommands } from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Spinner } from "../../ui/spinner";

type LinkedCards = {
  readonly key: string;
  readonly status: "loading" | "error" | "ready";
  readonly linked: ReadonlyArray<KanbanCardSummary>;
};

type AvailableCards = {
  readonly key: string;
  readonly available: ReadonlyArray<KanbanCardSummary>;
};

const LOADING_LINKED: LinkedCards = { key: "", status: "loading", linked: [] };

export function ArtifactKanbanLinks({
  environmentId,
  suite,
  artifactName,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly artifactName: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const listCards = useAtomCommand(suiteCommands.kanbanList, { reportFailure: false });
  const setArtifactLink = useAtomCommand(suiteCommands.kanbanSetArtifactLink, {
    reportFailure: false,
  });
  const canLink = useAtomValue(suiteCommands.kanbanSetArtifactLink.permissionAtom(environmentId));
  const [linkedState, setLinkedState] = useState<LinkedCards>(LOADING_LINKED);
  const [availableState, setAvailableState] = useState<AvailableCards>({ key: "", available: [] });
  const [menuOpen, setMenuOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const suiteId = suite.id;
  const stamp = suite.kanban?.stamp ?? "";
  const linkedKey = `${environmentId}:${suiteId}:${artifactName}`;
  const availableKey = `${environmentId}:${suiteId}:${artifactName}:${stamp}:${reloadNonce}`;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads this artifact's linked cards from the server, and again whenever the artifact, kanban stamp, or an explicit reload changes
  useEffect(
    () => {
      let cancelled = false;
      void listCards({
        environmentId,
        input: { suiteId, artifact: artifactName, includeArchived: true, limit: 500 },
      }).then((result) => {
        if (cancelled) return;
        setLinkedState(
          result._tag === "Success"
            ? { key: linkedKey, status: "ready", linked: result.value.cards }
            : { key: linkedKey, status: "error", linked: [] },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed artifact, kanban stamp, or explicit reload re-reads the linked cards
    [artifactName, environmentId, linkedKey, listCards, reloadNonce, stamp, suiteId],
  );

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the board's open cards only while the Link card menu is open, and again whenever it opens or the kanban stamp moves while open
  useEffect(() => {
    if (!menuOpen) return;
    let cancelled = false;
    void listCards({
      environmentId,
      input: { suiteId, includeArchived: false, limit: 500 },
    }).then((result) => {
      if (cancelled) return;
      setAvailableState({
        key: availableKey,
        available: result._tag === "Success" ? result.value.cards : [],
      });
    });
    return () => {
      cancelled = true;
    };
  }, [availableKey, environmentId, listCards, menuOpen, suiteId]);

  if (suite.kanban === undefined) return null;

  const lists = linkedState.key === linkedKey ? linkedState : LOADING_LINKED;
  const availableLoading = availableState.key !== availableKey;
  const available = availableLoading ? [] : availableState.available;
  const linkedIds = new Set(lists.linked.map((card) => card.id));
  const candidates = available.filter(
    (card) => card.archivedAt === null && !linkedIds.has(card.id),
  );

  const setLinked = async (cardId: string, linked: boolean) => {
    const result = await setArtifactLink({
      environmentId,
      input: { suiteId, card: cardId, artifact: artifactName, linked },
    });
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Couldn't update this artifact's Kanban cards.`,
      );
      return;
    }
    setFailure(null);
    setReloadNonce((nonce) => nonce + 1);
  };

  const openCard = (cardKey: string) => {
    void navigate({
      to: "/suites/$environmentId/$suiteId/kanban",
      params: { environmentId, suiteId },
      search: { card: cardKey },
    });
  };

  return (
    <section className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
      <h4 className="shrink-0 font-medium text-foreground text-xs">
        <T>Linked Kanban cards</T>
      </h4>
      {lists.status === "loading" ? (
        <span className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <Spinner size="sm" />
          <T>Loading</T>
        </span>
      ) : lists.status === "error" ? (
        <p className="min-w-0 text-muted-foreground text-xs">
          <T>I couldn't load this artifact's Kanban cards.</T>
        </p>
      ) : (
        <>
          {lists.linked.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>No linked Kanban cards.</T>
            </p>
          ) : (
            <ul className="contents">
              {lists.linked.map((card) => (
                <li key={card.id} className="inline-flex min-w-0 items-center gap-0.5">
                  <SharedTooltipTrigger
                    render={
                      <button
                        type="button"
                        className="flex min-w-0 max-w-56 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => openCard(card.cardKey)}
                      />
                    }
                    label={card.title}
                  >
                    <Badge size="sm" variant="outline">
                      {card.cardKey}
                    </Badge>
                    <span className="min-w-0 truncate text-foreground text-xs @max-[560px]/artifacts:sr-only">
                      {card.title}
                    </span>
                  </SharedTooltipTrigger>
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-micro"
                        variant="ghost"
                        disabled={!canLink}
                        aria-label={gt`Unlink ${{ cardKey: card.cardKey }}`}
                        onClick={() => void setLinked(card.id, false)}
                      />
                    }
                    label={gt`Unlink ${{ cardKey: card.cardKey }}`}
                  >
                    <XIcon />
                  </SharedTooltipTrigger>
                </li>
              ))}
            </ul>
          )}
          <Menu open={menuOpen} onOpenChange={setMenuOpen}>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      disabled={!canLink}
                      aria-label={gt`Link card`}
                    />
                  }
                />
              }
              label={gt`Link card`}
            >
              <LinkIcon />
            </SharedTooltipTrigger>
            <MenuPopup align="start">
              {availableLoading ? (
                <span className="flex items-center gap-2 px-2 py-1 text-muted-foreground text-xs">
                  <Spinner size="sm" />
                  <T>Loading</T>
                </span>
              ) : (
                candidates.map((card) => (
                  <MenuItem
                    key={card.id}
                    disabled={!canLink}
                    onClick={() => void setLinked(card.id, true)}
                  >
                    {card.cardKey} · {card.title}
                  </MenuItem>
                ))
              )}
            </MenuPopup>
          </Menu>
        </>
      )}
      {failure !== null ? <p className="w-full text-destructive text-xs">{failure}</p> : null}
    </section>
  );
}
