import { assert, it } from "@effect/vitest";

import { renderKanbanCardSource } from "./kanbanSource.ts";

it("renders a done card with its description, sorted artifacts and comments oldest first", () => {
  const rendered = renderKanbanCardSource(
    {
      cardKey: "PK-001",
      title: "Ship the parser",
      description: "The parser ships first.",
    },
    ["plan.md", "notes.md"],
    [
      { authorRole: "member", createdAt: "2026-07-10T04:00:00.000Z", body: "First comment here." },
      {
        authorRole: "coordinator",
        createdAt: "2026-07-10T05:00:00.000Z",
        body: "Second comment here.",
      },
      { authorRole: "member", createdAt: "2026-07-10T06:00:00.000Z", body: "Third comment here." },
    ],
  );
  assert.equal(
    rendered,
    [
      "# PK-001 Ship the parser",
      "",
      "The parser ships first.",
      "",
      "## Linked Artifacts",
      "",
      "- notes.md",
      "- plan.md",
      "",
      "## Comments",
      "",
      "member at 2026-07-10T04:00:00.000Z:",
      "First comment here.",
      "",
      "coordinator at 2026-07-10T05:00:00.000Z:",
      "Second comment here.",
      "",
      "member at 2026-07-10T06:00:00.000Z:",
      "Third comment here.",
    ].join("\n"),
  );
});

it("renders only the heading when the card has no description, artifacts or comments", () => {
  const rendered = renderKanbanCardSource(
    { cardKey: "PK-002", title: "Empty card", description: "" },
    [],
    [],
  );
  assert.equal(rendered, "# PK-002 Empty card");
});
