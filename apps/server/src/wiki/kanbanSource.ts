export interface KanbanCardSourceCard {
  readonly cardKey: string;
  readonly title: string;
  readonly description: string;
}

export interface KanbanCardSourceComment {
  readonly authorRole: string;
  readonly createdAt: string;
  readonly body: string;
}

export function renderKanbanCardSource(
  card: KanbanCardSourceCard,
  artifactNames: ReadonlyArray<string>,
  comments: ReadonlyArray<KanbanCardSourceComment>,
): string {
  const parts = [`# ${card.cardKey} ${card.title}`];
  if (card.description.trim() !== "") {
    parts.push(card.description);
  }
  if (artifactNames.length > 0) {
    const sorted = [...artifactNames].sort();
    parts.push(["## Linked Artifacts", "", ...sorted.map((name) => `- ${name}`)].join("\n"));
  }
  if (comments.length > 0) {
    const rendered = comments.map(
      (comment) => `${comment.authorRole} at ${comment.createdAt}:\n${comment.body}`,
    );
    parts.push(["## Comments", "", rendered.join("\n\n")].join("\n"));
  }
  return parts.join("\n\n");
}
