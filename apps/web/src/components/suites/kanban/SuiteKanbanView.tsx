import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import {
  KANBAN_CARD_STATUSES,
  KANBAN_DESCRIPTION_MAX_LENGTH,
  KANBAN_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type KanbanCardStatus,
  type KanbanCardSummary,
  type SuiteId,
} from "@kcode/contracts";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  suiteCommands,
  useSuite,
  useSuiteEnvironmentUnreachable,
  useSuiteSnapshotReceived,
} from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { SidebarInset } from "../../ui/sidebar";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { Toggle } from "../../ui/toggle";
import { toastManager } from "../../ui/toast";
import { SuiteHeader } from "../SuiteHeader";
import { SuitePageToolbar } from "../SuitePageToolbar";
import { KanbanCardSheet } from "./KanbanCardSheet";
import { KanbanCardDragOverlay, KanbanCardTile } from "./KanbanCardTile";
import {
  filterKanbanCards,
  findKanbanCard,
  flattenKanbanLanes,
  groupKanbanCards,
  kanbanCardMove,
  kanbanDropMove,
  kanbanLaneId,
  moveKanbanCardOver,
  moveKanbanCardToStatus,
  type KanbanCardsByStatus,
} from "./kanbanBoard";
import { KANBAN_STATUS_LABELS } from "./kanbanLabels";
import { useKanbanNudge, type KanbanNudgeController } from "./useKanbanNudge";
import { useKanbanBoard } from "./useSuiteKanban";

const collisionDetection: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  return within.length > 0 ? within : rectIntersection(args);
};

export function SuiteKanbanView({
  environmentId,
  suiteId,
  cardRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly cardRef: string | null;
}) {
  const suite = useSuite(environmentId, suiteId);
  const snapshotReceived = useSuiteSnapshotReceived(environmentId);
  const environmentUnreachable = useSuiteEnvironmentUnreachable(environmentId);

  if (suite === null) {
    const missing = snapshotReceived || environmentUnreachable;
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        {missing ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-foreground text-sm">
              <T>This Suite does not exist.</T>
            </p>
            <BackToChats />
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-6" aria-busy>
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-72" />
          </div>
        )}
      </SidebarInset>
    );
  }

  return <SuiteKanbanContent environmentId={environmentId} suite={suite} cardRef={cardRef} />;
}

function BackToChats() {
  const navigate = useNavigate();
  return (
    <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
      <T>Back to chats</T>
    </Button>
  );
}

