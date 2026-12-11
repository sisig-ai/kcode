import {
  KANBAN_CARD_STATUSES,
  type KanbanCardStatus,
  type KanbanCardSummary,
} from "@kcode/contracts";

export type KanbanCardsByStatus = Record<KanbanCardStatus, ReadonlyArray<KanbanCardSummary>>;

export function groupKanbanCards(cards: ReadonlyArray<KanbanCardSummary>): KanbanCardsByStatus {
  const grouped: Record<KanbanCardStatus, KanbanCardSummary[]> = {
    todo: [],
    in_progress: [],
    blocked: [],
    done: [],
  };
  for (const card of [...cards].sort((a, b) => a.position - b.position || a.seq - b.seq)) {
    grouped[card.status].push(card);
  }
  return grouped;
}

export function filterKanbanCards(
  cards: ReadonlyArray<KanbanCardSummary>,
  query: string,
): ReadonlyArray<KanbanCardSummary> {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return cards;
  return cards.filter(
    (card) =>
      card.cardKey.toLowerCase().includes(needle) || card.title.toLowerCase().includes(needle),
  );
}

export function kanbanLaneId(status: KanbanCardStatus): string {
  return `lane:${status}`;
}

function kanbanStatusFromDroppableId(id: string): KanbanCardStatus | null {
  if (!id.startsWith("lane:")) return null;
  const status = id.slice("lane:".length);
  return (KANBAN_CARD_STATUSES as ReadonlyArray<string>).includes(status)
    ? (status as KanbanCardStatus)
    : null;
}

function withPositions(grouped: KanbanCardsByStatus): KanbanCardsByStatus {
  const next: KanbanCardsByStatus = {
    todo: grouped.todo,
    in_progress: grouped.in_progress,
    blocked: grouped.blocked,
    done: grouped.done,
  };
  for (const status of KANBAN_CARD_STATUSES) {
    const lane = grouped[status];
    let changed = false;
    const mapped = lane.map((card, index) => {
      if (card.position === index && card.status === status) return card;
      changed = true;
      return { ...card, status, position: index };
    });
    next[status] = changed ? mapped : lane;
  }
  return next;
}

export type KanbanMove = {
  readonly status: KanbanCardStatus;
  /** Index inside the target lane once the card is taken out of its old lane. */
  readonly position: number;
};

/** Moves a card to the end of `status`; the rest of that lane keeps its order. */
export function moveKanbanCardToStatus(
  grouped: KanbanCardsByStatus,
  activeId: string,
  status: KanbanCardStatus,
): { readonly move: KanbanMove; readonly cards: KanbanCardsByStatus } | null {
  const moved = findKanbanCard(grouped, activeId);
  if (moved === null) return null;
  const next = takeOut(grouped, activeId);
  const lane = [...next[status]!];
  const move: KanbanMove = { status, position: lane.length };
  lane.push(moved.status === status ? moved : { ...moved, status });
  next[status] = lane;
  return { move, cards: withPositions(next) };
}

/**
 * Live drag position: a lane id puts the card at the end of that lane, a card
 * id puts it where that card sits (after it, when coming from above in the
 * same lane, matching list reordering).
 */
export function moveKanbanCardOver(
  grouped: KanbanCardsByStatus,
  activeId: string,
  overId: string,
): KanbanCardsByStatus | null {
  const moved = findKanbanCard(grouped, activeId);
  if (moved === null || overId === activeId) return null;
  const laneStatus = kanbanStatusFromDroppableId(overId);
  const next = takeOut(grouped, activeId);
  if (laneStatus !== null) {
    next[laneStatus] = [
      ...next[laneStatus]!,
      moved.status === laneStatus ? moved : { ...moved, status: laneStatus },
    ];
    return withPositions(next);
  }
  const over = findKanbanCard(next, overId);
  if (over === null) return null;
  const lane = [...next[over.status]!];
  let index = lane.findIndex((card) => card.id === overId);
  if (moved.status === over.status) {
    const from = grouped[moved.status].findIndex((card) => card.id === activeId);
    if (from <= index) index += 1;
  }
  lane.splice(index, 0, moved.status === over.status ? moved : { ...moved, status: over.status });
  next[over.status] = lane;
  return withPositions(next);
}

/** The status and lane index of a card in a grouped board, for the update call on drop. */
export function kanbanCardMove(grouped: KanbanCardsByStatus, activeId: string): KanbanMove | null {
  for (const status of KANBAN_CARD_STATUSES) {
    const index = grouped[status].findIndex((card) => card.id === activeId);
    if (index >= 0) return { status, position: index };
  }
  return null;
}

/**
 * The move to send on drop when a refetch landed mid-drag: the dragged card's
 * optimistic lane and index, clamped to the latest server lane without it.
 */
export function kanbanDropMove(
  serverGrouped: KanbanCardsByStatus,
  optimisticGrouped: KanbanCardsByStatus,
  activeId: string,
): KanbanMove | null {
  const target = kanbanCardMove(optimisticGrouped, activeId);
  if (target === null) return null;
  const laneLength = serverGrouped[target.status].filter((card) => card.id !== activeId).length;
  return { status: target.status, position: Math.min(target.position, laneLength) };
}

export function findKanbanCard(grouped: KanbanCardsByStatus, id: string): KanbanCardSummary | null {
  for (const status of KANBAN_CARD_STATUSES) {
    const card = grouped[status].find((candidate) => candidate.id === id);
    if (card !== undefined) return card;
  }
  return null;
}

function takeOut(
  grouped: KanbanCardsByStatus,
  activeId: string,
): Record<KanbanCardStatus, ReadonlyArray<KanbanCardSummary>> {
  const next: Record<KanbanCardStatus, ReadonlyArray<KanbanCardSummary>> = {
    todo: grouped.todo,
    in_progress: grouped.in_progress,
    blocked: grouped.blocked,
    done: grouped.done,
  };
  for (const status of KANBAN_CARD_STATUSES) {
    const lane = grouped[status];
    next[status] = lane.some((card) => card.id === activeId)
      ? lane.filter((card) => card.id !== activeId)
      : lane;
  }
  return next;
}

export function flattenKanbanLanes(grouped: KanbanCardsByStatus): ReadonlyArray<KanbanCardSummary> {
  return KANBAN_CARD_STATUSES.flatMap((status) => grouped[status]);
}
