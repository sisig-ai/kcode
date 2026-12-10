// Pure state machines and renderers for inline prompts: select, user-input questions,
// freeform text and masked secrets. Each machine exposes init, reduce and render.

import type {
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@kcode/contracts";

import { truncate, wrapText, type Style } from "./ansi.ts";
import type { KeyEvent } from "./keys.ts";

export interface InlinePromptRenderOptions {
  readonly width: number;
  readonly style: Style;
  readonly rows?: number;
}

function maxVisibleOptions(rows: number | undefined): number {
  const terminalRows = rows === undefined ? 24 : Math.floor(rows);
  return Math.max(1, Math.min(10, terminalRows - 8));
}

function listWindow(
  total: number,
  selected: number,
  maxVisible: number,
): { readonly start: number; readonly end: number } {
  if (total <= maxVisible) return { start: 0, end: total };
  const clamped = Math.max(0, Math.min(selected, total - 1));
  const half = Math.floor((maxVisible - 1) / 2);
  const start = Math.min(Math.max(0, clamped - half), total - maxVisible);
  return { start, end: start + maxVisible };
}

function distinctDescription(label: string, description: string | undefined): string | null {
  if (description === undefined || description.length === 0) return null;
  return description.trim() === label.trim() ? null : description;
}

function prevIndex(text: string, index: number): number {
  if (index <= 0) return 0;
  const unit = text.charCodeAt(index - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && index >= 2) {
    const lead = text.charCodeAt(index - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) return index - 2;
  }
  return index - 1;
}

function nextIndex(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const unit = text.charCodeAt(index);
  return unit >= 0xd800 && unit <= 0xdbff ? Math.min(text.length, index + 2) : index + 1;
}

function isWordCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  return /[\p{L}\p{N}_]/u.test(String.fromCodePoint(text.codePointAt(index) ?? 0));
}

function wordLeftPosition(text: string, cursor: number): number {
  let index = cursor;
  while (index > 0 && !isWordCharAt(text, prevIndex(text, index))) index = prevIndex(text, index);
  while (index > 0 && isWordCharAt(text, prevIndex(text, index))) index = prevIndex(text, index);
  return index;
}

function wordRightPosition(text: string, cursor: number): number {
  let index = cursor;
  while (index < text.length && !isWordCharAt(text, index)) index = nextIndex(text, index);
  while (index < text.length && isWordCharAt(text, index)) index = nextIndex(text, index);
  return index;
}

interface TextEdit {
  readonly value: string;
  readonly cursor: number;
}

function flattenNewlines(text: string): string {
  return text.replaceAll("\r\n", " ").replaceAll(/[\r\n]/g, " ");
}

// Shared single-line editing for freeform, secret and custom-answer fields.
// Returns null for keys the prompt itself handles (enter, escape, ctrl+c).
function editText(value: string, cursor: number, event: KeyEvent): TextEdit | null {
  switch (event.type) {
    case "text":
    case "paste": {
      const inserted = flattenNewlines(event.text);
      return {
        value: value.slice(0, cursor) + inserted + value.slice(cursor),
        cursor: cursor + inserted.length,
      };
    }
    case "backspace": {
      if (cursor === 0) return { value, cursor };
      const start = prevIndex(value, cursor);
      return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
    }
    case "alt-backspace": {
      const start = wordLeftPosition(value, cursor);
      return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
    }
    case "delete": {
      const end = nextIndex(value, cursor);
      return { value: value.slice(0, cursor) + value.slice(end), cursor };
    }
    case "left":
      return { value, cursor: prevIndex(value, cursor) };
    case "right":
      return { value, cursor: nextIndex(value, cursor) };
    case "alt-left":
    case "ctrl-left":
      return { value, cursor: wordLeftPosition(value, cursor) };
    case "alt-right":
    case "ctrl-right":
      return { value, cursor: wordRightPosition(value, cursor) };
    case "home":
      return { value, cursor: 0 };
    case "end":
      return { value, cursor: value.length };
    case "ctrl":
      switch (event.key) {
        case "a":
          return { value, cursor: 0 };
        case "e":
          return { value, cursor: value.length };
        case "w": {
          const start = wordLeftPosition(value, cursor);
          return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
        }
        case "u":
          return { value: value.slice(cursor), cursor: 0 };
        case "k":
          return { value: value.slice(0, cursor), cursor };
        case "d": {
          const end = nextIndex(value, cursor);
          return { value: value.slice(0, cursor) + value.slice(end), cursor };
        }
        default:
          return null;
      }
    default:
      return null;
  }
}