function SuiteKanbanContent({
  environmentId,
  suite,
  cardRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly cardRef: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [optimistic, setOptimistic] = useState<{
    readonly forCards: ReadonlyArray<KanbanCardSummary>;
    readonly grouped: KanbanCardsByStatus;
  } | null>(null);
  const [activeCard, setActiveCard] = useState<KanbanCardSummary | null>(null);
  const board = useKanbanBoard(environmentId, suite, showArchived);
  const updateCard = useAtomCommand(suiteCommands.kanbanUpdateCard, { reportFailure: false });
  const canCreate = useAtomValue(suiteCommands.kanbanCreateCard.permissionAtom(environmentId));
  const canUpdate = useAtomValue(suiteCommands.kanbanUpdateCard.permissionAtom(environmentId));
  const nudge = useKanbanNudge({ environmentId, suite, canNudge: canUpdate });
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const serverCards = board.state.status === "ready" ? board.state.cards : [];
  const sourceCards =
    optimistic !== null && (optimistic.forCards === serverCards || activeCard !== null)
      ? flattenKanbanLanes(optimistic.grouped)
      : serverCards;
  const visibleCards = filterKanbanCards(sourceCards, query);
  const grouped = groupKanbanCards(visibleCards);
  const filtering = query.trim().length > 0;
  const dragDisabled = !canUpdate || filtering || showArchived;

  const openCard = (cardKey: string) => {
    void navigate({
      to: "/suites/$environmentId/$suiteId/kanban",
      params: { environmentId, suiteId: suite.id },
      search: { card: cardKey },
    });
  };
  const closeCard = () => {
    void navigate({
      to: "/suites/$environmentId/$suiteId/kanban",
      params: { environmentId, suiteId: suite.id },
      search: {},
    });
  };
  const openArtifact = (name: string) => {
    void navigate({
      to: "/suites/$environmentId/$suiteId",
      params: { environmentId, suiteId: suite.id },
      search: { artifact: name },
    });
  };

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    toastManager.add({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const moveCard = async (cardId: string, status: KanbanCardStatus) => {
    const allGrouped = groupKanbanCards(sourceCards);
    const moved = moveKanbanCardToStatus(allGrouped, cardId, status);
    if (moved === null) return;
    setOptimistic({ forCards: serverCards, grouped: moved.cards });
    const result = await updateCard({
      environmentId,
      input: {
        suiteId: suite.id,
        card: cardId,
        status: moved.move.status,
        position: moved.move.position,
      },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't move this card.`, result);
      setOptimistic(null);
    }
    board.reload();
  };

  const applyDragOver = (event: DragOverEvent) => {
    if (event.over === null) return;
    const next = moveKanbanCardOver(grouped, String(event.active.id), String(event.over.id));
    if (next !== null) setOptimistic({ forCards: serverCards, grouped: next });
  };

  const applyDragEnd = async (event: DragEndEvent) => {
    const activeId = String(event.active.id);
    const wasDragging = activeCard !== null;
    setActiveCard(null);
    if (event.over === null) {
      setOptimistic(null);
      return;
    }
    const serverGrouped = groupKanbanCards(serverCards);
    const current =
      optimistic !== null && (optimistic.forCards === serverCards || wasDragging)
        ? optimistic.grouped
        : grouped;
    const move = kanbanDropMove(serverGrouped, current, activeId);
    const original = kanbanCardMove(serverGrouped, activeId);
    if (move === null) {
      setOptimistic(null);
      return;
    }
    if (
      original !== null &&
      original.status === move.status &&
      original.position === move.position
    ) {
      setOptimistic(null);
      return;
    }
    const result = await updateCard({
      environmentId,
      input: { suiteId: suite.id, card: activeId, status: move.status, position: move.position },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't move this card.`, result);
      setOptimistic(null);
    }
    board.reload();
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <SuiteHeader environmentId={environmentId} suite={suite} detailsOpen={false} />
      {suite.kanban === undefined ? null : (
        <SuitePageToolbar
          ariaLabel={gt`Kanban toolbar`}
          start={
            <>
              <div className="w-56 min-w-0 shrink">
                <Input
                  value={query}
                  aria-label={gt`Search cards`}
                  placeholder={gt`Search cards`}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <Toggle
                size="xs"
                variant="outline"
                pressed={showArchived}
                onPressedChange={(pressed) => setShowArchived(pressed)}
                aria-label={gt`Show archived`}
              >
                <T>Show archived</T>
              </Toggle>
            </>
          }
          end={
            <Button size="xs" disabled={!canCreate} onClick={() => setCreating(true)}>
              <PlusIcon />
              <T>New card</T>
            </Button>
          }
        />
      )}
      {suite.kanban === undefined ? (
        <div className="flex flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-foreground text-sm">
            <T>This Suite has no Kanban board.</T>
          </p>
        </div>
      ) : board.state.status === "loading" ? (
        <div className="grid flex-1 grid-cols-[repeat(4,minmax(200px,1fr))] gap-3 p-4" aria-busy>
          {KANBAN_CARD_STATUSES.map((status) => (
            <Skeleton key={status} className="h-40 w-full" />
          ))}
        </div>
      ) : board.state.status === "error" ? (
        <div className="flex flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-foreground text-sm">
            <T>I couldn't load this Suite's Kanban board.</T>
          </p>
          <Button variant="outline" onClick={board.reload}>
            <T>Retry</T>
          </Button>
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={collisionDetection}
          modifiers={[restrictToFirstScrollableAncestor]}
          onDragStart={(event) => setActiveCard(findKanbanCard(grouped, String(event.active.id)))}
          onDragOver={applyDragOver}
          onDragEnd={(event) => void applyDragEnd(event)}
          onDragCancel={() => {
            setActiveCard(null);
            setOptimistic(null);
          }}
        >
          <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
            <div className="grid h-full min-w-full grid-cols-[repeat(4,minmax(200px,1fr))] gap-3 p-3">
              {KANBAN_CARD_STATUSES.map((status) => (
                <KanbanLane
                  key={status}
                  status={status}
                  label={m(KANBAN_STATUS_LABELS[status])}
                  count={
                    !filtering && !showArchived
                      ? (suite.kanban?.counts[status] ?? grouped[status]!.length)
                      : grouped[status]!.length
                  }
                  cards={grouped[status]}
                  dragDisabled={dragDisabled}
                  canMove={canUpdate}
                  nudge={nudge}
                  onOpenCard={openCard}
                  onMoveCard={(cardId, next) => void moveCard(cardId, next)}
                />
              ))}
            </div>
          </div>
          <DragOverlay dropAnimation={null} zIndex={100}>
            {activeCard === null ? null : <KanbanCardDragOverlay card={activeCard} />}
          </DragOverlay>
        </DndContext>
      )}
      {creating ? (
        <NewKanbanCardDialog
          environmentId={environmentId}
          suite={suite}
          canCreate={canCreate}
          onClose={() => setCreating(false)}
          onCreated={(cardKey) => {
            setCreating(false);
            board.reload();
            openCard(cardKey);
          }}
        />
      ) : null}
      {cardRef !== null ? (
        <KanbanCardSheet
          environmentId={environmentId}
          suite={suite}
          cardRef={cardRef}
          nudge={nudge}
          onClose={closeCard}
          onChanged={board.reload}
          onOpenArtifact={openArtifact}
        />
      ) : null}
    </SidebarInset>
  );
}

function KanbanLane({
  status,
  label,
  count,
  cards,
  dragDisabled,
  canMove,
  nudge,
  onOpenCard,
  onMoveCard,
}: {
  readonly status: KanbanCardStatus;
  readonly label: string;
  readonly count: number;
  readonly cards: ReadonlyArray<KanbanCardSummary>;
  readonly dragDisabled: boolean;
  readonly canMove: boolean;
  readonly nudge: KanbanNudgeController;
  readonly onOpenCard: (cardKey: string) => void;
  readonly onMoveCard: (cardId: string, status: KanbanCardStatus) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: kanbanLaneId(status), disabled: dragDisabled });
  return (
    <section className="flex min-h-0 min-w-0 flex-col rounded-xl border border-border/60 bg-muted/20">
      <header className="flex items-center gap-2 px-3 py-2">
        <h2 className="text-foreground text-xs font-medium">{label}</h2>
        <Badge size="sm" variant="secondary">
          {count}
        </Badge>
      </header>
      <SortableContext items={cards.map((card) => card.id)} strategy={verticalListSortingStrategy}>
        <div
          ref={setNodeRef}
          data-kanban-lane={status}
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2",
            isOver && "bg-accent/40",
          )}
        >
          {cards.length === 0 ? (
            <p className="px-1 py-3 text-muted-foreground text-xs">
              <T>No cards</T>
            </p>
          ) : (
            cards.map((card) => (
              <KanbanCardTile
                key={card.id}
                card={card}
                dragDisabled={dragDisabled}
                canMove={canMove}
                nudge={nudge}
                onOpen={() => onOpenCard(card.cardKey)}
                onMove={(next) => onMoveCard(card.id, next)}
              />
            ))
          )}
        </div>
      </SortableContext>
    </section>
  );
}

function NewKanbanCardDialog({
  environmentId,
  suite,
  canCreate,
  onClose,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly canCreate: boolean;
  readonly onClose: () => void;
  readonly onCreated: (cardKey: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const createCard = useAtomCommand(suiteCommands.kanbanCreateCard, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const trimmedTitle = title.trim();
  const canSave = canCreate && trimmedTitle.length > 0 && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    const result = await createCard({
      environmentId,
      input: { suiteId: suite.id, title: trimmedTitle, description },
    });
    setBusy(false);
    if (result._tag === "Success") {
      onCreated(result.value.cardKey);
      return;
    }
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't create this card.`,
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>New card</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5">
            <span className="font-medium text-sm text-foreground">
              <T>Title</T>
            </span>
            <Input
              value={title}
              maxLength={KANBAN_TITLE_MAX_LENGTH}
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="font-medium text-sm text-foreground">
              <T>Description</T>
            </span>
            <Textarea
              value={description}
              maxLength={KANBAN_DESCRIPTION_MAX_LENGTH}
              rows={5}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          {failure !== null ? <p className="text-destructive text-xs">{failure}</p> : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={!canSave} onClick={() => void save()}>
            <T>Create card</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
