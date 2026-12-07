import * as DateTime from "effect/DateTime";

/**
 * The Suite background sweep decides when the server may wake a Suite agent without a user
 * message, and which unresolved decisions belong in "Needs you". Everything here is pure so the
 * sweep's timing rules can be read and tested without a scheduler, database, or model call.
 */

export interface SweepCondition {
  readonly key: string;
  readonly kind: "due" | "retry" | "approval" | "question" | "stalled" | "pull_request";
  readonly label: string;
  readonly since: string;
}

export const SWEEP_REQUEST_WAIT_MS = 10 * 60_000;
export const SWEEP_STALL_MS = 30 * 60_000;
export const isoAt = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const encodeStringList = (values: ReadonlyArray<string>): string => JSON.stringify(values);

export const SWEEP_DAY_MS = 24 * 60 * 60_000;

const MINUTE_MS = 60_000;
const STALLED_STATUSES: ReadonlyArray<string> = ["preparing", "starting", "running", "waiting"];
const SILENT_REQUEST_KINDS: ReadonlyArray<string> = ["auth_refresh", "dynamic_tool_call"];

const minutesBetween = (sinceMs: number, nowMs: number) =>
  Math.floor((nowMs - sinceMs) / MINUTE_MS);

const parseWallClock = (value: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
};

const wallClockMinutes = (nowMs: number, timeZone: string): number | null => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(nowMs);
    const hour = parts.find((part) => part.type === "hour")?.value;
    const minute = parts.find((part) => part.type === "minute")?.value;
    if (hour === undefined || minute === undefined) return null;
    const hours = Number(hour);
    const minutes = Number(minute);
    if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
    return hours * 60 + minutes;
  } catch {
    return null;
  }
};

export const isInQuietHours = (
  quietHours: { start: string; end: string; timeZone: string } | null,
  nowMs: number,
): boolean => {
  if (quietHours === null) return false;
  const start = parseWallClock(quietHours.start);
  const end = parseWallClock(quietHours.end);
  if (start === null || end === null) return false;
  if (start === end) return false;
  const now = wallClockMinutes(nowMs, quietHours.timeZone);
  if (now === null) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
};

export const commitmentConditions = (
  commitments: ReadonlyArray<{
    id: string;
    outcome: string;
    state: string;
    dueAt: string | null;
    retryAt: string | null;
  }>,
  nowMs: number,
): SweepCondition[] => {
  const conditions: SweepCondition[] = [];
  for (const commitment of commitments) {
    if (commitment.state === "done" || commitment.state === "dropped") continue;
    const dueAt = commitment.dueAt;
    if (dueAt !== null && Date.parse(dueAt) <= nowMs) {
      conditions.push({
        key: `due:${commitment.id}:${dueAt}`,
        kind: "due",
        label: `Commitment "${commitment.outcome}" is past its due time.`,
        since: dueAt,
      });
    }
    const retryAt = commitment.retryAt;
    if (retryAt !== null && Date.parse(retryAt) <= nowMs) {
      conditions.push({
        key: `retry:${commitment.id}:${retryAt}`,
        kind: "retry",
        label: `Commitment "${commitment.outcome}" is ready to try again.`,
        since: retryAt,
      });
    }
  }
  return conditions;
};

export interface SweepThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly activeRunId: string | null;
  readonly latestRunId: string | null;
  readonly lastProgressAt: string | null;
  readonly settled: boolean;
  readonly pendingRequest: {
    readonly id: string;
    readonly kind: string;
    readonly createdAt: string;
  } | null;
  readonly pullRequests: ReadonlyArray<{ readonly key: string; readonly state: string }>;
}

export const threadLink = (t: { environmentId: string; threadId: string; title: string }): string =>
  `[${t.title}](kcode-thread://v2/${t.environmentId}/${t.threadId})`;