// The character at the cursor renders inverse, or a trailing inverse space at the end.
function withCursor(text: string, cursor: number, style: Style): string {
  const before = text.slice(0, cursor);
  if (cursor >= text.length) return before + style.inverse(" ");
  const at =
    prevIndex(text, nextIndex(text, cursor)) === cursor
      ? text.slice(cursor, nextIndex(text, cursor))
      : text[cursor]!;
  return before + style.inverse(at) + text.slice(nextIndex(text, cursor));
}

function indentWrap(text: string, prefix: string, width: number): string[] {
  const lines = wrapText(text, Math.max(1, width - prefix.length));
  return lines.map((line, index) =>
    index === 0 ? prefix + line : " ".repeat(prefix.length) + line,
  );
}

function isCancelKey(event: KeyEvent): boolean {
  return event.type === "escape" || (event.type === "ctrl" && event.key === "c");
}

export interface SelectOption {
  readonly label: string;
  readonly description?: string;
  readonly value: string;
  readonly current?: boolean;
}

const APPROVAL_CHOICES: readonly SelectOption[] = [
  { label: "Allow once", value: "accept" },
  { label: "Allow for session", value: "acceptForSession" },
  { label: "Always allow", value: "acceptAlways" },
  { label: "Deny", value: "decline" },
];

export interface SelectResult {
  readonly status: "submitted" | "cancelled";
  readonly value: string | null;
}

export interface SelectPromptState {
  readonly prompt: string;
  readonly options: readonly SelectOption[];
  readonly selectedIndex: number;
  readonly result: SelectResult | null;
  readonly filter: string;
  readonly filterable: boolean;
}

export function createSelectPrompt(
  prompt: string,
  options: readonly SelectOption[],
  initialIndex = 0,
  promptOptions?: { readonly filterable?: boolean },
): SelectPromptState {
  return {
    prompt,
    options,
    selectedIndex:
      options.length === 0 ? -1 : Math.max(0, Math.min(initialIndex, options.length - 1)),
    result: null,
    filter: "",
    filterable: promptOptions?.filterable ?? false,
  };
}

function selectOptionsFor(state: SelectPromptState): SelectOption[] {
  if (!state.filterable || state.filter.length === 0) return [...state.options];
  const needle = state.filter.toLowerCase();
  return state.options.filter((option) =>
    `${option.label} ${option.description ?? ""} ${option.value.replaceAll("\u0000", " ")}`
      .toLowerCase()
      .includes(needle),
  );
}

export function createApprovalPrompt(
  prompt: string,
  providerOptions?: readonly ProviderApprovalOption[],
): SelectPromptState {
  const options: readonly SelectOption[] =
    providerOptions !== undefined && providerOptions.length > 0
      ? providerOptions.map((option) => ({
          label: option.label,
          value: option.decision,
          ...(option.warning !== undefined ? { description: option.warning } : {}),
        }))
      : APPROVAL_CHOICES;
  return createSelectPrompt(prompt, options);
}

