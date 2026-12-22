import { mSource, msg } from "gt-react";
import {
  AdvisorConsultResult,
  type AdvisorConsultResult as AdvisorConsultResultValue,
} from "@kcode/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { splitsSurrogatePair } from "@kcode/shared/assistantCitations";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import type { MessageResolver } from "../../i18n/messages";
import { type TimelineWorkEntry } from "./timelineRowContext";

export function workToneIconClassName(tone: TimelineWorkEntry["tone"]): string {
  if (tone === "thinking") return "text-icon-muted";
  if (tone === "info") return "text-muted-foreground";
  return "text-foreground/92";
}

export function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

export function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  visibleLabel: string,
  viewedImagePath: string | null,
  resolve: MessageResolver = mSource,
): string | null {
  const blocks: string[] = [];
  const seen = new Set<string>([visibleLabel.trim()]);
  const addBlock = (value: string | null | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  };
  if (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) {
    const input =
      workEntry.structuredPayload?.type === "dynamic_tool"
        ? workEntry.structuredPayload.input
        : workEntry.toolData !== null &&
            typeof workEntry.toolData === "object" &&
            "input" in workEntry.toolData
          ? workEntry.toolData.input
          : undefined;
    if (input !== undefined) {
      addBlock(
        resolve(msg`Tool input
${{ input: JSON.stringify(input, null, 2) }}`),
      );
    }
  }
  const command = workEntry.command?.trim();
  const raw = workEntryRawCommand(workEntry);
  if (command === visibleLabel.trim()) {
    seen.add(command);
  } else {
    addBlock(raw ?? command);
  }
  const detail = workEntry.detail?.trim();
  if (detail !== viewedImagePath?.trim()) {
    addBlock(detail);
  }
  const viewedImagePaths = new Set(
    viewedImagePath
      ? [viewedImagePath.trim(), formatWorkspaceRelativePath(viewedImagePath, workspaceRoot)]
      : [],
  );
  const changedFiles = (workEntry.changedFiles ?? []).flatMap((filePath) => {
    const formattedPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
    return viewedImagePaths.has(filePath) ||
      viewedImagePaths.has(formattedPath) ||
      filePath.trim() === detail ||
      formattedPath === detail
      ? []
      : [formattedPath];
  });
  if (changedFiles.length > 0) {
    addBlock([...new Set(changedFiles)].join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

const decodeAdvisorConsultResult = Schema.decodeUnknownOption(AdvisorConsultResult);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `kcode_advisor` may arrive with a provider prefix such as `mcp__kcode__`. */
export function isAdvisorToolName(toolName: string | null | undefined): boolean {
  if (toolName == null) return false;
  return /(?:^|[^a-z0-9])kcode_advisor$/i.test(toolName.trim());
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The advisor result, from a structured payload or the text content MCP wraps it in. */
export function advisorConsultResult(output: unknown): AdvisorConsultResultValue | null {
  let value = output;
  if (isRecord(value)) {
    if (value.structuredContent !== undefined && !isRecord(value.structuredContent)) {
      value = value.structuredContent;
    } else if (
      isRecord(value.structuredContent) &&
      Object.keys(value.structuredContent).length > 0
    ) {
      value = value.structuredContent;
    } else if (typeof value.content === "string") {
      value = parseJsonText(value.content) ?? value;
    } else if (Array.isArray(value.content)) {
      const text = value.content.flatMap((block) =>
        isRecord(block) && typeof block.text === "string" ? [block.text] : [],
      )[0];
      value = text === undefined ? value : (parseJsonText(text) ?? value);
    }
  }
  return Option.getOrNull(decodeAdvisorConsultResult(value));
}

// Look past the visible label so long destinations and inline delimiters can close.
// This is bounded lookahead, not document-wide Markdown parity: a closing delimiter
// or reference definition beyond this prefix remains unresolved by the parser.
const THOUGHT_PREVIEW_SOURCE_MAX_LENGTH = 8_192;
const THOUGHT_PREVIEW_MAX_LENGTH = 2_048;

export function sliceThoughtPreviewSource(text: string): string {
  return text.slice(
    0,
    splitsSurrogatePair(text, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)
      ? THOUGHT_PREVIEW_SOURCE_MAX_LENGTH - 1
      : THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  );
}

const thoughtPreviews = new Map<string, MarkdownExtensions>();

/**
 * Compact reasoning keeps formulas while flattening other Markdown into label text.
 * Already-flattened text passes "text", so a `<Button>` from its code spans still shows.
 */
export function thoughtPreviewMarkdown(fallback: string, html?: "text"): MarkdownExtensions {
  const key = `${html ?? ""}:${fallback}`;
  let extensions = thoughtPreviews.get(key);
  if (!extensions) {
    extensions = {
      preview: { fallback, maxLength: THOUGHT_PREVIEW_MAX_LENGTH, ...(html && { html }) },
    };
    thoughtPreviews.set(key, extensions);
  }
  return extensions;
}