export const threadConditions = (
  threads: ReadonlyArray<SweepThread>,
  nowMs: number,
): SweepCondition[] => {
  const conditions: SweepCondition[] = [];
  for (const thread of threads) {
    const link = threadLink(thread);
    const request = thread.pendingRequest;
    if (request !== null && !SILENT_REQUEST_KINDS.includes(request.kind)) {
      const createdAtMs = Date.parse(request.createdAt);
      if (Number.isFinite(createdAtMs) && nowMs - createdAtMs >= SWEEP_REQUEST_WAIT_MS) {
        const minutes = minutesBetween(createdAtMs, nowMs);
        if (request.kind === "user_input") {
          conditions.push({
            key: `question:${request.id}`,
            kind: "question",
            label: `${link} has waited ${minutes} min for an answer.`,
            since: request.createdAt,
          });
        } else {
          conditions.push({
            key: `approval:${request.id}`,
            kind: "approval",
            label: `${link} has waited ${minutes} min for an approval.`,
            since: request.createdAt,
          });
        }
      }
    }
    if (
      STALLED_STATUSES.includes(thread.status) &&
      thread.activeRunId !== null &&
      request === null &&
      thread.lastProgressAt !== null
    ) {
      const progressMs = Date.parse(thread.lastProgressAt);
      if (Number.isFinite(progressMs) && nowMs - progressMs >= SWEEP_STALL_MS) {
        conditions.push({
          key: `stalled:${thread.threadId}:${thread.activeRunId}`,
          kind: "stalled",
          label: `${link} has made no progress for ${minutesBetween(progressMs, nowMs)} min.`,
          since: thread.lastProgressAt,
        });
      }
    }
    const seenAt = isoAt(nowMs);
    for (const pullRequest of thread.pullRequests) {
      conditions.push({
        key: `pr:${thread.threadId}:${pullRequest.key}:${pullRequest.state}`,
        kind: "pull_request",
        label: `${link}: pull request ${pullRequest.key} is now ${pullRequest.state}.`,
        since: seenAt,
      });
    }
  }
  return conditions;
};

// Thread ids and pull request keys contain colons; the state is always the last segment.
export const pullRequestPrefix = (key: string): string => key.slice(0, key.lastIndexOf(":") + 1);

export type WakeBlocker =
  | "archived"
  | "disabled"
  | "paused"
  | "outstanding"
  | "limit"
  | "quiet"
  | "nothing_due";

export const wakeBlocker = (input: {
  archived: boolean;
  enabled: boolean;
  paused: boolean;
  dailyLimit: number;
  quietHours: { start: string; end: string; timeZone: string } | null;
  outstandingTurn: boolean;
  turnsInLastDay: number;
  pendingCount: number;
  nowMs: number;
}): WakeBlocker | null => {
  if (input.archived) return "archived";
  if (!input.enabled) return "disabled";
  if (input.paused) return "paused";
  if (input.outstandingTurn) return "outstanding";
  if (input.turnsInLastDay >= input.dailyLimit) return "limit";
  if (isInQuietHours(input.quietHours, input.nowMs)) return "quiet";
  if (input.pendingCount === 0) return "nothing_due";
  return null;
};

export const SUITE_TURN_OUTCOME_SCHEMA = {
  type: "object",
  required: ["outcome", "summary"],
  properties: {
    outcome: { type: "string", enum: ["nothing", "acted", "needs_user"] },
    summary: { type: "string", maxLength: 500 },
    checked: { type: "array", items: { type: "string" }, maxItems: 20 },
  },
  additionalProperties: false,
} as const satisfies Record<string, unknown>;

const TURN_OUTCOMES = ["nothing", "acted", "needs_user"] as const;
type TurnOutcome = (typeof TURN_OUTCOMES)[number];

const isTurnOutcome = (value: unknown): value is TurnOutcome =>
  TURN_OUTCOMES.some((outcome) => outcome === value);

export interface DecodedTurnOutcome {
  outcome: TurnOutcome;
  summary: string;
  checked: string[];
}

const OUTCOME_KEYS: ReadonlyArray<string> = ["outcome", "summary", "checked"];

export const decodeTurnOutcome = (value: unknown): DecodedTurnOutcome | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !OUTCOME_KEYS.includes(key))) return null;
  const outcome = record["outcome"];
  const summary = record["summary"];
  if (!isTurnOutcome(outcome) || typeof summary !== "string") return null;
  const checkedValue = record["checked"];
  if (checkedValue !== undefined && !Array.isArray(checkedValue)) return null;
  const checked = Array.isArray(checkedValue)
    ? checkedValue.filter((item): item is string => typeof item === "string").slice(0, 20)
    : [];
  return { outcome, summary: summary.trim().slice(0, 500), checked };
};