const APPROVAL_DECISIONS: ReadonlySet<string> = new Set([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);

export function approvalDecision(state: SelectPromptState): ProviderApprovalDecision | null {
  if (state.result === null) return null;
  if (state.result.status === "cancelled") return "cancel";
  const value = state.result.value;
  return value !== null && APPROVAL_DECISIONS.has(value)
    ? (value as ProviderApprovalDecision)
    : null;
}

export function selectReduce(state: SelectPromptState, event: KeyEvent): SelectPromptState {
  if (state.result !== null) return state;
  if (isCancelKey(event)) {
    return { ...state, result: { status: "cancelled", value: null } };
  }
  const visible = selectOptionsFor(state);
  if (state.filterable) {
    if (event.type === "backspace" && state.filter.length > 0) {
      const end = prevIndex(state.filter, state.filter.length);
      return {
        ...state,
        filter: state.filter.slice(0, end),
        selectedIndex: visible.length > 0 ? 0 : -1,
      };
    }
    if (event.type === "alt-backspace") {
      return {
        ...state,
        filter: "",
        selectedIndex: state.options.length === 0 ? -1 : Math.max(0, state.selectedIndex),
      };
    }
    if (event.type === "text" || event.type === "paste") {
      const inserted = flattenNewlines(event.text);
      if (inserted.length === 0) return state;
      return { ...state, filter: state.filter + inserted, selectedIndex: 0 };
    }
  }
  if (event.type === "up" && visible.length > 0) {
    const selectedIndex = (state.selectedIndex - 1 + visible.length) % visible.length;
    return { ...state, selectedIndex };
  }
  if (event.type === "down" && visible.length > 0) {
    const selectedIndex = (state.selectedIndex + 1) % visible.length;
    return { ...state, selectedIndex };
  }
  if (event.type === "enter" && visible.length > 0) {
    return {
      ...state,
      result: { status: "submitted", value: visible[state.selectedIndex]?.value ?? null },
    };
  }
  if (!state.filterable && event.type === "text" && /^[1-9]$/.test(event.text)) {
    const index = Number.parseInt(event.text, 10) - 1;
    const option = state.options[index];
    if (option !== undefined) {
      return {
        ...state,
        selectedIndex: index,
        result: { status: "submitted", value: option.value },
      };
    }
  }
  return state;
}

export function renderSelectPrompt(
  state: SelectPromptState,
  options: InlinePromptRenderOptions,
): string[] {
  const { style } = options;
  const width = Math.max(1, Math.floor(options.width));
  const filterSuffix =
    state.filterable && state.filter.length > 0 ? ` ${style.dim(`[${state.filter}]`)}` : "";
  const lines: string[] = [...wrapText(`${style.bold(state.prompt)}${filterSuffix}`, width)];
  const visible = selectOptionsFor(state);
  if (visible.length === 0) {
    lines.push(style.dim(state.filter.length > 0 ? "(no matches)" : "(no options)"));
    return lines;
  }
  const maxVisible = maxVisibleOptions(options.rows);
  const { start, end } = listWindow(visible.length, state.selectedIndex, maxVisible);
  if (start > 0) lines.push(style.dim(`↑ ${start} more`));
  for (let index = start; index < end; index += 1) {
    const option = visible[index]!;
    const selected = index === state.selectedIndex;
    const prefix = selected ? `${style.accent("❯")} ${index + 1}. ` : `  ${index + 1}. `;
    const label = selected ? style.bold(option.label) : option.label;
    const currentSuffix = option.current === true ? ` ${style.dim("(current)")}` : "";
    const description = distinctDescription(option.label, option.description);
    const descriptionSuffix = description === null ? "" : ` ${style.dim(`: ${description}`)}`;
    lines.push(...indentWrap(`${label}${currentSuffix}${descriptionSuffix}`, prefix, width));
  }
  if (end < visible.length) lines.push(style.dim(`↓ ${visible.length - end} more`));
  return lines;
}

// The exact shape the server expects in `runtime-request.respond` `answers`, matching
// web's buildPendingUserInputAnswers: a string for single-select and custom answers,
// a string array for multi-select, options without a value answered by their label.
export type UserInputAnswerValue = string | readonly string[];
export type UserInputAnswers = Readonly<Record<string, UserInputAnswerValue>>;

export interface UserInputPromptResultSubmitted {
  readonly status: "submitted";
  readonly answers: UserInputAnswers;
}
export interface UserInputPromptResultCancelled {
  readonly status: "cancelled";
}
export type UserInputPromptResult = UserInputPromptResultSubmitted | UserInputPromptResultCancelled;

export interface UserInputPromptState {
  readonly questions: readonly OrchestrationV2UserInputQuestion[];
  readonly questionIndex: number;
  readonly answers: Record<string, UserInputAnswerValue>;
  readonly selectedIndex: number;
  readonly selectedValues: readonly string[];
  readonly mode: "list" | "other";
  readonly customText: string;
  readonly customCursor: number;
  readonly result: UserInputPromptResult | null;
}

interface QuestionFields {
  readonly selectedIndex: number;
  readonly selectedValues: readonly string[];
  readonly mode: "list" | "other";
  readonly customText: string;
  readonly customCursor: number;
}

function freshQuestionFields(question: OrchestrationV2UserInputQuestion): QuestionFields {
  if (question.initialAnswer !== undefined && question.allowCustomAnswer !== false) {
    return {
      selectedIndex: question.options.length,
      selectedValues: [],
      mode: "other",
      customText: question.initialAnswer,
      customCursor: question.initialAnswer.length,
    };
  }
  return {
    selectedIndex: 0,
    selectedValues: [],
    mode: "list",
    customText: "",
    customCursor: 0,
  };
}

export function createUserInputPrompt(
  questions: readonly OrchestrationV2UserInputQuestion[],
): UserInputPromptState {
  const first = questions[0];
  return {
    questions,
    questionIndex: 0,
    answers: {},
    ...(first !== undefined ? freshQuestionFields(first) : freshQuestionFields(emptyQuestion())),
    result: null,
  };
}

function emptyQuestion(): OrchestrationV2UserInputQuestion {
  return { id: "", header: "", question: "", options: [] };
}

function currentUserInputQuestion(
  state: UserInputPromptState,
): OrchestrationV2UserInputQuestion | null {
  return state.questions[state.questionIndex] ?? null;
}

function customAllowed(question: OrchestrationV2UserInputQuestion): boolean {
  return question.allowCustomAnswer !== false;
}

function rowCount(question: OrchestrationV2UserInputQuestion): number {
  return question.options.length + (customAllowed(question) ? 1 : 0);
}

function optionAnswerValue(option: OrchestrationV2UserInputQuestion["options"][number]): string {
  return option.value ?? option.label.trim();
}

function effectiveCustomText(
  state: UserInputPromptState,
  question: OrchestrationV2UserInputQuestion,
): string {
  if (state.mode !== "other") return "";
  return question.initialAnswer !== undefined ? state.customText : state.customText.trim();
}

function canAdvance(
  state: UserInputPromptState,
  question: OrchestrationV2UserInputQuestion,
): boolean {
  const custom = effectiveCustomText(state, question);
  if (custom.length > 0) return true;
  if (question.options.length === 0) return question.required === false;
  if (question.multiSelect === true) {
    if (state.selectedValues.length >= (question.minSelections ?? 1)) return true;
    return state.selectedValues.length === 0 && question.required === false;
  }
  return state.selectedIndex >= 0 && state.selectedIndex < question.options.length;
}

function toggleSelectedValue(values: readonly string[], value: string): string[] {
  return values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value];
}

