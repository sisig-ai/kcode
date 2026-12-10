// Transcript entries and chrome (header, footer, spinner) as terminal lines.

import {
  RUN_STOPPED_BY_PROVIDER_REASON,
  RUN_STOPPED_BY_USER_REASON,
  type OrchestrationV2TurnItem,
} from "@kcode/contracts";

import { truncate, visibleWidth, wrapText, type Style } from "./ansi.ts";
import { renderMarkdown } from "./markdown.ts";

export interface RenderEntryOptions {
  readonly width: number;
  readonly style: Style;
  readonly verbose: boolean;
  readonly resolvedOutput?: string;
}

function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function compactValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function compactArgs(input: unknown, maxWidth: number): string {
  const limit = Math.max(1, Math.floor(maxWidth));
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return truncate(compactValue(input), limit);
  if (Array.isArray(input)) return truncate(compactValue(input), limit);
  if (typeof input === "object") {
    const parts = Object.entries(input as Record<string, unknown>).map(
      ([key, value]) => `${key}: ${truncate(compactValue(value), 40)}`,
    );
    return truncate(parts.join(", "), limit);
  }
  return truncate(compactValue(input), limit);
}

function dotFor(status: string, style: Style): string {
  if (status === "failed" || status === "interrupted") return style.red("⏺");
  if (status === "running" || status === "pending" || status === "waiting") {
    return style.dim("⏺");
  }
  return style.green("⏺");
}

function withPrefixes(lines: string[], first: string, rest: string): string[] {
  return lines.map((line, index) => (index === 0 ? first + line : rest + line));
}

function summaryLines(text: string, verbose: boolean): string[] {
  const lines = text.split("\n");
  if (verbose || lines.length <= 3) return lines;
  return [...lines.slice(0, 3), `… +${lines.length - 3} lines`];
}

function wrappedSummary(text: string, width: number, verbose: boolean): string[] {
  return summaryLines(text, verbose).flatMap((line) => wrapText(line, Math.max(1, width - 6)));
}

function addDetail(lines: string[], detail: string[], style: Style): string[] {
  if (detail.length === 0) return lines;
  const detailLines = detail.map((line, index) =>
    index === 0 ? `  ${style.dim("⎿")} ${line}` : `    ${line}`,
  );
  return [...lines, ...detailLines];
}

function interruptLabel(message: string): string {
  if (message === RUN_STOPPED_BY_USER_REASON) return "Interrupted by user";
  if (message === RUN_STOPPED_BY_PROVIDER_REASON) return "Interrupted by the provider";
  return message.length > 0 ? `Interrupted: ${message}` : "Interrupted";
}

function formatAnswerValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((entry) => formatAnswerValue(entry)).join(", ");
  if (typeof value === "string") return value;
  return stringifyValue(value).replaceAll("\n", " ");
}

