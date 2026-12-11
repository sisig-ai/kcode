import type { KanbanCardStatus, KanbanCardSummary, SuiteId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterKanbanCards,
  groupKanbanCards,
  kanbanCardMove,
  kanbanDropMove,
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

  it("keeps the same object for cards and lanes whose position did not change", () => {
    const a = card("a", "todo", 0);
    const b = card("b", "todo", 1);
    const c = card("c", "done", 0);
    const d = card("d", "done", 1);
    const grouped = groupKanbanCards([a, b, c, d]);
    const next = moveKanbanCardOver(grouped, "a", kanbanLaneId("done"))!;
    expect(next.done[0]).toBe(c);
    expect(next.done[1]).toBe(d);
    expect(next.in_progress).toBe(grouped.in_progress);
    expect(next.blocked).toBe(grouped.blocked);
    expect(next.todo[0]).not.toBe(b);
    expect(next.todo[0]?.position).toBe(0);
  });

  it("keeps the moved card object when only later cards shift", () => {
    const a = card("a", "todo", 0);
    const b = card("b", "todo", 1);
    const c = card("c", "todo", 2);
    const grouped = groupKanbanCards([a, b, c]);
    const next = moveKanbanCardOver(grouped, "a", "b")!;
    expect(next.todo.map((entry) => entry.id)).toEqual(["b", "a", "c"]);
    expect(next.todo[2]).toBe(c);
    expect(next.blocked).toBe(grouped.blocked);
  });
});

describe("kanbanDropMove", () => {
  it("clamps the optimistic drop index to the latest server lane", () => {
    const grouped = groupKanbanCards([
      card("a", "todo", 0),
      card("b", "blocked", 0),
      card("c", "blocked", 1),
    ]);
    const optimistic = moveKanbanCardOver(grouped, "a", kanbanLaneId("blocked"))!;
    const refetched = groupKanbanCards([card("a", "todo", 0), card("b", "blocked", 0)]);
    expect(kanbanDropMove(refetched, optimistic, "a")).toEqual({
      status: "blocked",
      position: 1,
    });
  });

  it("returns the optimistic move when the server lane is unchanged", () => {
    const grouped = groupKanbanCards([card("a", "todo", 0), card("b", "blocked", 0)]);
    const optimistic = moveKanbanCardOver(grouped, "a", kanbanLaneId("blocked"))!;
    expect(kanbanDropMove(grouped, optimistic, "a")).toEqual({
      status: "blocked",
      position: 1,
    });
    expect(kanbanDropMove(grouped, optimistic, "missing")).toBeNull();
  });
});
