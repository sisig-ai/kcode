import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { KanbanCardStatus, KanbanCardSummary } from "@kcode/contracts";
import { KANBAN_CARD_STATUSES } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  BellRingIcon,
  GripVerticalIcon,
  LinkIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
} from "lucide-react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { Spinner } from "../../ui/spinner";
import { KANBAN_STATUS_LABELS } from "./kanbanLabels";
import { canNudgeKanbanCard, type KanbanNudgeController } from "./useKanbanNudge";

export function KanbanCardTile({
  card,
  dragDisabled,
  canMove,
  nudge,
  onOpen,
  onMove,
}: {
  readonly card: KanbanCardSummary;
  readonly dragDisabled: boolean;
  readonly canMove: boolean;
  readonly nudge: KanbanNudgeController;
  readonly onOpen: () => void;
  readonly onMove: (status: KanbanCardStatus) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: card.id, disabled: dragDisabled });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      data-testid="kanban-card-tile"
      data-card-id={card.id}
      className={cn(
        "rounded-lg border border-border/60 bg-card text-card-foreground",
        isDragging && "opacity-40",
      )}
    >
      <div className="flex items-start gap-0.5 p-1.5">
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          disabled={dragDisabled}
          aria-label={gt`Drag card ${{ cardKey: card.cardKey }}`}
          className={cn(
            "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40",
            dragDisabled ? "cursor-default" : "cursor-grab active:cursor-grabbing",
          )}
        >
          <GripVerticalIcon className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          onClick={onOpen}
          onPointerDown={(event) => listeners?.onPointerDown?.(event)}
          className="min-w-0 flex-1 cursor-pointer rounded-md p-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <KanbanCardTileContent card={card} />
        </button>
        {canNudgeKanbanCard(card) ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Nudge ${{ cardKey: card.cardKey }}`}
            title={gt`Nudge`}
            disabled={!nudge.canNudge || nudge.pendingCardIds.has(card.id)}
            aria-busy={nudge.pendingCardIds.has(card.id)}
            onClick={(event) => {
              event.stopPropagation();
              void nudge.nudge(card);
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
          >
            {nudge.pendingCardIds.has(card.id) ? (
              <Spinner size="sm" aria-hidden />
            ) : (
              <BellRingIcon aria-hidden />
            )}
          </Button>
        ) : null}
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Move card`}
                disabled={!canMove}
              />
            }
          >
            <MoreHorizontalIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {KANBAN_CARD_STATUSES.map((status) => (
              <MenuItem
                key={status}
                disabled={!canMove || status === card.status}
                onClick={() => onMove(status)}
              >
                {m(KANBAN_STATUS_LABELS[status])}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

function KanbanCardTileContent({ card }: { readonly card: KanbanCardSummary }) {
  const m = useMessages();
  return (
    <>
      <span className="flex items-center gap-1.5">
        <Badge size="sm" variant="outline">
          {card.cardKey}
        </Badge>
        {card.archivedAt !== null ? (
          <Badge size="sm" variant="secondary">
            <T>Archived</T>
          </Badge>
        ) : null}
      </span>
      <span className="mt-1.5 line-clamp-2 block text-foreground text-sm leading-snug">
        {card.title}
      </span>
      <span className="mt-1.5 flex items-center gap-2.5 text-muted-foreground text-xs">
        {card.commentCount > 0 ? (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <MessageSquareIcon className="size-3.5" aria-hidden />
            {card.commentCount}
          </span>
        ) : null}
        {card.artifactCount > 0 ? (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <LinkIcon className="size-3.5" aria-hidden />
            {card.artifactCount}
          </span>
        ) : null}
        <span>{formatRelativeTimeLabel(card.updatedAt, undefined, m)}</span>
      </span>
    </>
  );
}

export function KanbanCardDragOverlay({ card }: { readonly card: KanbanCardSummary }) {
  const gt = useGT();
  return (
    <div
      aria-label={gt`Drag card ${{ cardKey: card.cardKey }}`}
      className="cursor-grabbing rounded-lg border border-border/60 bg-card p-3 shadow-lg"
    >
      <KanbanCardTileContent card={card} />
    </div>
  );
}
