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
import { Spinner } from "../../ui/spinner";

type CardLists = {
  readonly status: "loading" | "error" | "ready";
  readonly linked: ReadonlyArray<KanbanCardSummary>;
  readonly available: ReadonlyArray<KanbanCardSummary>;
};

const LOADING: CardLists = { status: "loading", linked: [], available: [] };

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
  const [lists, setLists] = useState<CardLists>(LOADING);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const suiteId = suite.id;
  const stamp = suite.kanban?.stamp ?? "";

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads this artifact's linked cards and the board's open cards from the server, and again whenever the kanban stamp moves
  useEffect(
    () => {
      let cancelled = false;
      void (async () => {
        const linkedResult = await listCards({
          environmentId,
          input: { suiteId, artifact: artifactName, includeArchived: true, limit: 500 },
        });
        if (cancelled) return;
        if (linkedResult._tag === "Failure") {
          setLists({ status: "error", linked: [], available: [] });
          return;
        }
        const availableResult = await listCards({
          environmentId,
          input: { suiteId, includeArchived: false, limit: 500 },
        });
        if (cancelled) return;
        setLists({
          status: "ready",
          linked: linkedResult.value.cards,
          available: availableResult._tag === "Success" ? availableResult.value.cards : [],
        });
      })();
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed artifact, kanban stamp, or explicit reload re-reads the linked cards
    [artifactName, environmentId, listCards, reloadNonce, stamp, suiteId],
  );

  if (suite.kanban === undefined) return null;

  const linkedIds = new Set(lists.linked.map((card) => card.id));
  const candidates = lists.available.filter(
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
    <section className="flex flex-col gap-1.5 border-b border-border/60 px-3 py-2">
      <h4 className="font-medium text-foreground text-xs">
        <T>Linked Kanban cards</T>
      </h4>
      {lists.status === "loading" ? (
        <span className="flex items-center gap-2 text-muted-foreground text-xs">
          <Spinner size="sm" />
          <T>Loading</T>
        </span>
      ) : lists.status === "error" ? (
        <p className="text-muted-foreground text-xs">
          <T>I couldn't load this artifact's Kanban cards.</T>
        </p>
      ) : (
        <>
          {lists.linked.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>No linked Kanban cards.</T>
            </p>
          ) : (
            <ul className="flex flex-wrap gap-1">
              {lists.linked.map((card) => (
                <li key={card.id} className="flex items-center gap-0.5">
                  <button
                    type="button"
                    className="flex max-w-56 cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => openCard(card.cardKey)}
                  >
                    <Badge size="sm" variant="outline">
                      {card.cardKey}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-foreground text-xs">
                      {card.title}
                    </span>
                  </button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canLink}
                    aria-label={gt`Unlink ${{ cardKey: card.cardKey }}`}
                    onClick={() => void setLinked(card.id, false)}
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canLink || candidates.length === 0}
                  />
                }
              >
                <LinkIcon />
                <T>Link card</T>
              </MenuTrigger>
              <MenuPopup align="start">
                {candidates.map((card) => (
                  <MenuItem
                    key={card.id}
                    disabled={!canLink}
                    onClick={() => void setLinked(card.id, true)}
                  >
                    {card.cardKey} · {card.title}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          </div>
        </>
      )}
      {failure !== null ? <p className="text-destructive text-xs">{failure}</p> : null}
    </section>
  );
}
