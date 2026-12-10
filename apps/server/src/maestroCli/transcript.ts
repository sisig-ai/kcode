// Pure reducer over the thread stream: snapshots and events in, a transcript view model out.
// Unknown item, event and turn-item types are ignored without throwing.

import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  RuntimeRequestId,
} from "@kcode/contracts";

export type TranscriptEntry = OrchestrationV2TurnItem;

type ApprovalTurnItem = Extract<OrchestrationV2TurnItem, { type: "approval_request" }>;
type UserInputTurnItem = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
type SecretTurnItem = Extract<OrchestrationV2TurnItem, { type: "secret_request" }>;

export type PendingRequest =
  | {
      readonly kind: "approval";
      readonly requestId: RuntimeRequestId;
      readonly request: OrchestrationV2RuntimeRequest;
      readonly item: ApprovalTurnItem | null;
      readonly prompt?: string;
      readonly reason?: string;
      readonly options?: readonly ProviderApprovalOption[];
    }
  | {
      readonly kind: "user-input";
      readonly requestId: RuntimeRequestId;
      readonly request: OrchestrationV2RuntimeRequest;
      readonly item: UserInputTurnItem | null;
      readonly questions: readonly OrchestrationV2UserInputQuestion[];
    }
  | {
      readonly kind: "secret";
      readonly requestId: null;
      readonly item: SecretTurnItem;
    };

export interface TranscriptState {
  readonly entries: readonly TranscriptEntry[];
  readonly runs: readonly OrchestrationV2Run[];
  readonly runtimeRequests: readonly OrchestrationV2RuntimeRequest[];
  readonly lastSequence: number | null;
}

export function createTranscriptState(): TranscriptState {
  return { entries: [], runs: [], runtimeRequests: [], lastSequence: null };
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

function upsertById<T extends { readonly id: unknown }>(items: readonly T[], next: T): T[] {
  const index = items.findIndex((item) => String(item.id) === String(next.id));
  if (index < 0) return [...items, next];
  const copy = [...items];
  copy[index] = next;
  return copy;
}

function findLastEntry(
  entries: readonly TranscriptEntry[],
  predicate: (entry: TranscriptEntry) => boolean,
): TranscriptEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (predicate(entry)) return entry;
  }
  return undefined;
}

export function transcriptReduce(
  state: TranscriptState,
  item: OrchestrationV2ThreadStreamItem,
): TranscriptState {
  if (item === null || typeof item !== "object") return state;

  switch (item.kind) {
    case "synchronized":
      return state;
    case "snapshot": {
      const projection = item.projection;
      const turnItems: readonly TranscriptEntry[] =
        projection.turnItems.length > 0
          ? projection.turnItems
          : projection.visibleTurnItems.map((row) => row.item);
      let entries: readonly TranscriptEntry[] = [];
      for (const entry of turnItems) {
        if (entry !== null && typeof entry === "object" && "id" in entry) {
          entries = upsertById(entries, entry);
        }
      }
      return {
        entries,
        runs: [...projection.runs],
        runtimeRequests: [...projection.runtimeRequests],
        lastSequence: item.snapshotSequence,
      };
    }
    case "event": {
      const withSequence: TranscriptState = { ...state, lastSequence: item.sequence };
      const event = item.event;
      if (event === null || typeof event !== "object") return withSequence;
      switch (event.type) {
        case "turn-item.updated": {
          const payload = event.payload;
          if (payload === null || typeof payload !== "object" || !("id" in payload)) {
            return withSequence;
          }
          return { ...withSequence, entries: upsertById(withSequence.entries, payload) };
        }
        case "run.created":
        case "run.updated": {
          const payload = event.payload;
          if (payload === null || typeof payload !== "object" || !("id" in payload)) {
            return withSequence;
          }
          return { ...withSequence, runs: upsertById(withSequence.runs, payload) };
        }
        case "runtime-request.updated": {
          const payload = event.payload;
          if (payload === null || typeof payload !== "object" || !("id" in payload)) {
            return withSequence;
          }
          return {
            ...withSequence,
            runtimeRequests: upsertById(withSequence.runtimeRequests, payload),
          };
        }
        default:
          return withSequence;
      }
    }
    case "unknown-event":
      return { ...state, lastSequence: item.sequence };
    default:
      return state;
  }
}

