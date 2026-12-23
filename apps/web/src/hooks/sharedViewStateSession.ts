import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import {
  CLIENT_VIEW_STATE_KEYS,
  type ClientViewStateEntry,
  type ClientViewStateEvent,
  type ClientViewStateKey,
  type ClientViewStateSetResult,
  type EnvironmentId,
} from "@kcode/contracts";

import {
  decideSharedViewStateChanged,
  decideSharedViewStateSnapshot,
  sameSharedValue,
  type SharedViewStateAdoption,
  type SharedViewStateDecisionState,
  type SharedViewStateRevs,
  type SharedViewStateValueMap,
} from "./sharedViewState.logic";

const WRITE_DEBOUNCE_MS = 400;

export interface SharedViewStateSessionDeps {
  readonly envId: EnvironmentId;
  readonly initialState: SharedViewStateDecisionState;
  readonly isDesktop: boolean;
  readonly readLocal: (key: ClientViewStateKey) => string | null;
  readonly readAllLocal: () => SharedViewStateValueMap;
  readonly canWrite: () => boolean;
  readonly applyAdoptions: (adoptions: ReadonlyArray<SharedViewStateAdoption>) => void;
  readonly onRevs: (revs: SharedViewStateRevs) => void;
  readonly onThemeChanged: () => void;
  readonly emitChange: () => void;
  readonly write: (input: {
    readonly key: ClientViewStateKey;
    readonly value: string | null;
    readonly onlyIfMissing?: boolean;
  }) => Promise<AtomCommandResult<ClientViewStateSetResult, unknown>>;
  readonly scheduleTimer: (callback: () => void, delayMs: number) => number;
  readonly clearTimer: (handle: number) => void;
  readonly isConnectionFailure: (
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ) => boolean;
  readonly onWriteFailure: (key: ClientViewStateKey, phase: "set" | "seed") => void;
  readonly onRejectedWrite: (
    result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  ) => void;
}

export interface SharedViewStateSession {
  readonly envId: EnvironmentId;
  readonly state: SharedViewStateDecisionState;
  readonly adopting: boolean;
  readonly handleEvent: (event: ClientViewStateEvent) => void;
  readonly recordLocalChange: (key: ClientViewStateKey) => void;
  readonly flushAll: () => void;
  readonly adopt: (adoptions: ReadonlyArray<SharedViewStateAdoption>) => void;
  readonly dispose: () => void;
}

