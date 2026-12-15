// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- the default scheduler and clock are the platform ones at this TTY boundary; tests inject fakes.
// Interactive Maestro controller: editor, transcript and prompts in, terminal frames out.
// The controller talks to a promise facade over the Effect session and an injectable
// terminal and scheduler, so tests drive it with fakes and no real TTY or timers.

import {
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ThreadAdvisorSettings,
} from "@kcode/contracts";
import type * as Effect from "effect/Effect";

import { BRACKETED_PASTE_ON, truncate, visibleWidth, wrapText, type Style } from "./ansi.ts";
import {
  createEditorState,
  editorActionForKey,
  editorReduce,
  layoutEditor,
  shouldContinueLine,
  type EditorState,
} from "./editor.ts";
import {
  approvalDecision,
  createApprovalPrompt,
  createSecretPrompt,
  createSelectPrompt,
  createUserInputPrompt,
  secretReduce,
  selectReduce,
  userInputReduce,
  renderSecretPrompt,
  renderSelectPrompt,
  renderUserInputPrompt,
  type SelectPromptState,
  type UserInputPromptState,
  type SecretPromptState,
} from "./inlinePrompts.ts";
import { createKeyParser, type KeyEvent, type KeyParser } from "./keys.ts";
import { renderEntry, renderFooter, renderHeader, renderSpinnerLine } from "./renderTranscript.ts";
import type { MaestroSession } from "./session.ts";
import {
  acceptSlashDropdown,
  completeSlash,
  createSlashRegistry,
  initSlashDropdown,
  parseSlashCommand,
  slashDropdownReduce,
  withGlobalSkills,
  type SlashCommandRegistry,
  type SlashDropdownState,
  type GlobalSkillSummary,
} from "./slashCommands.ts";
import { InlineScreen, type ScreenTerminal } from "./screen.ts";
import {
  activeRun,
  createTranscriptState,
  pendingRequest,
  pendingRequests,
  statusLine,
  transcriptReduce,
  type TranscriptState,
} from "./transcript.ts";
import { splitStableMarkdown } from "./markdown.ts";

export interface MaestroTerminal extends ScreenTerminal {
  readonly onInput: (callback: (chunk: string | Uint8Array) => void) => () => void;
  readonly onResize: (callback: () => void) => () => void;
}