export function activeRun(state: TranscriptState): OrchestrationV2Run | null {
  let best: OrchestrationV2Run | null = null;
  for (const run of state.runs) {
    if (TERMINAL_RUN_STATUSES.has(run.status)) continue;
    if (best === null || run.ordinal >= best.ordinal) best = run;
  }
  return best;
}

export function pendingRequests(state: TranscriptState): PendingRequest[] {
  const pending: PendingRequest[] = [];
  for (const request of state.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (request.kind === "user_input") {
      const found = findLastEntry(
        state.entries,
        (entry) => entry.type === "user_input_request" && entry.requestId === request.id,
      );
      const item = found?.type === "user_input_request" ? found : null;
      pending.push({
        kind: "user-input",
        requestId: request.id,
        request,
        item,
        questions: item?.questions ?? [],
      });
      continue;
    }
    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    const found = findLastEntry(
      state.entries,
      (entry) => entry.type === "approval_request" && entry.requestId === request.id,
    );
    const item = found?.type === "approval_request" ? found : null;
    pending.push({
      kind: "approval",
      requestId: request.id,
      request,
      item,
      ...(item?.prompt !== undefined ? { prompt: item.prompt } : {}),
      ...(item?.reason !== undefined ? { reason: item.reason } : {}),
      ...(item?.options !== undefined ? { options: item.options } : {}),
    });
  }
  for (const entry of state.entries) {
    if (entry.type === "secret_request" && entry.secretStatus === "pending") {
      pending.push({ kind: "secret", requestId: null, item: entry });
    }
  }
  return pending;
}

export function pendingRequest(state: TranscriptState): PendingRequest | null {
  return pendingRequests(state)[0] ?? null;
}

export function isBusy(state: TranscriptState): boolean {
  return activeRun(state) !== null;
}

function toolStatusLabel(entry: TranscriptEntry): string | null {
  switch (entry.type) {
    case "dynamic_tool":
      return entry.toolName ?? "Working";
    case "command_execution":
      return "Bash";
    case "file_change":
      return "Editing";
    case "file_search":
    case "web_search":
      return "Searching";
    case "subagent":
      return "Subagent";
    case "reasoning":
      return "Thinking…";
    case "assistant_message":
      return entry.streaming ? "Writing…" : null;
    default:
      return null;
  }
}

export function statusLine(state: TranscriptState): string {
  const pending = pendingRequest(state);
  if (pending !== null) {
    switch (pending.kind) {
      case "approval":
        return "Approval needed";
      case "user-input":
        return "Question needed";
      case "secret":
        return "Secret needed";
    }
  }
  const run = activeRun(state);
  if (run === null) return "";
  switch (run.status) {
    case "preparing":
    case "starting":
      return "Starting…";
    case "queued":
      return "Queued…";
    case "waiting":
      return "Waiting…";
    case "running": {
      const latestRunning = findLastEntry(
        state.entries,
        (entry) =>
          entry.runId !== null &&
          String(entry.runId) === String(run.id) &&
          (entry.status === "running" || entry.status === "pending"),
      );
      if (latestRunning !== undefined) {
        const label = toolStatusLabel(latestRunning);
        if (label !== null) return label;
      }
      return "Thinking…";
    }
    default:
      return "Thinking…";
  }
}

export function finalAssistantText(state: TranscriptState, runId: string): string {
  const inRun = (entry: TranscriptEntry): boolean =>
    entry.type === "assistant_message" && entry.runId !== null && String(entry.runId) === runId;
  const stages: ReadonlyArray<(entry: TranscriptEntry) => boolean> = [
    (entry) =>
      inRun(entry) &&
      entry.type === "assistant_message" &&
      !entry.streaming &&
      entry.phase === "final_answer",
    (entry) =>
      inRun(entry) &&
      entry.type === "assistant_message" &&
      !entry.streaming &&
      entry.phase !== "commentary",
    (entry) => inRun(entry) && entry.type === "assistant_message" && !entry.streaming,
    (entry) => inRun(entry) && entry.type === "assistant_message" && entry.phase === "final_answer",
    inRun,
  ];
  for (const stage of stages) {
    const found = findLastEntry(state.entries, stage);
    if (found?.type === "assistant_message") return found.text;
  }
  return "";
}
