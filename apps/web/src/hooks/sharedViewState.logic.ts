import {
  CLIENT_VIEW_STATE_KEYS,
  type ClientViewStateEntry,
  type ClientViewStateKey,
} from "@kcode/contracts";

export type SharedViewStateRevs = Partial<Record<ClientViewStateKey, number>>;
export type SharedViewStateValueMap = Partial<Record<ClientViewStateKey, string | null>>;

export interface SharedViewStateDecisionState {
  readonly snapshotReceived: boolean;
  readonly revs: SharedViewStateRevs;
  readonly serverValues: SharedViewStateValueMap;
  readonly pending: SharedViewStateValueMap;
}

export interface SharedViewStateAdoption {
  readonly key: ClientViewStateKey;
  readonly value: string | null;
}

export interface SharedViewStateWrite {
  readonly key: ClientViewStateKey;
  readonly value: string | null;
  readonly onlyIfMissing?: boolean;
}

export interface SharedViewStateSnapshotDecision {
  readonly state: SharedViewStateDecisionState;
  readonly adoptions: ReadonlyArray<SharedViewStateAdoption>;
  readonly writes: ReadonlyArray<SharedViewStateWrite>;
  readonly resetRevs: boolean;
}

export interface SharedViewStateChangedDecision {
  readonly state: SharedViewStateDecisionState;
  readonly adoption: SharedViewStateAdoption | null;
}

export type SharedIdCollectionKey =
  | "projectExpandedById"
  | "projectOrder"
  | "sidebarProjectScopeKeys"
  | "sidebarExcludedEnvironmentIds";

const ADOPTION_PRIORITY: Readonly<Record<ClientViewStateKey, number>> = {
  customThemes: 0,
  themeAppearanceMode: 1,
  themeFollowSystem: 2,
  themeHalves: 3,
  theme: 4,
  projectExpandedById: 5,
  projectOrder: 5,
  sidebarProjectScopeKeys: 5,
  sidebarExcludedEnvironmentIds: 5,
  suitesExpanded: 5,
  suitesSectionCollapsed: 5,
  threadsSectionCollapsed: 5,
  settledExpanded: 5,
  snoozedExpanded: 5,
};

const BOOLEAN_KEYS: ReadonlySet<ClientViewStateKey> = new Set([
  "suitesSectionCollapsed",
  "threadsSectionCollapsed",
  "settledExpanded",
  "snoozedExpanded",
]);

const ARRAY_KEYS: ReadonlySet<ClientViewStateKey> = new Set([
  "projectOrder",
  "sidebarProjectScopeKeys",
  "sidebarExcludedEnvironmentIds",
  "suitesExpanded",
  "customThemes",
]);

const RECORD_KEYS: ReadonlySet<ClientViewStateKey> = new Set([
  "projectExpandedById",
  "themeHalves",
]);

export function isSharedIdCollectionKey(key: ClientViewStateKey): key is SharedIdCollectionKey {
  return (
    key === "projectExpandedById" ||
    key === "projectOrder" ||
    key === "sidebarProjectScopeKeys" ||
    key === "sidebarExcludedEnvironmentIds"
  );
}

export function initialSharedViewState(
  revs: SharedViewStateRevs = {},
): SharedViewStateDecisionState {
  return { snapshotReceived: false, revs, serverValues: {}, pending: {} };
}

export function isNonEmptySharedValue(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== "[]" && trimmed !== "{}" && trimmed !== "null";
}

function parseJson(value: string | null, fallback: unknown): unknown {
  if (value === null) return fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function canonicalRecord(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value)
    .filter(([key]) => key.length > 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return JSON.stringify(entries);
}

/** Whether two stored values mean the same local state, including each key's default. */
export function sameSharedValue(
  key: ClientViewStateKey,
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === b) return true;
  if (BOOLEAN_KEYS.has(key)) {
    return (a === null ? "false" : a) === (b === null ? "false" : b);
  }
  if (key === "projectExpandedById" || key === "themeHalves") {
    const leftRecord = canonicalRecord(parseJson(a, {}));
    const rightRecord = canonicalRecord(parseJson(b, {}));
    return leftRecord !== null && rightRecord !== null && leftRecord === rightRecord;
  }
  if (key === "customThemes") {
    const leftValue = parseJson(a, []);
    const rightValue = parseJson(b, []);
    return (
      Array.isArray(leftValue) &&
      Array.isArray(rightValue) &&
      JSON.stringify(leftValue) === JSON.stringify(rightValue)
    );
  }
  if (ARRAY_KEYS.has(key) && !RECORD_KEYS.has(key)) {
    const leftValue = parseJson(a, []);
    const rightValue = parseJson(b, []);
    return (
      Array.isArray(leftValue) &&
      Array.isArray(rightValue) &&
      JSON.stringify(leftValue) === JSON.stringify(rightValue)
    );
  }
  return false;
}

function highestRev(revs: SharedViewStateRevs): number | null {
  let highest: number | null = null;
  for (const rev of Object.values(revs)) {
    if (rev === undefined) continue;
    highest = highest === null ? rev : Math.max(highest, rev);
  }
  return highest;
}

function sortedEntries(entries: ReadonlyArray<ClientViewStateEntry>): ClientViewStateEntry[] {
  return [...entries].sort(
    (left, right) => ADOPTION_PRIORITY[left.key] - ADOPTION_PRIORITY[right.key],
  );
}