export function createSharedViewStateSession(
  deps: SharedViewStateSessionDeps,
): SharedViewStateSession {
  let state = deps.initialState;
  let adopting = false;
  let disposed = false;
  const timers = new Map<ClientViewStateKey, number>();
  const inFlight = new Map<ClientViewStateKey, string | null>();

  const valueMatchesServer = (key: ClientViewStateKey, value: string | null): boolean => {
    const serverValue = Object.hasOwn(state.serverValues, key)
      ? (state.serverValues[key] ?? null)
      : null;
    return sameSharedValue(key, value, serverValue);
  };

  const cancelTimer = (key: ClientViewStateKey): void => {
    const timer = timers.get(key);
    if (timer === undefined) return;
    deps.clearTimer(timer);
    timers.delete(key);
  };

  const scheduleWrite = (key: ClientViewStateKey, delayMs: number): void => {
    cancelTimer(key);
    const timer = deps.scheduleTimer(() => {
      timers.delete(key);
      void flushWrite(key);
    }, delayMs);
    timers.set(key, timer);
  };

  const applyOwnWriteResult = (
    key: ClientViewStateKey,
    sentValue: string | null,
    entry: ClientViewStateEntry,
  ): void => {
    const lastSeen = state.revs[key];
    const acceptRev = lastSeen === undefined || entry.rev >= lastSeen;
    const revs = acceptRev ? { ...state.revs, [key]: entry.rev } : state.revs;
    const serverValues = acceptRev
      ? { ...state.serverValues, [key]: entry.value }
      : state.serverValues;
    const pending = { ...state.pending };
    let pendingCleared = false;
    if (Object.hasOwn(pending, key) && pending[key] === sentValue) {
      delete pending[key];
      pendingCleared = true;
    }
    state = { ...state, revs, serverValues, pending };
    if (pendingCleared) cancelTimer(key);
    if (key === "theme") deps.onThemeChanged();
    if (
      acceptRev &&
      !Object.hasOwn(pending, key) &&
      !sameSharedValue(key, entry.value, deps.readLocal(key))
    ) {
      adopting = true;
      try {
        deps.applyAdoptions([{ key, value: entry.value }]);
      } finally {
        adopting = false;
      }
    }
    if (acceptRev) deps.onRevs(revs);
    deps.emitChange();
  };

  const settlePendingAfterWrite = (key: ClientViewStateKey, value: string | null): void => {
    if (!Object.hasOwn(state.pending, key)) return;
    const pendingValue = state.pending[key] ?? null;
    if (sameSharedValue(key, pendingValue, value)) {
      cancelTimer(key);
      const pending = { ...state.pending };
      delete pending[key];
      state = { ...state, pending };
    } else if (!timers.has(key)) {
      scheduleWrite(key, WRITE_DEBOUNCE_MS);
    }
  };

  const settleRejectedPending = (key: ClientViewStateKey, sentValue: string | null): void => {
    if (!Object.hasOwn(state.pending, key)) return;
    if (state.pending[key] !== sentValue) {
      scheduleWrite(key, WRITE_DEBOUNCE_MS);
      return;
    }
    cancelTimer(key);
    const pending = { ...state.pending };
    delete pending[key];
    state = { ...state, pending };
  };

  const flushWrite = async (key: ClientViewStateKey): Promise<void> => {
    if (disposed || !state.snapshotReceived) return;
    if (inFlight.has(key)) return;
    if (!Object.hasOwn(state.pending, key)) return;
    if (!deps.canWrite()) {
      cancelTimer(key);
      const pending = { ...state.pending };
      delete pending[key];
      state = { ...state, pending };
      return;
    }
    const value = state.pending[key] ?? null;
    if (valueMatchesServer(key, value)) {
      const pending = { ...state.pending };
      delete pending[key];
      state = { ...state, pending };
      return;
    }
    inFlight.set(key, value);
    let result: AtomCommandResult<ClientViewStateSetResult, unknown>;
    try {
      result = await deps.write({ key, value });
    } finally {
      if (inFlight.get(key) === value) inFlight.delete(key);
    }
    if (disposed) return;
    if (result._tag === "Success") {
      applyOwnWriteResult(key, value, result.value.entry);
      settlePendingAfterWrite(key, result.value.entry.value);
      return;
    }
    if (deps.isConnectionFailure(result)) {
      deps.onWriteFailure(key, "set");
      return;
    }
    settleRejectedPending(key, value);
    deps.onRejectedWrite(result);
  };

  const sendSeed = async (key: ClientViewStateKey, value: string | null): Promise<void> => {
    if (disposed || !deps.canWrite() || inFlight.has(key)) return;
    inFlight.set(key, value);
    let result: AtomCommandResult<ClientViewStateSetResult, unknown>;
    try {
      result = await deps.write({ key, value, onlyIfMissing: true });
    } finally {
      if (inFlight.get(key) === value) inFlight.delete(key);
    }
    if (disposed) return;
    if (result._tag === "Success") {
      applyOwnWriteResult(key, value, result.value.entry);
      settlePendingAfterWrite(key, result.value.entry.value);
    } else if (!deps.isConnectionFailure(result)) {
      deps.onWriteFailure(key, "seed");
    }
  };

  const handleEvent = (event: ClientViewStateEvent): void => {
    if (disposed) return;
    if (event.type === "snapshot") {
      deps.onThemeChanged();
      const decision = decideSharedViewStateSnapshot({
        state,
        entries: event.entries,
        local: deps.readAllLocal(),
        isDesktop: deps.isDesktop,
      });
      state = decision.state;
      adopting = true;
      try {
        deps.applyAdoptions(decision.adoptions);
      } finally {
        adopting = false;
      }
      deps.onRevs(decision.state.revs);
      for (const write of decision.writes) {
        if (write.onlyIfMissing === true) void sendSeed(write.key, write.value);
        else scheduleWrite(write.key, WRITE_DEBOUNCE_MS);
      }
      deps.emitChange();
      return;
    }

    const previous = state;
    const decision = decideSharedViewStateChanged({
      state: previous,
      entry: event.entry,
      local: deps.readAllLocal(),
    });
    if (decision.state === previous) return;
    state = decision.state;
    if (event.entry.key === "theme") deps.onThemeChanged();
    if (
      Object.hasOwn(previous.pending, event.entry.key) &&
      !Object.hasOwn(decision.state.pending, event.entry.key)
    ) {
      cancelTimer(event.entry.key);
    }
    if (decision.adoption !== null) {
      adopting = true;
      try {
        deps.applyAdoptions([decision.adoption]);
      } finally {
        adopting = false;
      }
    }
    deps.onRevs(decision.state.revs);
    deps.emitChange();
  };

  const recordLocalChange = (key: ClientViewStateKey): void => {
    if (disposed) return;
    if (key === "theme") deps.onThemeChanged();
    const value = deps.readLocal(key);
    if (!deps.canWrite()) {
      if (Object.hasOwn(state.pending, key)) {
        cancelTimer(key);
        const pending = { ...state.pending };
        delete pending[key];
        state = { ...state, pending };
      }
      return;
    }
    if (state.snapshotReceived && !inFlight.has(key) && valueMatchesServer(key, value)) {
      if (Object.hasOwn(state.pending, key)) {
        cancelTimer(key);
        const pending = { ...state.pending };
        delete pending[key];
        state = { ...state, pending };
      }
      return;
    }
    state = { ...state, pending: { ...state.pending, [key]: value } };
    if (state.snapshotReceived) scheduleWrite(key, WRITE_DEBOUNCE_MS);
  };

  const flushAll = (): void => {
    if (disposed || !state.snapshotReceived) return;
    for (const key of CLIENT_VIEW_STATE_KEYS) {
      if (!Object.hasOwn(state.pending, key)) continue;
      cancelTimer(key);
      void flushWrite(key);
    }
  };

  const adopt = (adoptions: ReadonlyArray<SharedViewStateAdoption>): void => {
    adopting = true;
    try {
      deps.applyAdoptions(adoptions);
    } finally {
      adopting = false;
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const timer of timers.values()) deps.clearTimer(timer);
    timers.clear();
    inFlight.clear();
  };

  return {
    envId: deps.envId,
    get state() {
      return state;
    },
    get adopting() {
      return adopting;
    },
    handleEvent,
    recordLocalChange,
    flushAll,
    adopt,
    dispose,
  };
}