function confirmQuestion(state: UserInputPromptState): UserInputPromptState {
  const question = currentUserInputQuestion(state);
  if (question === null) return state;
  const answers: Record<string, UserInputAnswerValue> = { ...state.answers };
  const custom = effectiveCustomText(state, question);
  if (question.options.length === 0 && question.required === false && custom.length === 0) {
    answers[question.id] = "";
  } else if (custom.length > 0) {
    answers[question.id] =
      question.initialAnswer !== undefined ? state.customText : state.customText.trim();
  } else if (question.multiSelect === true) {
    if (state.selectedValues.length > 0) answers[question.id] = [...state.selectedValues];
  } else {
    const option = question.options[state.selectedIndex];
    if (option !== undefined) answers[question.id] = optionAnswerValue(option);
  }

  if (state.questionIndex >= state.questions.length - 1) {
    return { ...state, answers, result: { status: "submitted", answers } };
  }
  const nextIndex = state.questionIndex + 1;
  const nextQuestion = state.questions[nextIndex]!;
  return {
    ...state,
    answers,
    questionIndex: nextIndex,
    ...freshQuestionFields(nextQuestion),
  };
}

export function userInputReduce(
  state: UserInputPromptState,
  event: KeyEvent,
): UserInputPromptState {
  if (state.result !== null) return state;
  const question = currentUserInputQuestion(state);
  if (question === null) return state;

  if (state.mode === "other") {
    if (event.type === "escape") {
      return { ...state, mode: "list" };
    }
    if (event.type === "ctrl" && event.key === "c") {
      return { ...state, result: { status: "cancelled" } };
    }
    if (event.type === "enter") {
      return canAdvance(state, question) ? confirmQuestion(state) : state;
    }
    const edited = editText(state.customText, state.customCursor, event);
    if (edited !== null) {
      return { ...state, customText: edited.value, customCursor: edited.cursor };
    }
    return state;
  }

  if (isCancelKey(event)) return { ...state, result: { status: "cancelled" } };
  const rows = rowCount(question);
  if (event.type === "up" && rows > 0) {
    return { ...state, selectedIndex: (state.selectedIndex - 1 + rows) % rows };
  }
  if (event.type === "down" && rows > 0) {
    return { ...state, selectedIndex: (state.selectedIndex + 1) % rows };
  }
  if (event.type === "text") {
    if (question.multiSelect === true && event.text === " ") {
      const option = question.options[state.selectedIndex];
      if (option !== undefined) {
        return {
          ...state,
          selectedValues: toggleSelectedValue(state.selectedValues, optionAnswerValue(option)),
        };
      }
      return state;
    }
    if (/^[1-9]$/.test(event.text)) {
      const index = Number.parseInt(event.text, 10) - 1;
      const option = question.options[index];
      if (option === undefined) return state;
      if (question.multiSelect === true) {
        return {
          ...state,
          selectedIndex: index,
          selectedValues: toggleSelectedValue(state.selectedValues, optionAnswerValue(option)),
        };
      }
      return confirmQuestion({ ...state, selectedIndex: index });
    }
    return state;
  }
  if (event.type === "enter") {
    const onOtherRow = customAllowed(question) && state.selectedIndex >= question.options.length;
    if (onOtherRow) {
      const seeded =
        question.initialAnswer !== undefined && state.customText === ""
          ? question.initialAnswer
          : state.customText;
      return {
        ...state,
        mode: "other",
        customText: seeded,
        customCursor: seeded.length,
      };
    }
    return canAdvance(state, question) ? confirmQuestion(state) : state;
  }
  return state;
}

