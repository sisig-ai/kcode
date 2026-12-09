type WikiDiffLineKind = "same" | "add" | "remove";

interface WikiDiffLine {
  readonly kind: WikiDiffLineKind;
  readonly text: string;
}

/** An LCS table above this size would cost more memory than a review pane is worth. */
const MAX_CELLS = 250_000;

function lcsDiff(before: ReadonlyArray<string>, after: ReadonlyArray<string>): WikiDiffLine[] {
  const rows = before.length;
  const columns = after.length;
  const table = Array.from({ length: rows + 1 }, () => new Int32Array(columns + 1));
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      table[row]![column] =
        before[row] === after[column]
          ? table[row + 1]![column + 1]! + 1
          : Math.max(table[row + 1]![column]!, table[row]![column + 1]!);
    }
  }
  const lines: WikiDiffLine[] = [];
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[row] === after[column]) {
      lines.push({ kind: "same", text: before[row]! });
      row += 1;
      column += 1;
    } else if (table[row + 1]![column]! >= table[row]![column + 1]!) {
      lines.push({ kind: "remove", text: before[row]! });
      row += 1;
    } else {
      lines.push({ kind: "add", text: after[column]! });
      column += 1;
    }
  }
  while (row < rows) {
    lines.push({ kind: "remove", text: before[row]! });
    row += 1;
  }
  while (column < columns) {
    lines.push({ kind: "add", text: after[column]! });
    column += 1;
  }
  return lines;
}

/** A line diff of two page bodies; equal runs are shared, and added or removed lines are marked. */
export function wikiLineDiff(before: string, after: string): ReadonlyArray<WikiDiffLine> {
  const beforeLines = before === "" ? [] : before.split("\n");
  const afterLines = after === "" ? [] : after.split("\n");
  let start = 0;
  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  ) {
    start += 1;
  }
  let endBefore = beforeLines.length;
  let endAfter = afterLines.length;
  while (
    endBefore > start &&
    endAfter > start &&
    beforeLines[endBefore - 1] === afterLines[endAfter - 1]
  ) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const middleBefore = beforeLines.slice(start, endBefore);
  const middleAfter = afterLines.slice(start, endAfter);
  const lines: WikiDiffLine[] = beforeLines.slice(0, start).map((text) => ({ kind: "same", text }));
  if (middleBefore.length * middleAfter.length > MAX_CELLS) {
    lines.push(...middleBefore.map((text) => ({ kind: "remove" as const, text })));
    lines.push(...middleAfter.map((text) => ({ kind: "add" as const, text })));
  } else {
    lines.push(...lcsDiff(middleBefore, middleAfter));
  }
  lines.push(...beforeLines.slice(endBefore).map((text) => ({ kind: "same" as const, text })));
  return lines;
}
