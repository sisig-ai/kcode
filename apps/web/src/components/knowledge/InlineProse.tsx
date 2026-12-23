import { Fragment, type ReactNode } from "react";

export type InlineProsePart =
  | { readonly kind: "text"; readonly start: number; readonly text: string }
  | { readonly kind: "code"; readonly start: number; readonly end: number; readonly text: string }
  | {
      readonly kind: "bold";
      readonly start: number;
      readonly end: number;
      readonly children: ReadonlyArray<InlineProsePart>;
    };

function isSpace(character: string | undefined): boolean {
  return character === undefined || /\s/.test(character);
}

function backtickRunEnd(text: string, start: number): number {
  let end = start + 1;
  while (text[end] === "`") end += 1;
  return end;
}

function findCodeSpanEnd(text: string, openIndex: number): number {
  const close = text.indexOf("`", openIndex + 1);
  return close === openIndex + 1 ? -1 : close;
}

function findBoldEnd(text: string, contentStart: number): number {
  let index = contentStart;
  while (index < text.length - 1) {
    if (text[index] === "`") {
      const runEnd = backtickRunEnd(text, index);
      if (runEnd - index > 1) {
        index = runEnd;
        continue;
      }
      const codeEnd = findCodeSpanEnd(text, index);
      if (codeEnd !== -1) {
        index = codeEnd + 1;
        continue;
      }
    }
    if (text[index] === "*" && text[index + 1] === "*") {
      if (index > contentStart && !isSpace(text[index - 1])) return index;
      index += 2;
      continue;
    }
    index += 1;
  }
  return -1;
}

export function splitInlineProse(text: string, baseOffset = 0): Array<InlineProsePart> {
  const parts: Array<InlineProsePart> = [];
  let textStart = 0;
  let index = 0;

  const pushText = (end: number) => {
    if (end <= textStart) return;
    parts.push({
      kind: "text",
      start: baseOffset + textStart,
      text: text.slice(textStart, end),
    });
  };

  while (index < text.length) {
    if (text[index] === "`") {
      const runEnd = backtickRunEnd(text, index);
      if (runEnd - index > 1) {
        index = runEnd;
        continue;
      }
      const close = findCodeSpanEnd(text, index);
      if (close !== -1) {
        pushText(index);
        parts.push({
          kind: "code",
          start: baseOffset + index,
          end: baseOffset + close + 1,
          text: text.slice(index + 1, close),
        });
        index = close + 1;
        textStart = index;
        continue;
      }
      index += 1;
      continue;
    }
    if (text[index] === "*" && text[index + 1] === "*") {
      if (isSpace(text[index + 2])) {
        index += 1;
        continue;
      }
      const close = findBoldEnd(text, index + 2);
      if (close > index + 2) {
        pushText(index);
        parts.push({
          kind: "bold",
          start: baseOffset + index,
          end: baseOffset + close + 2,
          children: splitInlineProse(text.slice(index + 2, close), baseOffset + index + 2),
        });
        index = close + 2;
        textStart = index;
        continue;
      }
      index += 2;
      continue;
    }
    index += 1;
  }

  pushText(text.length);
  return parts;
}

/* oxlint-disable shadcn/no-arbitrary-values -- inline code scales relative to the surrounding prose */
function renderParts(parts: ReadonlyArray<InlineProsePart>): Array<ReactNode> {
  return parts.map((part) => {
    switch (part.kind) {
      case "text":
        return <Fragment key={part.start}>{part.text}</Fragment>;
      case "code":
        return (
          <code
            key={part.start}
            className="rounded-sm bg-foreground/8 px-1 py-px font-mono text-[0.9em]"
          >
            {part.text}
          </code>
        );
      case "bold":
        return (
          <strong key={part.start} className="font-semibold">
            {renderParts(part.children)}
          </strong>
        );
    }
  });
}
/* oxlint-enable shadcn/no-arbitrary-values */

export function InlineProse({ text }: { readonly text: string }) {
  const parts = splitInlineProse(text);
  if (parts.length === 1 && parts[0]?.kind === "text") {
    return <>{parts[0].text}</>;
  }
  return <>{renderParts(parts)}</>;
}