export function renderEntry(entry: OrchestrationV2TurnItem, options: RenderEntryOptions): string[] {
  const width = Math.max(1, Math.floor(options.width));
  const style = options.style;
  const verbose = options.verbose;
  const dot = dotFor(entry.status, style);

  switch (entry.type) {
    case "user_message": {
      const lines = wrapText(entry.text, Math.max(1, width - 2));
      return withPrefixes(lines, `${style.accent("❯")} `, "  ");
    }
    case "assistant_message": {
      const lines = renderMarkdown(entry.text, { width: Math.max(1, width - 2), style });
      if (lines.length === 0) return [dot];
      return withPrefixes(lines, `${dot} `, "  ");
    }
    case "proposed_plan": {
      const lines = renderMarkdown(entry.markdown, { width: Math.max(1, width - 2), style });
      if (lines.length === 0) return [dot];
      return withPrefixes(lines, `${dot} `, "  ");
    }
    case "reasoning": {
      if (!verbose || entry.text.trim().length === 0) {
        return [style.dim("✻ Thinking…")];
      }
      const lines = wrapText(entry.text, Math.max(1, width - 2)).map((line) =>
        style.dim(style.italic(line)),
      );
      return withPrefixes(lines, `${style.dim("✻")} `, "  ");
    }
    case "dynamic_tool": {
      const name = entry.toolName ?? "tool";
      const argsMax = Math.max(8, width - visibleWidth(name) - 4);
      let lines = [`${dot} ${style.bold(name)}(${compactArgs(entry.input, argsMax)})`];
      const outputText =
        entry.outputOmitted === true
          ? options.resolvedOutput
          : entry.output === undefined
            ? undefined
            : stringifyValue(entry.output);
      if (outputText !== undefined && outputText.length > 0) {
        lines = addDetail(lines, wrappedSummary(outputText, width, verbose), style);
      }
      if (verbose && entry.viewedImagePath !== undefined) {
        lines = addDetail(lines, [entry.viewedImagePath], style);
      }
      return lines;
    }
    case "command_execution": {
      const failed =
        entry.status === "failed" ||
        entry.outputIndicatesFailure === true ||
        (entry.exitCode !== undefined && entry.exitCode !== 0);
      const commandDot = failed ? style.red("⏺") : dot;
      const commandText = verbose ? entry.input : entry.input.split("\n").join(" ");
      const argsMax = Math.max(8, width - 7);
      let lines = [`${commandDot} ${style.bold("Bash")}(${truncate(commandText, argsMax)})`];
      const detail: string[] = [];
      const body = entry.outputOmitted === true ? options.resolvedOutput : entry.output;
      if (body !== undefined && body.length > 0) {
        detail.push(...wrappedSummary(body, width, verbose));
      }
      if (entry.exitCode !== undefined) {
        const quietZero =
          !verbose &&
          (entry.outputOmitted === true || body === undefined || body.length === 0) &&
          entry.exitCode === 0;
        if (!quietZero) {
          detail.push(failed ? style.red(`exit ${entry.exitCode}`) : `exit ${entry.exitCode}`);
        }
      }
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "file_change": {
      let lines = [`${dot} ${style.bold("Edit")}(${entry.fileName})`];
      const detail: string[] = [];
      if (entry.additions !== undefined || entry.deletions !== undefined) {
        detail.push(`+${entry.additions ?? 0} -${entry.deletions ?? 0}`);
      }
      if (verbose && entry.diffStr !== undefined) {
        detail.push(...wrappedSummary(entry.diffStr, width, true));
      }
      if (verbose && entry.changes !== undefined) {
        detail.push(...entry.changes.map((change) => change.path));
      }
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "file_search": {
      let lines = [`${dot} ${style.bold("Search")}(${entry.pattern ?? ""})`];
      if (entry.results !== undefined) {
        const detail = entry.results.flatMap((result) => {
          const head = `${result.fileName}${result.line !== undefined ? `:${result.line}` : ""}`;
          return verbose && result.preview !== undefined ? [head, result.preview] : [head];
        });
        lines = addDetail(
          lines,
          verbose
            ? detail
            : [
                ...detail.slice(0, 3),
                ...(detail.length > 3 ? [`… +${detail.length - 3} lines`] : []),
              ],
          style,
        );
      }
      return lines;
    }
    case "web_search": {
      let lines = [
        `${dot} ${style.bold("WebSearch")}(${truncate((entry.patterns ?? []).join(", "), Math.max(8, width - 14))})`,
      ];
      if (entry.results !== undefined) {
        const detail = entry.results.map((result) => {
          if (result.title !== undefined && result.url !== undefined) {
            return `${result.title} ${style.dim(result.url)}`;
          }
          return result.title ?? result.url ?? "";
        });
        lines = addDetail(
          lines,
          verbose
            ? detail
            : [
                ...detail.slice(0, 3),
                ...(detail.length > 3 ? [`… +${detail.length - 3} lines`] : []),
              ],
          style,
        );
      }
      return lines;
    }
    case "subagent": {
      const promptText = entry.prompt.replaceAll("\n", " ");
      let lines = [
        `${dot} ${style.bold("Subagent")}(${truncate(promptText, Math.max(8, width - 14))})`,
      ];
      const detail: string[] = [];
      if (entry.progress !== undefined && entry.progress.length > 0) {
        detail.push(...wrappedSummary(entry.progress, width, verbose));
      }
      if (entry.result !== null && entry.result.length > 0) {
        detail.push(...wrappedSummary(entry.result, width, verbose));
      }
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "error": {
      const lines = wrapText(entry.failure.message, Math.max(1, width - 2));
      const rendered = withPrefixes(lines, `${style.red("✕")} `, "  ");
      if (verbose) {
        const meta = `${entry.failure.class}${entry.failure.code !== null ? ` · ${entry.failure.code}` : ""}`;
        rendered.push(style.dim(meta));
      }
      return rendered;
    }
    case "system_notice": {
      const bullet =
        entry.level === "error"
          ? style.red("•")
          : entry.level === "warning"
            ? style.yellow("•")
            : style.dim("•");
      return withPrefixes(wrapText(entry.message, Math.max(1, width - 2)), `${bullet} `, "  ");
    }
    case "todo_list": {
      const lines = [`${dot} ${style.bold("Todo")}`];
      if (verbose && entry.explanation !== undefined) {
        lines.push(
          ...wrapText(entry.explanation, Math.max(1, width - 2)).map(
            (line) => `  ${style.dim(line)}`,
          ),
        );
      }
      for (const step of entry.steps) {
        const marker = step.status === "completed" ? "☑" : step.status === "running" ? "◉" : "○";
        const stepLines = wrapText(step.text, Math.max(1, width - 5));
        stepLines.forEach((line, index) => {
          lines.push(index === 0 ? `  ${marker} ${line}` : `     ${line}`);
        });
      }
      return lines;
    }
    case "user_input_request": {
      let lines = [`${dot} ${style.bold("Questions")} (${entry.questions.length})`];
      const detail: string[] = [];
      if (entry.questionAnswer !== undefined) {
        const answers = entry.questionAnswer.answers as Record<string, unknown>;
        for (const question of entry.questions) {
          if (!(question.id in answers)) continue;
          const text = `${question.question}: ${formatAnswerValue(answers[question.id])}`;
          detail.push(...wrapText(text, Math.max(1, width - 6)));
        }
      } else {
        for (const question of entry.questions) {
          detail.push(
            ...wrapText(question.question, Math.max(1, width - 6)).map((line) => style.dim(line)),
          );
        }
      }
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "approval_request": {
      let lines = [`${dot} ${style.bold("Approval")}`];
      const detail: string[] = [];
      if (entry.prompt !== undefined) {
        detail.push(...wrapText(entry.prompt, Math.max(1, width - 6)));
      }
      if (entry.reason !== undefined) {
        detail.push(
          ...wrapText(entry.reason, Math.max(1, width - 6)).map((line) => style.dim(line)),
        );
      }
      if (entry.pushHooks !== undefined) {
        detail.push(`Push hooks on ${entry.pushHooks.branch}`);
        if (verbose) {
          detail.push(...entry.pushHooks.files);
          detail.push(...entry.pushHooks.commands.map((command) => command.command));
        }
      }
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "secret_request": {
      let lines = [`${dot} ${style.bold("Secret")}: ${entry.label}`];
      const detail: string[] = [];
      if (entry.reason.length > 0) {
        detail.push(...wrapText(entry.reason, Math.max(1, width - 6)));
      }
      if (entry.secretStatus !== "pending") detail.push(style.dim(entry.secretStatus));
      lines = addDetail(lines, detail, style);
      return lines;
    }
    case "notification": {
      let lines = [`${style.dim("•")} ${entry.summary}`];
      if (verbose && entry.detail !== undefined) {
        lines = addDetail(lines, wrappedSummary(entry.detail, width, true), style);
      }
      return lines;
    }
    case "checkpoint": {
      if (!verbose) return [];
      const count = entry.filesTotal?.count ?? entry.files.length;
      return [truncate(style.dim(`· checkpoint (${count} files)`), width)];
    }
    case "run_interrupt_request":
    case "run_interrupt_result": {
      return [truncate(style.dim(`  ⎿ ${interruptLabel(entry.message)}`), width)];
    }
    case "compaction": {
      if (!verbose) return [];
      const counts =
        entry.beforeTokenCount !== undefined || entry.afterTokenCount !== undefined
          ? ` (${entry.beforeTokenCount ?? "?"} → ${entry.afterTokenCount ?? "?"} tokens)`
          : "";
      return [truncate(style.dim(`· compaction${counts}`), width)];
    }
    case "handoff": {
      if (!verbose) return [];
      return [truncate(style.dim(`· handoff (${entry.strategy})`), width)];
    }
    case "fork": {
      if (!verbose) return [];
      return [truncate(style.dim("· fork"), width)];
    }
    case "thread_created": {
      if (!verbose) return [];
      return [truncate(style.dim(`· thread created (${entry.targetModel})`), width)];
    }
    case "link_request": {
      return [truncate(style.dim(`· link request (${entry.linkStatus})`), width)];
    }
    case "feedback_request": {
      return [truncate(style.dim(`· feedback request (${entry.feedbackStatus})`), width)];
    }
    case "handoff_request": {
      return [truncate(style.dim(`· handoff request (${entry.handoffStatus})`), width)];
    }
    default: {
      if (!verbose) return [];
      const raw = entry as unknown as { readonly type?: unknown; readonly title?: unknown };
      const label =
        typeof raw.title === "string" && raw.title.length > 0
          ? raw.title
          : typeof raw.type === "string"
            ? raw.type
            : "entry";
      return [truncate(style.dim(`· ${label}`), width)];
    }
  }
}

export interface RenderHeaderOptions {
  readonly title: string;
  readonly serverLabel?: string;
  readonly model?: string;
  readonly advisor?: string;
  readonly mode?: string;
  readonly width: number;
  readonly style: Style;
}

export function renderHeader(options: RenderHeaderOptions): string[] {
  const { style } = options;
  const rows: string[] = [`${style.accent("✻")} ${style.bold(options.title)}`];
  const labelRow = (label: string, value: string): string =>
    `  ${style.dim(label.padEnd(8))}${value}`;
  if (options.serverLabel !== undefined && options.serverLabel.length > 0) {
    rows.push(labelRow("server", options.serverLabel));
  }
  if (options.model !== undefined && options.model.length > 0) {
    const advisorPart =
      options.advisor !== undefined && options.advisor.length > 0
        ? ` ${style.dim(`· advisor ${options.advisor}`)}`
        : "";
    rows.push(labelRow("model", `${options.model}${advisorPart}`));
  }
  if (options.mode !== undefined && options.mode.length > 0) {
    rows.push(labelRow("mode", `${options.mode} ${style.dim("· /help for commands")}`));
  }

  const available = Math.max(1, Math.floor(options.width) - 4);
  const fitted = rows.map((row) => truncate(row, available));
  const inner = Math.max(0, ...fitted.map((row) => visibleWidth(row)));
  const borderLine = (left: string, right: string): string =>
    style.dim(left + "─".repeat(inner + 2) + right);
  const contentLine = (row: string): string =>
    `${style.dim("│")} ${row}${" ".repeat(Math.max(0, inner - visibleWidth(row)))} ${style.dim("│")}`;

  return [borderLine("╭", "╮"), ...fitted.map(contentLine), borderLine("╰", "╯")];
}

export interface RenderFooterOptions {
  readonly model?: string;
  readonly advisor?: string;
  readonly server?: string;
  readonly mode?: string;
  readonly hint?: string;
  readonly width: number;
  readonly style: Style;
}

export function renderFooter(options: RenderFooterOptions): string {
  const { style } = options;
  const width = Math.max(1, Math.floor(options.width));
  const separator = style.dim(" · ");
  const model =
    options.model !== undefined && options.model.length > 0 ? style.accent(options.model) : null;
  const advisor =
    options.advisor !== undefined && options.advisor.length > 0
      ? `advisor ${options.advisor}`
      : null;
  const server = options.server !== undefined && options.server.length > 0 ? options.server : null;
  const mode = options.mode !== undefined && options.mode.length > 0 ? options.mode : null;
  const hint = options.hint ?? "? for shortcuts";
  // Drop order when narrow: hint, then advisor, then mode, then server. The model stays last.
  const stages: Array<Array<string | null>> = [
    [model, advisor, server, mode, hint],
    [model, advisor, server, mode],
    [model, server, mode],
    [model, server],
    [model],
  ];
  for (const stage of stages) {
    const present = stage.filter((part): part is string => part !== null);
    if (present.length === 0) continue;
    const joined = present.join(separator);
    if (visibleWidth(joined) <= width) return joined;
  }
  return model === null ? truncate(hint, width) : truncate(model, width);
}

export interface RenderSpinnerLineOptions {
  readonly frame?: string;
  readonly label?: string;
  readonly elapsedSeconds?: number;
  readonly style: Style;
}

export function renderSpinnerLine(options: RenderSpinnerLineOptions): string {
  const frame = options.frame !== undefined && options.frame.length > 0 ? options.frame : "✳";
  const label =
    options.label !== undefined && options.label.length > 0 ? options.label : "Thinking…";
  const elapsed =
    options.elapsedSeconds !== undefined
      ? ` ${options.style.dim(`(${Math.max(0, Math.floor(options.elapsedSeconds))}s · esc to interrupt)`)}`
      : "";
  return `${options.style.accent(frame)} ${label}${elapsed}`;
}
