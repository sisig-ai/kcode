export interface PreviewFindCounter {
  readonly active: number;
  readonly matches: number;
}

export function mergePreviewFindResult(
  previous: PreviewFindCounter | null,
  event: { readonly activeMatchOrdinal: number; readonly matches: number },
): PreviewFindCounter {
  // Chromium reports -1 for a field an update leaves unchanged; server results are never negative.
  return {
    active: event.activeMatchOrdinal >= 0 ? event.activeMatchOrdinal : (previous?.active ?? 0),
    matches: event.matches >= 0 ? event.matches : (previous?.matches ?? 0),
  };
}

export function previewFindCountLabel(
  query: string,
  result: PreviewFindCounter | null,
  error: string | null = null,
): string {
  if (query.length === 0) return "";
  if (error !== null) return "-";
  if (result === null) return "";
  return `${result.matches === 0 ? 0 : result.active}/${result.matches}`;
}

export interface PreviewFindRequest {
  readonly sequence: number;
  readonly text: string;
  readonly forward: boolean;
  readonly newSession: boolean;
}

/** Per-bar search scheduling: coalesces typing while a request is in flight. */
export class PreviewFindQueue {
  private pending: PreviewFindRequest | null = null;
  private inFlight = false;

  /** Stores the newest request; returns true when the caller should start draining. */
  enqueue(request: PreviewFindRequest): boolean {
    this.pending = request;
    if (this.inFlight) return false;
    this.inFlight = true;
    return true;
  }

  /** Takes the next request to issue, or null when nothing is queued. */
  take(): PreviewFindRequest | null {
    const next = this.pending;
    this.pending = null;
    return next;
  }

  /** Drops any request that has not been issued yet (the in-flight one is untouched). */
  dropPending(): void {
    this.pending = null;
  }

  /** Marks the drain loop finished; returns true if a request arrived while finishing (caller must drain again). */
  finish(): boolean {
    this.inFlight = false;
    return this.pending !== null;
  }
}

export interface PreviewFindSearchState {
  readonly sequence: number;
  readonly result: PreviewFindCounter | null;
  readonly error: string | null;
  readonly sessionId: string | null;
}

export const INITIAL_PREVIEW_FIND_SEARCH: PreviewFindSearchState = {
  sequence: 0,
  result: null,
  error: null,
  sessionId: null,
};

export type PreviewFindSearchEvent =
  | { readonly type: "start"; readonly sequence: number; readonly newSession: boolean }
  | {
      readonly type: "result";
      readonly sequence: number;
      readonly activeMatchOrdinal: number;
      readonly matches: number;
      readonly sessionId?: string | undefined;
    }
  | {
      readonly type: "failure";
      readonly sequence: number;
      readonly message: string;
      readonly clearSession?: boolean;
    }
  | { readonly type: "stop"; readonly sequence: number };

/** A step reuses the session this bar already owns; without one the server would adopt any session. */
export function canStepPreviewFind(state: PreviewFindSearchState, query: string): boolean {
  return (
    query.length > 0 &&
    state.error === null &&
    state.sessionId !== null &&
    state.result !== null &&
    state.result.matches > 0
  );
}

export function reducePreviewFindSearch(
  state: PreviewFindSearchState,
  event: PreviewFindSearchEvent,
): PreviewFindSearchState {
  if (event.type === "stop") {
    return event.sequence < state.sequence
      ? state
      : { sequence: event.sequence, result: null, error: null, sessionId: null };
  }
  if (event.type === "start") {
    return {
      sequence: event.sequence,
      // A new query drops the previous count; a step keeps it until the next reply lands.
      result: event.newSession ? null : state.result,
      error: null,
      sessionId: event.newSession ? null : state.sessionId,
    };
  }
  if (event.sequence !== state.sequence) return state;
  if (event.type === "failure") {
    return {
      ...state,
      result: null,
      error: event.message,
      sessionId: event.clearSession ? null : state.sessionId,
    };
  }
  return {
    sequence: state.sequence,
    result: mergePreviewFindResult(state.result, event),
    error: null,
    sessionId: event.sessionId ?? state.sessionId,
  };
}