export interface MaestroScheduler {
  readonly setTimeout: (run: () => void, millis: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly setInterval: (run: () => void, millis: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

const defaultMaestroScheduler: MaestroScheduler = {
  setTimeout: (run, millis) => setTimeout(run, millis),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (run, millis) => setInterval(run, millis),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

export interface MaestroHistoryData {
  readonly items: ReadonlyArray<{
    readonly item: Parameters<typeof renderEntry>[0];
  }>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
}

export interface MaestroAppSession {
  readonly threadId: string;
  readonly origin: string;
  readonly label: string;
  readonly local: boolean;
  readonly sendMessage: (
    text: string,
    options?: { readonly activeRunId?: string },
  ) => Promise<{ readonly messageId: string }>;
  readonly interrupt: (runId: string) => Promise<unknown>;
  readonly respondToApproval: (
    requestId: string,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly answerUserInput: (
    requestId: string,
    answers: ProviderUserInputAnswers,
  ) => Promise<unknown>;
  readonly dismissUserInput: (requestId: string) => Promise<unknown>;
  readonly answerSecret: (
    turnItemId: string,
    answer: SecretRequestAnswerInput["answer"],
  ) => Promise<unknown>;
  readonly setModel: (modelSelection: ModelSelection) => Promise<unknown>;
  readonly setAdvisor: (advisor: ThreadAdvisorSettings) => Promise<unknown>;
  readonly listGlobalSkills: () => Promise<ReadonlyArray<GlobalSkillSummary>>;
  readonly loadOlderHistory: (cursor: string) => Promise<MaestroHistoryData>;
  readonly newThread: (modelSelection: ModelSelection) => Promise<string>;
  readonly serverConfig: () => Promise<ServerConfig>;
  readonly getTurnItem: (id: string) => Promise<OrchestrationV2TurnItem | null>;
}

export interface MaestroAppOptions {
  readonly style: Style;
  readonly verbose?: boolean;
  readonly initialPrompt?: string;
  readonly serverConfig?: ServerConfig | null;
  readonly now?: () => number;
  readonly scheduler?: MaestroScheduler;
}

export interface MaestroApp {
  readonly start: () => void;
  readonly done: Promise<number>;
  readonly restore: () => void;
  readonly handleKey: (event: KeyEvent) => void;
  readonly handleStreamItem: (item: OrchestrationV2ThreadStreamItem) => void;
  readonly handleDisconnected: (message: string) => void;
  readonly handleSignal: (signal: "SIGINT" | "SIGTERM" | "SIGHUP") => void;
  readonly drain: () => Promise<void>;
  readonly editor: EditorState;
  readonly disconnectMessage: string | null;
  readonly exited: boolean;
}

type ActivePrompt =
  | {
      readonly kind: "approval";
      readonly key: string;
      readonly requestId: string;
      state: SelectPromptState;
    }
  | {
      readonly kind: "user-input";
      readonly key: string;
      readonly requestId: string;
      state: UserInputPromptState;
    }
  | {
      readonly kind: "secret";
      readonly key: string;
      readonly itemId: string;
      readonly fields: ReadonlyArray<{
        readonly name: string;
        readonly label: string;
        readonly placeholder?: string;
      }> | null;
      index: number;
      values: Record<string, string>;
      state: SecretPromptState;
    }
  | { readonly kind: "model-select"; state: SelectPromptState }
  | { readonly kind: "advisor-select"; state: SelectPromptState };

interface ThreadInfo {
  readonly modelSelection: ModelSelection;
  readonly advisor: ThreadAdvisorSettings | undefined;
  readonly runtimeMode: string;
}

const FINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const TOOL_TYPES: ReadonlySet<string> = new Set([
  "dynamic_tool",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "todo_list",
]);

const SPINNER_FRAMES = ["✳", "✻", "✺", "✶", "✻", "✳"] as const;
const REDRAW_MIN_MILLIS = 33;
const SPINNER_INTERVAL_MILLIS = 120;
const ESC_FLUSH_MILLIS = 50;
const CTRL_C_WINDOW_MILLIS = 2_000;

const messageOf = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

function modelMatches(
  input: string,
  config: ServerConfig,
): { readonly instanceId: string; readonly slug: string } | null {
  const needle = input.trim();
  if (needle.length === 0) return null;
  const slash = needle.indexOf("/");
  if (slash > 0) {
    const instanceId = needle.slice(0, slash);
    const slug = needle.slice(slash + 1);
    const provider = config.providers.find((candidate) => candidate.instanceId === instanceId);
    return provider?.models.some((model) => model.slug === slug) === true
      ? { instanceId, slug }
      : null;
  }
  let fallback: { readonly instanceId: string; readonly slug: string } | null = null;
  for (const provider of config.providers) {
    for (const model of provider.models) {
      const hit =
        model.slug === needle ||
        model.name === needle ||
        model.shortName === needle ||
        (model.aliases ?? []).includes(needle);
      if (!hit) continue;
      const found = { instanceId: String(provider.instanceId), slug: model.slug };
      if (model.isDefault === true || provider.enabled) return found;
      fallback ??= found;
    }
  }
  return fallback;
}

/** Resolves a `--model` value (`provider/model` or a bare slug or name) against the server config. */
export function resolveMaestroModelSelection(
  input: string,
  config: ServerConfig,
): ModelSelection | null {
  const match = modelMatches(input, config);
  return match === null
    ? null
    : { instanceId: ProviderInstanceId.make(match.instanceId), model: match.slug };
}

/** The model a fresh thread starts with when none is named: the settings default, else a provider default. */
export function defaultMaestroModelSelection(config: ServerConfig): ModelSelection | null {
  const configured = config.settings.defaultModelSelection ?? null;
  if (configured !== null) return configured;
  for (const provider of config.providers) {
    if (!provider.enabled) continue;
    const preferred =
      provider.models.find((model) => model.isDefault === true) ?? provider.models[0];
    if (preferred !== undefined) {
      return { instanceId: provider.instanceId, model: preferred.slug };
    }
  }
  return null;
}

function friendlyModelName(
  selection: ModelSelection | undefined,
  config: ServerConfig | null,
): string {
  if (selection === undefined) return "model";
  const provider = config?.providers.find(
    (candidate) => String(candidate.instanceId) === String(selection.instanceId),
  );
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  return model?.name ?? `${String(selection.instanceId)}/${selection.model}`;
}

function advisorLabel(
  advisor: ThreadAdvisorSettings | undefined,
  config: ServerConfig | null,
): string {
  if (advisor === undefined || advisor.mode === "auto") return "auto";
  if (advisor.mode === "off") return "off";
  return advisor.modelSelection === undefined
    ? "custom"
    : friendlyModelName(advisor.modelSelection, config);
}

export function createMaestroApp(input: {
  readonly session: MaestroAppSession;
  readonly terminal: MaestroTerminal;
  readonly options: MaestroAppOptions;
}): MaestroApp {
  const { session, terminal, options } = input;
  const style = options.style;
  const scheduler = options.scheduler ?? defaultMaestroScheduler;
  const now = options.now ?? (() => Date.now());
  const screen = new InlineScreen(terminal);
  const parser: KeyParser = createKeyParser();

  let editor: EditorState = createEditorState();
  let transcript: TranscriptState = createTranscriptState();
  let registry: SlashCommandRegistry = createSlashRegistry();
  let skillsCache: ReadonlyArray<GlobalSkillSummary> | null = null;
  let serverConfig: ServerConfig | null = options.serverConfig ?? null;
  let threadInfo: ThreadInfo | null = null;
  let verbose = options.verbose ?? false;
  let notice: string | null = null;
  let activePrompt: ActivePrompt | null = null;
  const handledPromptKeys = new Set<string>();
  let dropdown: SlashDropdownState | null = null;
  let dropdownQuery: string | null = null;

  const finalized = new Set<string>();
  const committedLineCounts = new Map<string, number>();
  const fetchedOutputs = new Map<string, string>();
  const outputFetchesStarted = new Set<string>();
  const outputFetchesDone = new Set<string>();
  const localEchoes: Array<{ messageId?: string; text: string }> = [];
  let needSeparator = false;
  let headerPrinted = false;
  let historyCursor: string | null = null;
  let pendingInitialPrompt = options.initialPrompt?.trim() ? options.initialPrompt : null;

  let started = false;
  let exited = false;
  let restored = false;
  let disconnectMessage: string | null = null;
  let resolveDone: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  const pendingOps = new Set<Promise<unknown>>();

  let busySince: number | null = null;
  let spinnerTick = 0;
  let spinnerTimer: unknown = null;
  let redrawTimer: unknown = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  let escFlushTimer: unknown = null;
  let ctrlCAt: number | null = null;

  const track = (promise: Promise<unknown>): Promise<unknown> => {
    pendingOps.add(promise);
    const settle = (): void => {
      pendingOps.delete(promise);
    };
    promise.then(settle, settle);
    return promise;
  };

  const commitLines = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    screen.commit(lines);
  };

  const commitChunk = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    commitLines(needSeparator ? ["", ...lines] : [...lines]);
    needSeparator = false;
  };

  const commitError = (cause: unknown): void => {
    commitChunk([style.red(`Error: ${messageOf(cause)}`)]);
    needSeparator = true;
  };

  const dispatch = (promise: Promise<unknown>, after?: () => void): void => {
    track(
      promise.then(
        () => {
          after?.();
          requestRedraw();
        },
        (cause) => {
          commitError(cause);
          requestRedraw();
        },
      ),
    );
  };

  const headerLines = (): string[] => {
    const info = threadInfo;
    const width = Math.max(1, terminal.columns);
    return renderHeader({
      title: "KCode Maestro",
      serverLabel: `${session.origin} (${session.local ? "local" : "remote"})`,
      ...(info === null
        ? {}
        : {
            model: friendlyModelName(info.modelSelection, serverConfig),
            advisor: advisorLabel(info.advisor, serverConfig),
          }),
      mode: info?.runtimeMode ?? "full-access",
      width,
      style,
    });
  };

  const entryWidth = (): number => Math.max(1, terminal.columns);

  const isOmittedTool = (entry: OrchestrationV2TurnItem): boolean =>
    (entry.type === "dynamic_tool" || entry.type === "command_execution") &&
    entry.outputOmitted === true;

  const renderOptionsFor = (
    entry: OrchestrationV2TurnItem,
  ): { width: number; style: Style; verbose: boolean; resolvedOutput?: string } => {
    const resolved = fetchedOutputs.get(String(entry.id));
    return {
      width: entryWidth(),
      style,
      verbose,
      ...(resolved === undefined ? {} : { resolvedOutput: resolved }),
    };
  };

  const startOutputFetch = (entry: OrchestrationV2TurnItem): void => {
    const id = String(entry.id);
    if (outputFetchesStarted.has(id)) return;
    outputFetchesStarted.add(id);
    const settle = (): void => {
      outputFetchesDone.add(id);
      processCommits();
      requestRedraw();
    };
    track(
      Promise.resolve()
        .then(() => session.getTurnItem(id))
        .then(
          (item) => {
            let text = "";
            if (item?.type === "dynamic_tool") {
              text =
                typeof item.output === "string"
                  ? item.output
                  : item.output === undefined
                    ? ""
                    : (JSON.stringify(item.output) ?? "");
            } else if (item?.type === "command_execution") {
              text = item.output ?? "";
            }
            fetchedOutputs.set(id, text);
          },
          () => undefined,
        )
        .then(settle, settle),
    );
  };

  const processCommits = (): void => {
    const width = entryWidth();
    const pending = pendingRequests(transcript);
    const pendingRequestIds = new Set(
      pending.flatMap((entry) => (entry.kind === "secret" ? [] : [String(entry.requestId)])),
    );
    const pendingSecretIds = new Set(
      pending.flatMap((entry) => (entry.kind === "secret" ? [String(entry.item.id)] : [])),
    );
    const seenRequest = (requestId: string): boolean =>
      transcript.runtimeRequests.some((request) => String(request.id) === requestId);

    for (const entry of transcript.entries) {
      const id = String(entry.id);
      if (finalized.has(id)) continue;

      if (entry.type === "user_message") {
        const echoIndex = localEchoes.findIndex(
          (echo) =>
            (echo.messageId !== undefined && echo.messageId === String(entry.messageId)) ||
            (echo.messageId === undefined && echo.text === entry.text),
        );
        if (echoIndex >= 0) {
          localEchoes.splice(echoIndex, 1);
        } else {
          commitChunk(renderEntry(entry, { width, style, verbose }));
        }
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (entry.type === "assistant_message" || entry.type === "proposed_plan") {
        const sourceText = entry.type === "assistant_message" ? entry.text : entry.markdown;
        const streaming = entry.streaming;
        if (streaming) {
          const stable = splitStableMarkdown(sourceText).stable;
          const committedCount = committedLineCounts.get(id) ?? 0;
          if (stable.length > 0) {
            const stableEntry =
              entry.type === "assistant_message"
                ? { ...entry, text: stable }
                : { ...entry, markdown: stable };
            const stableLines = renderEntry(stableEntry, { width, style, verbose });
            const fresh = stableLines.slice(committedCount);
            if (fresh.length > 0) {
              commitChunk(fresh);
              committedLineCounts.set(id, stableLines.length);
            }
          }
          break;
        }
        const full = renderEntry(entry, { width, style, verbose });
        commitChunk(full.slice(committedLineCounts.get(id) ?? 0));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (entry.type === "reasoning") {
        if (!verbose) {
          if (!entry.streaming) finalized.add(id);
          else break;
          continue;
        }
        if (entry.streaming) {
          const stable = splitStableMarkdown(entry.text).stable;
          const committedCount = committedLineCounts.get(id) ?? 0;
          if (stable.length > 0) {
            const stableLines = renderEntry({ ...entry, text: stable }, { width, style, verbose });
            const fresh = stableLines.slice(committedCount);
            if (fresh.length > 0) {
              commitChunk(fresh);
              committedLineCounts.set(id, stableLines.length);
            }
          }
          break;
        }
        const full = renderEntry(entry, { width, style, verbose });
        commitChunk(full.slice(committedLineCounts.get(id) ?? 0));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (entry.type === "approval_request" || entry.type === "user_input_request") {
        if (pendingRequestIds.has(String(entry.requestId))) break;
        if (!seenRequest(String(entry.requestId)) && !FINAL_STATUSES.has(entry.status)) break;
        commitChunk(renderEntry(entry, { width, style, verbose }));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (entry.type === "secret_request") {
        if (pendingSecretIds.has(id) || entry.secretStatus === "pending") break;
        commitChunk(renderEntry(entry, { width, style, verbose }));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (
        entry.type === "error" ||
        entry.type === "system_notice" ||
        entry.type === "notification"
      ) {
        commitChunk(renderEntry(entry, { width, style, verbose }));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (TOOL_TYPES.has(entry.type)) {
        if (!FINAL_STATUSES.has(entry.status)) break;
        if (verbose && isOmittedTool(entry) && !outputFetchesDone.has(id)) {
          startOutputFetch(entry);
          break;
        }
        commitChunk(renderEntry(entry, renderOptionsFor(entry)));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      if (entry.type === "run_interrupt_request") {
        const runKey = entry.runId === null ? null : String(entry.runId);
        const hasResult =
          runKey !== null &&
          transcript.entries.some(
            (candidate) =>
              candidate.type === "run_interrupt_result" &&
              candidate.runId !== null &&
              String(candidate.runId) === runKey,
          );
        const run =
          runKey === null
            ? undefined
            : transcript.runs.find((candidate) => String(candidate.id) === runKey);
        if (hasResult || run === undefined || FINAL_STATUSES.has(run.status)) {
          finalized.add(id);
          continue;
        }
        break;
      }

      if (
        entry.type === "link_request" ||
        entry.type === "feedback_request" ||
        entry.type === "handoff_request"
      ) {
        commitChunk(renderEntry(entry, { width, style, verbose }));
        finalized.add(id);
        needSeparator = true;
        continue;
      }

      const streamingField = (entry as unknown as { readonly streaming?: unknown }).streaming;
      if (streamingField === true) break;
      if (entry.status === "running" || entry.status === "pending" || entry.status === "waiting") {
        break;
      }
      const rendered = renderEntry(entry, renderOptionsFor(entry));
      if (rendered.length > 0) {
        commitChunk(rendered);
        needSeparator = true;
      }
      finalized.add(id);
    }
  };

  const ensurePrompt = (): void => {
    if (activePrompt !== null) return;
    const pending = pendingRequest(transcript);
    if (pending === null) return;
    const key =
      pending.kind === "secret"
        ? `secret:${String(pending.item.id)}`
        : `${pending.kind}:${String(pending.requestId)}`;
    if (handledPromptKeys.has(key)) return;
    if (pending.kind === "approval") {
      const promptText = pending.prompt ?? pending.reason ?? "Approval needed";
      activePrompt = {
        kind: "approval",
        key,
        requestId: String(pending.requestId),
        state: createApprovalPrompt(promptText, pending.options),
      };
      return;
    }
    if (pending.kind === "user-input") {
      if (pending.questions.length === 0) return;
      activePrompt = {
        kind: "user-input",
        key,
        requestId: String(pending.requestId),
        state: createUserInputPrompt(pending.questions),
      };
      return;
    }
    const fields =
      pending.item.fields !== undefined && pending.item.fields.length > 0
        ? pending.item.fields.map((field) => ({
            name: field.name,
            label: field.label,
            ...(field.placeholder !== undefined ? { placeholder: field.placeholder } : {}),
          }))
        : null;
    const firstField = fields?.[0];
    activePrompt = {
      kind: "secret",
      key,
      itemId: String(pending.item.id),
      fields,
      index: 0,
      values: {},
      state: createSecretPrompt(
        firstField === undefined
          ? pending.item.label
          : `${pending.item.label}: ${firstField.label}`,
        firstField?.placeholder ?? pending.item.placeholder,
      ),
    };
  };

  const currentDropdown = (): SlashDropdownState | null => {
    const text = editor.text;
    if (!text.startsWith("/") || text.includes("\n")) {
      dropdown = null;
      dropdownQuery = null;
      return null;
    }
    const items = completeSlash(registry, text);
    if (items.length === 0) {
      dropdown = null;
      dropdownQuery = null;
      return null;
    }
    if (dropdownQuery !== text || dropdown === null) {
      dropdown = initSlashDropdown(items);
      dropdownQuery = text;
    } else if (dropdown.items.length !== items.length) {
      dropdown = initSlashDropdown(items);
    }
    return dropdown;
  };

  const busyRun = (): ReturnType<typeof activeRun> => activeRun(transcript);

  const updateTimers = (): void => {
    const run = busyRun();
    if (run !== null && busySince === null) busySince = now();
    if (run === null) busySince = null;
    if (run !== null && spinnerTimer === null) {
      spinnerTimer = scheduler.setInterval(() => {
        spinnerTick += 1;
        requestRedraw();
      }, SPINNER_INTERVAL_MILLIS);
    }
    if (run === null && spinnerTimer !== null) {
      scheduler.clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const flushNow = (): void => {
    lastFlushAt = now();
    screen.flush();
  };

  const requestRedraw = (force = false): void => {
    if (exited) return;
    const frame = buildLive();
    screen.setLive(frame.lines, { row: frame.cursorRow, column: frame.cursorColumn });
    if (force) {
      if (redrawTimer !== null) {
        scheduler.clearTimeout(redrawTimer);
        redrawTimer = null;
      }
      flushNow();
      return;
    }
    const elapsed = now() - lastFlushAt;
    if (elapsed >= REDRAW_MIN_MILLIS) {
      flushNow();
      return;
    }
    if (redrawTimer === null) {
      redrawTimer = scheduler.setTimeout(() => {
        redrawTimer = null;
        requestRedraw();
      }, REDRAW_MIN_MILLIS - elapsed);
    }
  };

  const findCursorLine = (lines: readonly string[], needle: string): number => {
    const index = lines.findIndex((line) => line.includes(needle));
    return index < 0 ? lines.length - 1 : index;
  };

  const buildLive = (): {
    readonly lines: string[];
    readonly cursorRow: number;
    readonly cursorColumn: number;
  } => {
    const width = entryWidth();
    const lines: string[] = [];
    const pending = pendingRequest(transcript);

    for (const entry of transcript.entries) {
      const id = String(entry.id);
      if (finalized.has(id)) continue;
      if (entry.type === "assistant_message" || entry.type === "proposed_plan") {
        const full = renderEntry(entry, { width, style, verbose });
        lines.push(...full.slice(committedLineCounts.get(id) ?? 0));
      } else if (entry.type === "reasoning") {
        if (verbose && entry.text.trim().length > 0) {
          const full = renderEntry(entry, { width, style, verbose });
          lines.push(...full.slice(committedLineCounts.get(id) ?? 0));
        }
      } else if (
        entry.type === "approval_request" ||
        entry.type === "user_input_request" ||
        entry.type === "secret_request"
      ) {
        continue;
      } else {
        lines.push(...renderEntry(entry, renderOptionsFor(entry)));
      }
    }

    const run = busyRun();
    if (run !== null && pending === null && activePrompt === null) {
      const label = statusLine(transcript) || "Thinking…";
      const elapsedSeconds =
        busySince === null ? undefined : Math.max(0, (now() - busySince) / 1000);
      lines.push(
        renderSpinnerLine({
          frame: SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length]!,
          label,
          ...(elapsedSeconds === undefined ? {} : { elapsedSeconds }),
          style,
        }),
      );
    }

    if (notice !== null) lines.push(style.dim(notice));

    let cursorRow = lines.length;
    let cursorColumn = 0;

    if (activePrompt !== null) {
      const promptLines = renderActivePrompt(width);
      cursorRow = lines.length;
      lines.push(...promptLines);
      const positioned = promptCursor(promptLines, width);
      cursorRow += positioned.row;
      cursorColumn = positioned.column;
    } else {
      const prompt = `${style.accent("❯")} `;
      const layout = layoutEditor(editor, width, prompt);
      const rule = style.dim("─".repeat(width));
      lines.push(rule);
      cursorRow = lines.length + layout.cursorRow;
      cursorColumn = layout.cursorColumn;
      lines.push(...layout.lines, rule);
      const dd = currentDropdown();
      if (dd !== null && dd.items.length > 0) {
        lines.push(...dropdownLines(dd, width));
      }
    }

    const info = threadInfo;
    lines.push(
      renderFooter({
        model: info === null ? session.label : friendlyModelName(info.modelSelection, serverConfig),
        ...(info === null ? {} : { advisor: advisorLabel(info.advisor, serverConfig) }),
        server: session.label,
        ...(info?.runtimeMode === undefined ? {} : { mode: info.runtimeMode }),
        width,
        style,
      }),
    );

    return { lines, cursorRow, cursorColumn };
  };

  const dropdownLines = (state: SlashDropdownState, width: number): string[] => {
    const maxVisible = 8;
    const total = state.items.length;
    const nameWidth = Math.max(0, ...state.items.map((item) => item.name.length + 1));
    const half = Math.floor((maxVisible - 1) / 2);
    const start =
      total <= maxVisible
        ? 0
        : Math.min(Math.max(0, state.selectedIndex - half), total - maxVisible);
    const end = Math.min(total, start + maxVisible);
    const lines: string[] = [];
    if (start > 0) lines.push(truncate(`  ${style.dim(`↑ ${start} more`)}`, width));
    for (let index = start; index < end; index += 1) {
      const item = state.items[index]!;
      const selected = index === state.selectedIndex;
      const prefix = selected ? `${style.accent("❯")} ` : "  ";
      const name = `/${item.name}`;
      const renderedName = selected ? style.bold(name.padEnd(nameWidth)) : name.padEnd(nameWidth);
      lines.push(truncate(`${prefix}${renderedName}  ${style.dim(item.description)}`, width));
    }
    if (end < total) lines.push(truncate(`  ${style.dim(`↓ ${total - end} more`)}`, width));
    return lines;
  };

  const renderActivePrompt = (width: number): string[] => {
    if (activePrompt === null) return [];
    const renderOptions = { width, style, rows: terminal.rows };
    switch (activePrompt.kind) {
      case "approval":
      case "model-select":
      case "advisor-select":
        return renderSelectPrompt(activePrompt.state, renderOptions);
      case "user-input":
        return renderUserInputPrompt(activePrompt.state, renderOptions);
      case "secret":
        return renderSecretPrompt(activePrompt.state, renderOptions);
    }
  };

  const promptCursor = (
    promptLines: readonly string[],
    width: number,
  ): { readonly row: number; readonly column: number } => {
    if (activePrompt === null || promptLines.length === 0) {
      return { row: 0, column: 0 };
    }
    if (activePrompt.kind === "secret") {
      const row = findCursorLine(promptLines, "•");
      return { row, column: Math.min(width, visibleWidth(promptLines[row] ?? "")) };
    }
    if (activePrompt.kind === "user-input" && activePrompt.state.mode === "other") {
      const row = findCursorLine(promptLines, activePrompt.state.customText);
      return { row, column: Math.min(width, visibleWidth(promptLines[row] ?? "")) };
    }
    const last = promptLines.length - 1;
    return { row: last, column: Math.min(width, visibleWidth(promptLines[last] ?? "")) };
  };

  const restore = (): void => {
    if (restored) return;
    restored = true;
    terminal.write(screen.restoreText());
  };

  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    if (spinnerTimer !== null) {
      scheduler.clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    if (redrawTimer !== null) {
      scheduler.clearTimeout(redrawTimer);
      redrawTimer = null;
    }
    if (escFlushTimer !== null) {
      scheduler.clearTimeout(escFlushTimer);
      escFlushTimer = null;
    }
    restore();
    resolveDone(code);
  };

  const setEditor = (next: EditorState): void => {
    editor = next;
    notice = null;
    ctrlCAt = null;
  };

  const commitLocalUser = (text: string): void => {
    const width = entryWidth();
    const lines = wrapText(text, Math.max(1, width - 2)).map((line, index) =>
      index === 0 ? `${style.accent("❯")} ${line}` : `  ${line}`,
    );
    commitChunk(lines);
    needSeparator = true;
    localEchoes.push({ text });
  };

  const sendText = (text: string): void => {
    commitLocalUser(text);
    const echo = localEchoes[localEchoes.length - 1]!;
    const run = busyRun();
    dispatch(
      session
        .sendMessage(text, run === null ? undefined : { activeRunId: String(run.id) })
        .then((sent) => {
          echo.messageId = sent.messageId;
        }),
    );
  };

  const commitLocalOutput = (rawText: string, lines: readonly string[]): void => {
    commitChunk([style.dim(`❯ ${rawText}`), ...lines]);
    needSeparator = true;
  };

  const helpLines = (): string[] => {
    const width = entryWidth();
    const lines: string[] = [style.bold("Commands")];
    const nameWidth = Math.max(0, ...registry.map((command) => command.name.length + 1));
    for (const command of registry) {
      lines.push(`  ${style.dim(`/${command.name}`.padEnd(nameWidth))}  ${command.description}`);
    }
    const keyRows: ReadonlyArray<readonly [string, string]> = [
      ["enter", "send"],
      ["shift+enter", "add a line"],
      ["up/down", "history or menu"],
      ["esc", "interrupt a running turn"],
      ["ctrl+c", "clear input, press again to exit"],
      ["ctrl+d", "exit on empty input"],
      ["ctrl+l", "redraw"],
      ["ctrl+o", "toggle verbose detail"],
    ];
    const keyWidth = Math.max(0, ...keyRows.map(([key]) => key.length));
    lines.push("", style.bold("Keys"));
    for (const [key, description] of keyRows) {
      lines.push(`  ${style.dim(key.padEnd(keyWidth))}  ${description}`);
    }
    return lines.flatMap((line) => wrapText(line, width));
  };

  const statusLines = (): string[] => {
    const info = threadInfo;
    const run = busyRun();
    const row = (label: string, value: string): string => `${style.dim(label.padEnd(8))}${value}`;
    const lines = [
      row("server", `${session.origin} (${session.local ? "local" : "remote"})`),
      row("thread", session.threadId),
      row(
        "model",
        info === null ? "unknown" : friendlyModelName(info.modelSelection, serverConfig),
      ),
      row("advisor", info === null ? "auto" : advisorLabel(info.advisor, serverConfig)),
      row("mode", info?.runtimeMode ?? "full-access"),
      row("run", run === null ? "idle" : `${String(run.id)} (${run.status})`),
    ];
    if (serverConfig?.hostname !== undefined) lines.push(row("host", serverConfig.hostname));
    return lines;
  };

  const skillLines = (): string[] => {
    if (skillsCache === null) return ["Skills are still loading. Try again in a moment."];
    if (skillsCache.length === 0) return ["No global skills."];
    const names = skillsCache.map((skill) => `/kcode:${skill.slug}`);
    const nameWidth = Math.max(0, ...names.map((name) => name.length));
    return skillsCache.map(
      (skill, index) =>
        `${style.dim(names[index]!.padEnd(nameWidth))}  ${skill.description ?? skill.name ?? skill.slug}`,
    );
  };

  const loadSkills = (): void => {
    dispatch(
      session.listGlobalSkills().then((skills) => {
        skillsCache = skills;
        registry = withGlobalSkills(createSlashRegistry(), skills);
      }),
    );
  };

  const flattenModels = (): Array<{
    readonly instanceId: string;
    readonly slug: string;
    readonly label: string;
  }> => {
    if (serverConfig === null) return [];
    const models: Array<{ instanceId: string; slug: string; label: string }> = [];
    for (const provider of serverConfig.providers) {
      if (!provider.enabled) continue;
      const providerName = provider.displayName ?? String(provider.instanceId);
      for (const model of provider.models) {
        models.push({
          instanceId: String(provider.instanceId),
          slug: model.slug,
          label: `${providerName} · ${model.name}`,
        });
      }
    }
    return models;
  };

  const openModelSelect = (rawText: string): void => {
    const models = flattenModels();
    if (models.length === 0) {
      commitLocalOutput(rawText, ["No models are available from the server config."]);
      return;
    }
    const info = threadInfo;
    const currentIndex =
      info === null
        ? -1
        : models.findIndex(
            (model) =>
              String(info.modelSelection.instanceId) === model.instanceId &&
              info.modelSelection.model === model.slug,
          );
    commitLocalOutput(rawText, []);
    activePrompt = {
      kind: "model-select",
      state: createSelectPrompt(
        "Select a model",
        models.map((model, index) => ({
          label: model.label,
          value: `${model.instanceId}\u0000${model.slug}`,
          ...(index === currentIndex ? { current: true } : {}),
        })),
        currentIndex >= 0 ? currentIndex : 0,
        { filterable: true },
      ),
    };
  };

  const openAdvisorSelect = (rawText: string): void => {
    const models = flattenModels();
    const advisor = threadInfo?.advisor;
    let currentIndex = 0;
    if (advisor?.mode === "off") {
      currentIndex = 1;
    } else if (advisor?.mode === "custom" && advisor.modelSelection !== undefined) {
      const found = models.findIndex(
        (model) =>
          String(advisor.modelSelection!.instanceId) === model.instanceId &&
          advisor.modelSelection!.model === model.slug,
      );
      currentIndex = found >= 0 ? found + 2 : -1;
    }
    commitLocalOutput(rawText, []);
    activePrompt = {
      kind: "advisor-select",
      state: createSelectPrompt(
        "Select an advisor",
        [
          {
            label: "Auto",
            value: "auto",
            description: "The server picks an advisor model",
            ...(currentIndex === 0 ? { current: true } : {}),
          },
          {
            label: "Off",
            value: "off",
            description: "No advisor calls",
            ...(currentIndex === 1 ? { current: true } : {}),
          },
          ...models.map((model, index) => ({
            label: model.label,
            value: `custom\u0000${model.instanceId}\u0000${model.slug}`,
            ...(currentIndex === index + 2 ? { current: true } : {}),
          })),
        ],
        currentIndex >= 0 ? currentIndex : 0,
        { filterable: true },
      ),
    };
  };

  const decodePair = (
    value: string,
  ): { readonly instanceId: string; readonly slug: string } | null => {
    const parts = value.split("\u0000");
    if (parts.length !== 2) return null;
    return { instanceId: parts[0]!, slug: parts[1]! };
  };

  const loadHistory = (args: string, rawText: string): void => {
    const all = args === "all";
    if (historyCursor === null) {
      commitLocalOutput(rawText, ["No older history available."]);
      return;
    }
    commitLocalOutput(rawText, []);
    track(
      (async () => {
        let cursor: string | null = historyCursor;
        let pages = 0;
        while (cursor !== null && pages < 25) {
          const page: MaestroHistoryData = await session.loadOlderHistory(cursor);
          const width = entryWidth();
          for (const row of page.items) {
            commitChunk(renderEntry(row.item, { width, style, verbose }));
            needSeparator = true;
          }
          historyCursor = page.nextCursor;
          pages += 1;
          if (!all || !page.hasMoreHistory) break;
          cursor = page.nextCursor;
        }
      })().then(
        () => requestRedraw(),
        (cause) => {
          commitError(cause);
          requestRedraw();
        },
      ),
    );
  };

  const newThreadFlow = (): void => {
    const selection =
      threadInfo?.modelSelection ??
      (serverConfig === null ? null : defaultMaestroModelSelection(serverConfig));
    if (selection === null || selection === undefined) {
      commitChunk(["No model is available to start a new conversation."]);
      needSeparator = true;
      return;
    }
    track(
      session.newThread(selection).then(
        () => {
          transcript = createTranscriptState();
          finalized.clear();
          committedLineCounts.clear();
          localEchoes.length = 0;
          handledPromptKeys.clear();
          historyCursor = null;
          headerPrinted = false;
          activePrompt = null;
          threadInfo = {
            modelSelection: selection,
            advisor: undefined,
            runtimeMode: "full-access",
          };
          commitChunk([style.dim("Started a new conversation.")]);
          needSeparator = true;
          requestRedraw();
        },
        (cause) => {
          commitError(cause);
          requestRedraw();
        },
      ),
    );
  };

  const handleSlash = (name: string, args: string, rawText: string): void => {
    switch (name) {
      case "help":
        commitLocalOutput(rawText, helpLines());
        return;
      case "model": {
        if (args.length === 0) {
          openModelSelect(rawText);
          return;
        }
        if (serverConfig === null) {
          commitLocalOutput(rawText, ["Server config is still loading."]);
          return;
        }
        const selection = resolveMaestroModelSelection(args, serverConfig);
        if (selection === null) {
          commitLocalOutput(rawText, [`No model matches '${args}'.`]);
          return;
        }
        dispatch(session.setModel(selection), () => {
          if (threadInfo !== null) threadInfo = { ...threadInfo, modelSelection: selection };
        });
        return;
      }
      case "advisor": {
        if (args.length === 0) {
          openAdvisorSelect(rawText);
          return;
        }
        if (args === "auto") {
          dispatch(session.setAdvisor({ mode: "auto" }));
          return;
        }
        if (args === "off") {
          dispatch(session.setAdvisor({ mode: "off" }));
          return;
        }
        if (serverConfig === null) {
          commitLocalOutput(rawText, ["Server config is still loading."]);
          return;
        }
        const selection = resolveMaestroModelSelection(args, serverConfig);
        if (selection === null) {
          commitLocalOutput(rawText, [`No model matches '${args}'.`]);
          return;
        }
        dispatch(session.setAdvisor({ mode: "custom", modelSelection: selection }));
        return;
      }
      case "status":
        commitLocalOutput(rawText, statusLines());
        return;
      case "history":
        loadHistory(args, rawText);
        return;
      case "verbose": {
        if (args === "on") verbose = true;
        else if (args === "off") verbose = false;
        else if (args.length === 0) verbose = !verbose;
        else {
          commitLocalOutput(rawText, [`Usage: /verbose [on|off]`]);
          return;
        }
        commitLocalOutput(rawText, [`${style.dim("verbose")} ${verbose ? "on" : "off"}`]);
        return;
      }
      case "skills":
        commitLocalOutput(rawText, skillLines());
        return;
      case "clear": {
        screen.clearViewport(headerLines());
        needSeparator = true;
        return;
      }
      case "new":
        commitLocalOutput(rawText, []);
        newThreadFlow();
        return;
      case "exit":
      case "quit":
        exit(0);
        return;
      default:
        // Global Skill invocation: the web composer inserts `/kcode:<slug> ` as message
        // text and the server expands it when the turn starts, so send the same text.
        sendText(rawText);
        return;
    }
  };

  const submitText = (raw: string): void => {
    const text = raw.trim();
    if (text.length === 0) return;
    editor = editorReduce({ ...editor, text: raw, cursor: raw.length }, { type: "submit" });
    notice = null;
    ctrlCAt = null;
    const parsed = parseSlashCommand(text, registry);
    if (parsed !== null) {
      handleSlash(parsed.name, parsed.args, text);
      return;
    }
    sendText(text);
  };

  const handleEnter = (): void => {
    const dd = currentDropdown();
    const text = editor.text;
    if (dd !== null && dd.selectedIndex >= 0 && !/\s/.test(text) && text.length > 1) {
      const selected = dd.items[dd.selectedIndex];
      if (selected !== undefined && text !== `/${selected.name}`) {
        submitText(`/${selected.name}`);
        return;
      }
    }
    if (shouldContinueLine(editor)) {
      setEditor(editorReduce(editor, { type: "newline" }));
      return;
    }
    submitText(text);
  };

  const handleCtrlC = (): void => {
    const run = busyRun();
    if (run !== null) {
      notice = "interrupting…";
      dispatch(session.interrupt(String(run.id)));
      return;
    }
    if (editor.text.length > 0) {
      setEditor(editorReduce(editor, { type: "clear" }));
      return;
    }
    const at = now();
    if (ctrlCAt !== null && at - ctrlCAt <= CTRL_C_WINDOW_MILLIS) {
      exit(0);
      return;
    }
    ctrlCAt = at;
    notice = "Press Ctrl+C again to exit";
  };

  const routePromptKey = (event: KeyEvent): void => {
    if (activePrompt === null) return;
    const prompt = activePrompt;
    if (prompt.kind === "approval") {
      prompt.state = selectReduce(prompt.state, event);
      if (prompt.state.result !== null) {
        const decision = approvalDecision(prompt.state);
        handledPromptKeys.add(prompt.key);
        activePrompt = null;
        if (decision !== null) dispatch(session.respondToApproval(prompt.requestId, decision));
      }
      return;
    }
    if (prompt.kind === "model-select") {
      prompt.state = selectReduce(prompt.state, event);
      if (prompt.state.result !== null) {
        activePrompt = null;
        if (prompt.state.result.status === "submitted" && prompt.state.result.value !== null) {
          const decoded = decodePair(prompt.state.result.value);
          if (decoded !== null) {
            const selection = {
              instanceId: ProviderInstanceId.make(decoded.instanceId),
              model: decoded.slug,
            };
            dispatch(session.setModel(selection), () => {
              if (threadInfo !== null) threadInfo = { ...threadInfo, modelSelection: selection };
            });
          }
        }
      }
      return;
    }
    if (prompt.kind === "advisor-select") {
      prompt.state = selectReduce(prompt.state, event);
      if (prompt.state.result !== null) {
        activePrompt = null;
        if (prompt.state.result.status === "submitted" && prompt.state.result.value !== null) {
          const value = prompt.state.result.value;
          if (value === "auto") dispatch(session.setAdvisor({ mode: "auto" }));
          else if (value === "off") dispatch(session.setAdvisor({ mode: "off" }));
          else {
            const parts = value.split("\u0000");
            if (parts.length === 3) {
              dispatch(
                session.setAdvisor({
                  mode: "custom",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make(parts[1]!),
                    model: parts[2]!,
                  },
                }),
              );
            }
          }
        }
      }
      return;
    }
    if (prompt.kind === "user-input") {
      prompt.state = userInputReduce(prompt.state, event);
      if (prompt.state.result !== null) {
        handledPromptKeys.add(prompt.key);
        activePrompt = null;
        if (prompt.state.result.status === "submitted") {
          dispatch(session.answerUserInput(prompt.requestId, prompt.state.result.answers));
        } else {
          dispatch(session.dismissUserInput(prompt.requestId));
        }
      }
      return;
    }
    // secret
    prompt.state = secretReduce(prompt.state, event);
    if (prompt.state.result === null) return;
    if (prompt.state.result.status === "cancelled") {
      handledPromptKeys.add(prompt.key);
      activePrompt = null;
      dispatch(session.answerSecret(prompt.itemId, { type: "decline" }));
      return;
    }
    const value = prompt.state.result.value.trim();
    if (value.length === 0) {
      prompt.state = createSecretPrompt(prompt.state.prompt, prompt.state.placeholder);
      return;
    }
    if (prompt.fields === null) {
      handledPromptKeys.add(prompt.key);
      activePrompt = null;
      dispatch(session.answerSecret(prompt.itemId, { type: "save", secret: value }));
      return;
    }
    const field = prompt.fields[prompt.index];
    if (field === undefined) {
      handledPromptKeys.add(prompt.key);
      activePrompt = null;
      return;
    }
    prompt.values[field.name] = value;
    prompt.index += 1;
    const nextField = prompt.fields[prompt.index];
    if (nextField === undefined) {
      const values = { ...prompt.values };
      handledPromptKeys.add(prompt.key);
      activePrompt = null;
      dispatch(session.answerSecret(prompt.itemId, { type: "save", values }));
      return;
    }
    prompt.state = createSecretPrompt(
      `${prompt.state.prompt.split(":")[0]}: ${nextField.label}`,
      nextField.placeholder,
    );
  };

  const handleKey = (event: KeyEvent): void => {
    if (exited) return;
    if (activePrompt !== null) {
      routePromptKey(event);
      updateTimers();
      requestRedraw();
      return;
    }
    if (event.type === "ctrl") {
      switch (event.key) {
        case "c":
          handleCtrlC();
          updateTimers();
          requestRedraw();
          return;
        case "l":
          requestRedraw(true);
          return;
        case "o":
          verbose = !verbose;
          notice = `verbose ${verbose ? "on" : "off"}`;
          requestRedraw();
          return;
        case "d":
          if (editor.text.length === 0) {
            exit(0);
            return;
          }
          break;
        default:
          break;
      }
    }
    if (event.type === "escape") {
      const run = busyRun();
      if (run !== null) {
        notice = "interrupting…";
        dispatch(session.interrupt(String(run.id)));
      }
      updateTimers();
      requestRedraw();
      return;
    }
    if (event.type === "enter") {
      handleEnter();
      updateTimers();
      requestRedraw();
      return;
    }
    if (event.type === "ctrl-enter") {
      setEditor(editorReduce(editor, { type: "newline" }));
      requestRedraw();
      return;
    }
    if (event.type === "tab") {
      const dd = currentDropdown();
      if (dd !== null) {
        const accepted = acceptSlashDropdown(dd);
        if (accepted !== null) setEditor(editorReduce(editor, { type: "set", text: accepted }));
      }
      requestRedraw();
      return;
    }
    if ((event.type === "up" || event.type === "down") && currentDropdown() !== null) {
      dropdown = slashDropdownReduce(dropdown!, {
        type: event.type === "up" ? "move-up" : "move-down",
      });
      requestRedraw();
      return;
    }
    const action = editorActionForKey(event);
    if (action !== null) {
      setEditor(editorReduce(editor, action));
      dropdownQuery = null;
    }
    updateTimers();
    requestRedraw();
  };

  const handleSnapshot = (
    item: Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }>,
  ): void => {
    const projectionThread = item.projection.thread;
    threadInfo = {
      modelSelection: projectionThread.modelSelection,
      advisor: projectionThread.advisor,
      runtimeMode: String(projectionThread.runtimeMode),
    };
    historyCursor = item.historyCursor ?? null;

    if (!headerPrinted) {
      commitLines([...headerLines(), ""]);
      headerPrinted = true;
      needSeparator = false;
      const entries = transcript.entries;
      const userIndexes = entries.flatMap((entry, index) =>
        entry.type === "user_message" ? [index] : [],
      );
      const startIndex = userIndexes.length > 3 ? (userIndexes[userIndexes.length - 3] ?? 0) : 0;
      for (let index = 0; index < startIndex; index += 1) {
        const skipped = entries[index];
        if (skipped !== undefined) finalized.add(String(skipped.id));
      }
      if (startIndex > 0) {
        commitLines([style.dim("… earlier history: /history")]);
        needSeparator = true;
      }
    }
    processCommits();
    ensurePrompt();
    if (pendingInitialPrompt !== null) {
      const initial = pendingInitialPrompt;
      pendingInitialPrompt = null;
      submitText(initial);
    }
  };

  const handleStreamItem = (item: OrchestrationV2ThreadStreamItem): void => {
    if (exited) return;
    transcript = transcriptReduce(transcript, item);
    if (item.kind === "snapshot") {
      handleSnapshot(item);
    } else {
      processCommits();
      ensurePrompt();
    }
    updateTimers();
    requestRedraw();
  };

  const start = (): void => {
    if (started) return;
    started = true;
    terminal.onInput((chunk) => {
      if (escFlushTimer !== null) {
        scheduler.clearTimeout(escFlushTimer);
        escFlushTimer = null;
      }
      for (const event of parser.push(chunk)) handleKey(event);
      escFlushTimer = scheduler.setTimeout(() => {
        escFlushTimer = null;
        for (const event of parser.flush()) handleKey(event);
      }, ESC_FLUSH_MILLIS);
    });
    terminal.onResize(() => {
      screen.handleResize();
      requestRedraw(true);
    });
    if (serverConfig === null) {
      dispatch(
        session.serverConfig().then((config) => {
          serverConfig = config;
        }),
      );
    }
    loadSkills();
    requestRedraw(true);
  };

  const app: MaestroApp = {
    start,
    done,
    restore,
    handleKey,
    handleStreamItem,
    handleDisconnected: (message) => {
      disconnectMessage = message;
      exit(1);
    },
    handleSignal: (signal) => {
      if (signal === "SIGINT") {
        const run = busyRun();
        if (run !== null && activePrompt === null) {
          dispatch(session.interrupt(String(run.id)));
          return;
        }
        exit(130);
        return;
      }
      exit(signal === "SIGTERM" ? 143 : 129);
    },
    drain: async () => {
      while (pendingOps.size > 0) {
        await Promise.allSettled(Array.from(pendingOps));
      }
    },
    get editor() {
      return editor;
    },
    get disconnectMessage() {
      return disconnectMessage;
    },
    get exited() {
      return exited;
    },
  };
  return app;
}

/** Adapts the Effect session to the controller's promise facade. */
export function makeMaestroAppSession(
  session: MaestroSession,
  run: <Value, Error>(effect: Effect.Effect<Value, Error, never>) => Promise<Value>,
  options?: { readonly local?: boolean; readonly onThreadReplaced?: () => void },
): MaestroAppSession {
  return {
    get threadId() {
      return String(session.threadId);
    },
    origin: session.origin,
    label: session.label,
    local: options?.local ?? false,
    sendMessage: (text, sendOptions) =>
      run(
        session.sendMessage(
          text,
          sendOptions?.activeRunId === undefined
            ? undefined
            : { activeRunId: RunId.make(sendOptions.activeRunId) },
        ),
      ).then((sent) => ({ messageId: String(sent.messageId) })),
    interrupt: (runId) => run(session.interrupt(RunId.make(runId))),
    respondToApproval: (requestId, decision) =>
      run(session.respondToApproval(RuntimeRequestId.make(requestId), decision)),
    answerUserInput: (requestId, answers) =>
      run(session.answerUserInput(RuntimeRequestId.make(requestId), answers)),
    dismissUserInput: (requestId) =>
      run(session.dismissUserInput(RuntimeRequestId.make(requestId))),
    answerSecret: (turnItemId, answer) =>
      run(session.answerSecret(TurnItemId.make(turnItemId), answer)),
    setModel: (modelSelection) => run(session.setModel(modelSelection)),
    setAdvisor: (advisor) => run(session.setAdvisor(advisor)),
    listGlobalSkills: () =>
      run(session.listGlobalSkills).then((skills) =>
        skills.map((skill) => ({
          slug: skill.slug,
          name: skill.name,
          description: skill.description,
        })),
      ),
    loadOlderHistory: (cursor) =>
      run(session.loadOlderHistory(cursor)).then((page) => ({
        items: page.items.map((item) => ({ item: item.item })),
        nextCursor: page.nextCursor,
        hasMoreHistory: page.hasMoreHistory,
      })),
    newThread: (modelSelection) =>
      run(session.newThread(modelSelection)).then((threadId) => {
        options?.onThreadReplaced?.();
        return String(threadId);
      }),
    serverConfig: () => run(session.serverConfig),
    getTurnItem: (id) => run(session.getTurnItem(TurnItemId.make(id))),
  };
}

/** The real stdin/stdout terminal. Raw mode and bracketed paste start on `enable()`. */
export function makeProcessTerminal(
  input: NodeJS.ReadStream,
  output: NodeJS.WriteStream,
): MaestroTerminal & { readonly enable: () => void; readonly restore: () => void } {
  const inputCallbacks = new Set<(chunk: string | Uint8Array) => void>();
  const resizeCallbacks = new Set<() => void>();
  const onData = (chunk: Buffer): void => {
    for (const callback of inputCallbacks) callback(chunk);
  };
  const onResize = (): void => {
    for (const callback of resizeCallbacks) callback();
  };
  return {
    get columns() {
      return output.columns ?? 80;
    },
    get rows() {
      return output.rows ?? 24;
    },
    write: (text) => {
      output.write(text);
    },
    onInput: (callback) => {
      inputCallbacks.add(callback);
      return () => {
        inputCallbacks.delete(callback);
      };
    },
    onResize: (callback) => {
      resizeCallbacks.add(callback);
      return () => {
        resizeCallbacks.delete(callback);
      };
    },
    enable: () => {
      if (input.isTTY) input.setRawMode(true);
      input.resume();
      input.on("data", onData);
      output.on("resize", onResize);
      output.write(BRACKETED_PASTE_ON);
    },
    restore: () => {
      input.off("data", onData);
      output.off("resize", onResize);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
    },
  };
}