export function renderUserInputPrompt(
  state: UserInputPromptState,
  options: InlinePromptRenderOptions,
): string[] {
  const { style } = options;
  const width = Math.max(1, Math.floor(options.width));
  const question = currentUserInputQuestion(state);
  if (question === null) return [style.dim("(no questions)")];
  const lines: string[] = [];
  lines.push(
    ...wrapText(
      style.dim(`${question.header} (${state.questionIndex + 1}/${state.questions.length})`),
      width,
    ),
  );
  lines.push(...wrapText(style.bold(question.question), width));

  const totalRows = question.options.length + (customAllowed(question) ? 1 : 0);
  const maxVisible = maxVisibleOptions(options.rows);
  const { start, end } = listWindow(totalRows, state.selectedIndex, maxVisible);
  if (start > 0) lines.push(style.dim(`↑ ${start} more`));
  for (let rowIndex = start; rowIndex < end; rowIndex += 1) {
    const option = question.options[rowIndex];
    if (option !== undefined) {
      const selected = rowIndex === state.selectedIndex;
      const marker = selected ? `${style.accent("❯")} ` : "  ";
      const checkbox =
        question.multiSelect === true
          ? state.selectedValues.includes(optionAnswerValue(option))
            ? "☑ "
            : "☐ "
          : "";
      const prefix = `${marker}${checkbox}`;
      const label = selected ? style.bold(option.label) : option.label;
      const description = distinctDescription(option.label, option.description);
      const descriptionSuffix = description === null ? "" : ` ${style.dim(`: ${description}`)}`;
      lines.push(...indentWrap(`${label}${descriptionSuffix}`, prefix, width));
    } else if (customAllowed(question)) {
      const selected = state.selectedIndex >= question.options.length && state.mode === "list";
      const prefix = selected ? `${style.accent("❯")} ` : "  ";
      const label = state.mode === "other" ? "Other…" : selected ? style.bold("Other…") : "Other…";
      lines.push(...indentWrap(label, prefix, width));
    }
  }
  if (end < totalRows) lines.push(style.dim(`↓ ${totalRows - end} more`));

  if (state.mode === "other") {
    lines.push(...indentWrap(withCursor(state.customText, state.customCursor, style), "  ", width));
    lines.push(style.dim("enter confirm · esc back"));
  } else if (question.multiSelect === true) {
    lines.push(style.dim("space toggle · enter confirm · esc cancel"));
  } else {
    lines.push(style.dim("enter select · esc cancel"));
  }
  return lines;
}