export function decideSharedViewStateSnapshot(input: {
  readonly state: SharedViewStateDecisionState;
  readonly entries: ReadonlyArray<ClientViewStateEntry>;
  readonly local: SharedViewStateValueMap;
  readonly isDesktop: boolean;
}): SharedViewStateSnapshotDecision {
  const incoming = new Map<ClientViewStateKey, ClientViewStateEntry>();
  for (const entry of input.entries) incoming.set(entry.key, entry);

  const incomingHighest = highestRev(
    Object.fromEntries(
      [...incoming.values()].map((entry) => [entry.key, entry.rev] as const),
    ) as SharedViewStateRevs,
  );
  const storedHighest = highestRev(input.state.revs);
  const resetRevs =
    storedHighest !== null && (incomingHighest === null || incomingHighest < storedHighest);
  const baseRevs = resetRevs ? {} : { ...input.state.revs };
  const revs: SharedViewStateRevs = { ...baseRevs };
  const serverValues: SharedViewStateValueMap = {};
  const pending: SharedViewStateValueMap = { ...input.state.pending };
  const adoptions: SharedViewStateAdoption[] = [];
  const writes: SharedViewStateWrite[] = [];

  for (const entry of sortedEntries([...incoming.values()])) {
    serverValues[entry.key] = entry.value;
    const lastSeen = revs[entry.key];
    if (lastSeen !== undefined && entry.rev <= lastSeen) continue;
    revs[entry.key] = entry.rev;
    if (Object.hasOwn(pending, entry.key)) {
      if (pending[entry.key] === entry.value) delete pending[entry.key];
      else continue;
    }
    if (!sameSharedValue(entry.key, entry.value, input.local[entry.key] ?? null)) {
      adoptions.push({ key: entry.key, value: entry.value });
    }
  }

  for (const key of CLIENT_VIEW_STATE_KEYS) {
    const entry = incoming.get(key);
    if (Object.hasOwn(pending, key)) {
      const value = pending[key] ?? null;
      if (entry === undefined) {
        if (value === null) {
          delete pending[key];
        } else {
          writes.push({ key, value });
        }
      } else if (value !== entry.value) {
        writes.push({ key, value });
      }
      continue;
    }
    if (entry === undefined && input.isDesktop) {
      const value = input.local[key] ?? null;
      if (isNonEmptySharedValue(value)) writes.push({ key, value, onlyIfMissing: true });
    }
  }

  return {
    state: { snapshotReceived: true, revs, serverValues, pending },
    adoptions,
    writes,
    resetRevs,
  };
}

export function decideSharedViewStateChanged(input: {
  readonly state: SharedViewStateDecisionState;
  readonly entry: ClientViewStateEntry;
  readonly local: SharedViewStateValueMap;
}): SharedViewStateChangedDecision {
  const { state, entry } = input;
  if (!state.snapshotReceived) return { state, adoption: null };
  const lastSeen = state.revs[entry.key];
  if (lastSeen !== undefined && entry.rev <= lastSeen) return { state, adoption: null };

  const revs = { ...state.revs, [entry.key]: entry.rev };
  const serverValues = { ...state.serverValues, [entry.key]: entry.value };
  const pending = { ...state.pending };
  if (Object.hasOwn(pending, entry.key)) {
    if (pending[entry.key] === entry.value) delete pending[entry.key];
    else {
      return {
        state: { ...state, revs, serverValues, pending },
        adoption: null,
      };
    }
  }
  const adoption = sameSharedValue(entry.key, entry.value, input.local[entry.key] ?? null)
    ? null
    : { key: entry.key, value: entry.value };
  return {
    state: { ...state, revs, serverValues, pending },
    adoption,
  };
}

export function preserveUnknownSharedIds(input: {
  readonly key: SharedIdCollectionKey;
  readonly localValue: string | null;
  readonly serverValue: string | null;
  readonly knownIds: ReadonlySet<string>;
}): string | null {
  if (input.key === "projectExpandedById") {
    const local = parseJson(input.localValue, {});
    const server = parseJson(input.serverValue, {});
    if (
      local === null ||
      typeof local !== "object" ||
      Array.isArray(local) ||
      server === null ||
      typeof server !== "object" ||
      Array.isArray(server)
    ) {
      return input.localValue;
    }
    const unknown: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(server)) {
      if (!input.knownIds.has(id)) unknown[id] = value;
    }
    if (Object.keys(unknown).length === 0) return input.localValue;
    return JSON.stringify({ ...unknown, ...local });
  }

  const local = parseJson(input.localValue, []);
  const server = parseJson(input.serverValue, []);
  if (!Array.isArray(local) || !Array.isArray(server)) return input.localValue;
  const localIds = local.filter((id): id is string => typeof id === "string");
  const serverIds = server.filter((id): id is string => typeof id === "string");
  const unknownInServer = new Set(serverIds.filter((id) => !input.knownIds.has(id)));
  if (unknownInServer.size === 0) return input.localValue;
  const localQueue = localIds.filter((id) => !unknownInServer.has(id));
  const result: string[] = [];
  let next = 0;
  for (const id of serverIds) {
    if (unknownInServer.has(id)) {
      result.push(id);
    } else if (next < localQueue.length) {
      result.push(localQueue[next++]!);
    }
  }
  while (next < localQueue.length) result.push(localQueue[next++]!);
  return JSON.stringify([...new Set(result)]);
}