export const wakeMessage = (reasons: ReadonlyArray<string>, catchUp: boolean): string => {
  const lines: string[] = [];
  if (catchUp) {
    lines.push(
      "Background check from the server. The server was offline, so this check covers everything that came due meanwhile.",
    );
  } else {
    lines.push("Background check from the server.");
  }
  lines.push("Due now:");
  for (const reason of reasons) lines.push(`- ${reason}`);
  lines.push(
    'Act only inside the Suite goal. You may launch or steer threads and answer a member thread\'s question. You may not approve, merge, or push. When you are done, call kcode_submit_output once with outcome "nothing" (nothing to do), "acted" (you handled it), or "needs_user" (the user must decide), a one-line summary, and the list of what you checked. Do not write a reply beyond one short line.',
  );
  return lines.join("\n");
};

export interface NeedsYouDraft {
  id: string;
  kind: "approval" | "question" | "waiting_user" | "failed" | "needs_user";
  title: string;
  detail: string | null;
  threadEnvironmentId: string | null;
  threadId: string | null;
  commitmentId: string | null;
  activityId: string | null;
  since: string;
}

const EPOCH_ISO = isoAt(0);

const bySince = (left: NeedsYouDraft, right: NeedsYouDraft): number => {
  const leftMs = Date.parse(left.since);
  const rightMs = Date.parse(right.since);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) return leftMs - rightMs;
  if (left.since === right.since) return 0;
  return left.since < right.since ? -1 : 1;
};

export const needsYouDrafts = (input: {
  threads: ReadonlyArray<SweepThread>;
  waitingCommitments: ReadonlyArray<{
    id: string;
    outcome: string;
    threadEnvironmentId: string | null;
    threadId: string | null;
    updatedAt: string;
    resolution?: string | null;
    evidence?: string | null;
  }>;
  needsUserTurns: ReadonlyArray<{ id: string; summary: string | null; recordedAt: string }>;
}): NeedsYouDraft[] => {
  const drafts: NeedsYouDraft[] = [];
  const decidedThreads = new Set<string>();
  for (const thread of input.threads) {
    const request = thread.pendingRequest;
    if (request !== null && !SILENT_REQUEST_KINDS.includes(request.kind)) {
      const isQuestion = request.kind === "user_input";
      drafts.push({
        id: `${isQuestion ? "question" : "approval"}:${request.id}`,
        kind: isQuestion ? "question" : "approval",
        title: isQuestion ? `${thread.title} asks a question` : `${thread.title} needs an approval`,
        detail: null,
        threadEnvironmentId: thread.environmentId,
        threadId: thread.threadId,
        commitmentId: null,
        activityId: null,
        since: request.createdAt,
      });
      decidedThreads.add(thread.threadId);
    }
    if (thread.status === "failed" && !thread.settled) {
      drafts.push({
        id: `failed:${thread.threadId}:${thread.latestRunId ?? "unknown"}`,
        kind: "failed",
        title: `${thread.title} failed`,
        detail: null,
        threadEnvironmentId: thread.environmentId,
        threadId: thread.threadId,
        commitmentId: null,
        activityId: null,
        since: thread.lastProgressAt ?? EPOCH_ISO,
      });
      decidedThreads.add(thread.threadId);
    }
  }
  for (const commitment of input.waitingCommitments) {
    if (commitment.threadId !== null && decidedThreads.has(commitment.threadId)) continue;
    drafts.push({
      id: `commitment:${commitment.id}`,
      kind: "waiting_user",
      title: commitment.outcome,
      detail: commitment.evidence ?? commitment.resolution ?? null,
      threadEnvironmentId: commitment.threadEnvironmentId,
      threadId: commitment.threadId,
      commitmentId: commitment.id,
      activityId: null,
      since: commitment.updatedAt,
    });
  }
  for (const turn of input.needsUserTurns) {
    drafts.push({
      id: `turn:${turn.id}`,
      kind: "needs_user",
      title: turn.summary ?? "The Suite needs you",
      detail: null,
      threadEnvironmentId: null,
      threadId: null,
      commitmentId: null,
      activityId: turn.id,
      since: turn.recordedAt,
    });
  }
  const seen = new Set<string>();
  const deduped: NeedsYouDraft[] = [];
  for (const draft of drafts) {
    if (seen.has(draft.id)) continue;
    seen.add(draft.id);
    deduped.push(draft);
  }
  return deduped.sort(bySince);
};

export const shouldNotify = (
  kind: NeedsYouDraft["kind"],
  attention: { notifyApprovals: boolean; notifyFailures: boolean },
  quiet: boolean,
): boolean => {
  if (kind === "approval") return attention.notifyApprovals;
  if (kind === "failed") return attention.notifyFailures && !quiet;
  return false;
};