export interface FreeformPromptResultSubmitted {
  readonly status: "submitted";
  readonly value: string;
}
export interface FreeformPromptResultCancelled {
  readonly status: "cancelled";
}
export type FreeformPromptResult = FreeformPromptResultSubmitted | FreeformPromptResultCancelled;

export interface FreeformPromptState {
  readonly prompt: string;
  readonly value: string;
  readonly cursor: number;
  readonly result: FreeformPromptResult | null;
}

export function createFreeformPrompt(prompt: string, initial = ""): FreeformPromptState {
  return { prompt, value: initial, cursor: initial.length, result: null };
}

export function freeformReduce(state: FreeformPromptState, event: KeyEvent): FreeformPromptState {
  if (state.result !== null) return state;
  if (isCancelKey(event)) return { ...state, result: { status: "cancelled" } };
  if (event.type === "enter")
    return { ...state, result: { status: "submitted", value: state.value } };
  const edited = editText(state.value, state.cursor, event);
  if (edited !== null) return { ...state, value: edited.value, cursor: edited.cursor };
  return state;
}

export function renderFreeformPrompt(
  state: FreeformPromptState,
  options: InlinePromptRenderOptions,
): string[] {
  const { style } = options;
  const width = Math.max(1, Math.floor(options.width));
  const lines: string[] = [...wrapText(style.bold(state.prompt), width)];
  const rendered = truncate(withCursor(state.value, state.cursor, style), Math.max(1, width - 2));
  lines.push(`${style.accent("❯")} ${rendered}`);
  return lines;
}

export interface SecretPromptResultSubmitted {
  readonly status: "submitted";
  readonly value: string;
}
export interface SecretPromptResultCancelled {
  readonly status: "cancelled";
}
export type SecretPromptResult = SecretPromptResultSubmitted | SecretPromptResultCancelled;

export interface SecretPromptState {
  readonly prompt: string;
  readonly placeholder?: string;
  readonly value: string;
  readonly cursor: number;
  readonly result: SecretPromptResult | null;
}

export function createSecretPrompt(prompt: string, placeholder?: string): SecretPromptState {
  return {
    prompt,
    ...(placeholder !== undefined ? { placeholder } : {}),
    value: "",
    cursor: 0,
    result: null,
  };
}

export function secretReduce(state: SecretPromptState, event: KeyEvent): SecretPromptState {
  if (state.result !== null) return state;
  if (isCancelKey(event)) return { ...state, result: { status: "cancelled" } };
  if (event.type === "enter")
    return { ...state, result: { status: "submitted", value: state.value } };
  const edited = editText(state.value, state.cursor, event);
  if (edited !== null) return { ...state, value: edited.value, cursor: edited.cursor };
  return state;
}

export function renderSecretPrompt(
  state: SecretPromptState,
  options: InlinePromptRenderOptions,
): string[] {
  const { style } = options;
  const width = Math.max(1, Math.floor(options.width));
  const lines: string[] = [...wrapText(style.bold(state.prompt), width)];
  const characters = Array.from(state.value);
  if (characters.length === 0 && state.placeholder !== undefined) {
    lines.push(`${style.accent("❯")} ${style.dim(state.placeholder)}`);
    return lines;
  }
  const cursorIndex = Array.from(state.value.slice(0, state.cursor)).length;
  const bullets = characters.map((_, index) => (index === cursorIndex ? style.inverse("•") : "•"));
  const masked =
    cursorIndex >= characters.length ? bullets.join("") + style.inverse(" ") : bullets.join("");
  lines.push(`${style.accent("❯")} ${truncate(masked, Math.max(1, width - 2))}`);
  return lines;
}
