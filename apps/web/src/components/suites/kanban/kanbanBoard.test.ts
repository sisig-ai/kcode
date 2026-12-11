import type { KanbanCardStatus, KanbanCardSummary, SuiteId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterKanbanCards,
  groupKanbanCards,
  kanbanCardMove,
  kanbanLaneId,
  moveKanbanCardOver,
  moveKanbanCardToStatus,
} from "./kanbanBoard";

function card(
  id: string,
  status: KanbanCardStatus,
  position: number,
  title = id,
): KanbanCardSummary {
  return {
    id,
    suiteId: "suite-1" as SuiteId,
    cardKey: `PK-${id}`,
    seq: position + 1,
    title: `Card ${title}`,
    status,
    position,
    archivedAt: null,
    commentCount: 0,
    artifactCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("groupKanbanCards", () => {
  it("groups by status in position order", () => {
    const grouped = groupKanbanCards([
      card("b", "todo", 1),
      card("a", "todo", 0),
      card("c", "done", 0),
    ]);
    expect(grouped.todo.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(grouped.in_progress).toEqual([]);
    expect(grouped.done.map((entry) => entry.id)).toEqual(["c"]);
  });
});

describe("filterKanbanCards", () => {
  it("matches key and title case-insensitively", () => {
    const cards = [card("a", "todo", 0, "Ship beta"), card("b", "todo", 1, "Write docs")];
    expect(filterKanbanCards(cards, "pk-a").map((entry) => entry.id)).toEqual(["a"]);
    expect(filterKanbanCards(cards, "SHIP").map((entry) => entry.id)).toEqual(["a"]);
    expect(filterKanbanCards(cards, "  ")).toHaveLength(2);
  });
});

describe("moveKanbanCardToStatus", () => {
  it("appends to the target lane and reports its index there", () => {
    const grouped = groupKanbanCards([
      card("a", "todo", 0),
      card("b", "in_progress", 0),
      card("c", "in_progress", 1),
    ]);
    const moved = moveKanbanCardToStatus(grouped, "a", "in_progress");
    expect(moved?.move).toEqual({ status: "in_progress", position: 2 });
    expect(moved?.cards.in_progress.map((entry) => entry.id)).toEqual(["b", "c", "a"]);
    expect(moved?.cards.todo).toEqual([]);
    expect(moved?.cards.in_progress.map((entry) => entry.position)).toEqual([0, 1, 2]);
  });
});

describe("moveKanbanCardOver", () => {
  it("moves a card down past the card it drops on", () => {
    const grouped = groupKanbanCards([
      card("a", "todo", 0),
      card("b", "todo", 1),
      card("c", "todo", 2),
    ]);
    const next = moveKanbanCardOver(grouped, "a", "b");
    expect(next?.todo.map((entry) => entry.id)).toEqual(["b", "a", "c"]);
  });

  it("moves a card up onto the card it drops on", () => {
    const grouped = groupKanbanCards([
      card("a", "todo", 0),
      card("b", "todo", 1),
      card("c", "todo", 2),
    ]);
    const next = moveKanbanCardOver(grouped, "c", "a");
    expect(next?.todo.map((entry) => entry.id)).toEqual(["c", "a", "b"]);
  });

  it("puts the card at the end of a lane when dropped on the lane", () => {
    const grouped = groupKanbanCards([card("a", "todo", 0), card("b", "blocked", 0)]);
    const next = moveKanbanCardOver(grouped, "a", kanbanLaneId("blocked"));
    expect(next?.blocked.map((entry) => entry.id)).toEqual(["b", "a"]);
    expect(next?.todo).toEqual([]);
  });

  it("reports the dropped card's lane and index", () => {
    const grouped = groupKanbanCards([card("a", "todo", 0), card("b", "blocked", 0)]);
    const next = moveKanbanCardOver(grouped, "a", kanbanLaneId("blocked"));
    expect(next === null ? null : kanbanCardMove(next, "a")).toEqual({
      status: "blocked",
      position: 1,
    });
  });
});
