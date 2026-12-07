/**
 * Pure rules for Suite commitments: the evidence a close needs, and the row shape they are kept in.
 */
import {
  EnvironmentId,
  type SuiteCommitment,
  type SuiteCommitmentOwner,
  type SuiteCommitmentSource,
  type SuiteCommitmentState,
  ThreadId,
} from "@kcode/contracts";

export interface CommitmentRow {
  readonly id: string;
  readonly outcome: string;
  readonly doneWhen: string;
  readonly owner: string;
  readonly threadEnvironmentId: string | null;
  readonly threadId: string | null;
  readonly runId: string | null;
  readonly state: string;
  readonly dueAt: string | null;
  readonly retryAt: string | null;
  readonly resolution: string | null;
  readonly evidence: string | null;
  readonly reliesOn: string;
  readonly flag: string | null;
  readonly source: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

const STATES: ReadonlyArray<SuiteCommitmentState> = [
  "open",
  "ready_for_review",
  "waiting_user",
  "done",
  "dropped",
];
const OWNERS: ReadonlyArray<SuiteCommitmentOwner> = ["user", "coordinator", "thread"];
const SOURCES: ReadonlyArray<SuiteCommitmentSource> = ["agent", "launch", "steer", "user_intent"];

const oneOf = <Value extends string>(
  values: ReadonlyArray<Value>,
  value: string,
  fallback: Value,
) => values.find((candidate) => candidate === value) ?? fallback;

const parseKeys = (json: string): ReadonlyArray<string> => {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string" && key.length > 0)
      : [];
  } catch {
    return [];
  }
};

/** Memory keys are plain strings, so encoding them cannot throw. */
export const encodeReliesOn = (keys: ReadonlyArray<string>): string => JSON.stringify(keys);

export const toCommitment = (row: CommitmentRow): SuiteCommitment => ({
  id: row.id,
  outcome: row.outcome,
  doneWhen: row.doneWhen,
  owner: oneOf(OWNERS, row.owner, "coordinator"),
  threadEnvironmentId:
    row.threadEnvironmentId === null ? null : EnvironmentId.make(row.threadEnvironmentId),
  threadId: row.threadId === null ? null : ThreadId.make(row.threadId),
  runId: row.runId,
  state: oneOf(STATES, row.state, "open"),
  dueAt: row.dueAt,
  retryAt: row.retryAt,
  resolution: row.resolution,
  evidence: row.evidence,
  reliesOn: parseKeys(row.reliesOn),
  flag: row.flag,
  source: oneOf(SOURCES, row.source, "agent"),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  closedAt: row.closedAt,
});

export const COMMITMENT_COLUMNS = `commitment_id AS "id", outcome, done_when AS "doneWhen", owner,
  thread_environment_id AS "threadEnvironmentId", thread_id AS "threadId", run_id AS "runId",
  state, due_at AS "dueAt", retry_at AS "retryAt", resolution, evidence, relies_on AS "reliesOn",
  flag, source, created_at AS "createdAt", updated_at AS "updatedAt", closed_at AS "closedAt"`;

const STOP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "that",
  "this",
  "with",
  "when",
  "from",
  "have",
  "been",
  "into",
  "then",
  "than",
  "they",
  "their",
  "there",
  "were",
  "will",
  "would",
  "should",
  "work",
  "done",
]);

/** Lower-case word stems of four or more letters, so "passed" meets "pass" and "tests" meets "test". */
const stemsOf = (text: string): ReadonlySet<string> =>
  new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter((word) => word.length >= 4 && !STOP_WORDS.has(word))
      .map((word) => word.slice(0, 4)),
  );

// "0 failed" and "no errors" are good news, so a count of zero or "no" before the word clears it.
const FAILURE_PATTERN =
  /(?<!\b(?:0|no|zero|without)\s)\b(still|not yet|fails?|failed|failing|broken|blocked|unable|cannot|can't|couldn't|doesn't|didn't|isn't|aren't|wasn't|won't|errors?|regress(?:ed|ion)?)\b/i;

/**
 * Why `evidence` does not show `doneWhen` was met, or undefined when it does. Evidence must name
 * what the done rule names, and must not report a failure: "tests still fail" never closes
 * "tests pass".
 */
export const evidenceGap = (doneWhen: string, evidence: string): string | undefined => {
  const trimmed = evidence.trim();
  if (trimmed.length === 0) {
    return `Closing as done needs evidence that answers the done rule: "${doneWhen}".`;
  }
  const failure = FAILURE_PATTERN.exec(trimmed);
  if (failure !== null) {
    return `The evidence reports a problem ("${failure[0]}"), so it does not show "${doneWhen}". Keep the commitment open, or set waiting_user and ask the user to close it.`;
  }
  const rule = stemsOf(doneWhen);
  if (rule.size === 0) return undefined;
  const given = stemsOf(trimmed);
  if (![...rule].some((stem) => given.has(stem))) {
    return `The evidence does not mention what the done rule asks for: "${doneWhen}". Quote the check result, report line or user decision that shows it.`;
  }
  return undefined;
};

export const DEFAULT_THREAD_DONE_WHEN = "The thread's report shows the requested work is finished.";

/** A short outcome line from a message: its first non-empty line, cut to fit. */
export const outcomeOf = (message: string, maxLength: number): string => {
  const firstLine =
    message
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  return firstLine.length <= maxLength ? firstLine : `${firstLine.slice(0, maxLength - 1)}…`;
};
