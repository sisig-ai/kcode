import { NOTICE_PREFIX } from "./cut.ts";
import type { ToolDisplay, TranscriptEntry } from "./types.ts";

export type PacingCallStatus = "completed" | "failed" | "denied" | "interrupted" | "cancelled";

export interface PacingCall {
  readonly name: string;
  readonly kind: ToolDisplay["kind"];
  readonly arguments: string;
  readonly output: string;
  readonly isError: boolean;
  readonly status: PacingCallStatus;
}

export interface TurnPacing {
  readonly observe: (input: {
    readonly step: number;
    readonly calls: ReadonlyArray<PacingCall>;
  }) => void;
  readonly reset: () => void;
  readonly notice: (step: number) => string | undefined;
  readonly closing: (step: number) => "step_limit" | "stuck" | undefined;
}

const MAX_WINDOW_CALLS = 24;

const stableArguments = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableArguments).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableArguments(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const normalizeArguments = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "{}";
  try {
    return stableArguments(JSON.parse(trimmed));
  } catch {
    return trimmed.replace(/\s+/gu, " ");
  }
};

const isSuccessful = (call: PacingCall): boolean => !call.isError && call.status === "completed";

const isFileChange = (call: PacingCall): boolean =>
  call.kind === "file_change" && isSuccessful(call);

const isProgress = (call: PacingCall): boolean =>
  isSuccessful(call) && (call.kind === "file_change" || call.name === "propose_plan");

const isToolSearch = (call: PacingCall): boolean =>
  call.name === "tool_search" || call.name.endsWith("__tool_search");

const isPacingThreshold = (streak: number): boolean => streak >= 15 && streak % 5 === 0;

const isCheckInThreshold = (steps: number): boolean => steps >= 50 && (steps - 50) % 20 === 0;

interface WindowCall {
  readonly name: string;
  readonly signature: string;
  readonly output: string;
  readonly isError: boolean;
  readonly status: PacingCallStatus;
}

const resultKey = (call: WindowCall): string => JSON.stringify([call.signature, call.output]);

const errorTextOf = (call: WindowCall): string | undefined => {
  if (!call.isError || call.status !== "failed") return undefined;
  const error = call.output.trim();
  if (error.length < 20 || error.startsWith("Denied: ")) return undefined;
  return error;
};

const errorKey = (call: WindowCall, error: string): string => JSON.stringify([call.name, error]);

interface ResultGroup {
  readonly name: string;
  count: number;
}

interface ErrorGroup {
  readonly name: string;
  readonly error: string;
  count: number;
  readonly signatures: Set<string>;
}

interface CrossedResult {
  readonly name: string;
  readonly count: number;
}

interface CrossedError {
  readonly name: string;
  readonly error: string;
  readonly count: number;
}

const crosses = (before: number, after: number, thresholds: ReadonlyArray<number>): boolean =>
  thresholds.some((threshold) => before < threshold && threshold <= after);

const pacingNotice = (streak: number, edited: boolean): string => {
  if (edited) {
    return `${NOTICE_PREFIX}You have used ${streak} steps since your last file change. If the work is done, stop checking and give the final answer. If not, make the next change now.`;
  }
  if (streak >= 20) {
    return `${NOTICE_PREFIX}You have now used ${streak} steps in a row on looking things up, and no file has been changed with the file tools. Stop looking things up. Use your next reply to write the first version of what the user asked for, or to give the answer, with what you know now. Mark what you could not confirm; you can correct details afterwards.`;
  }
  return `${NOTICE_PREFIX}You have used ${streak} steps in a row on looking things up. If you know enough to start, stop researching now and produce what the user asked for: write the file, make the change, or give the answer. Get any facts that are still missing with one reply that makes all the calls together, and state what you could not confirm.`;
};

const checkInNotice = (count: number): string =>
  `${NOTICE_PREFIX}You have used ${count} steps in this turn. If what the user asked for exists and works, remove your temporary files and give the final answer now; small polish and more checks can wait. If important work is still missing, go on with the most important part.`;

export const makeTurnPacing = (input: { readonly maxSteps: number }): TurnPacing => {
  const maxSteps = input.maxSteps;
  let streak = 0;
  let steps = 0;
  let edited = false;
  let window: Array<WindowCall> = [];
  let observedStep: number | undefined;
  let pendingNotice: string | undefined;
  let checkInPending: number | undefined;
  let stuckNext = false;

  const countResults = (calls: ReadonlyArray<WindowCall>): Map<string, ResultGroup> => {
    const groups = new Map<string, ResultGroup>();
    for (const call of calls) {
      const key = resultKey(call);
      const existing = groups.get(key);
      if (existing === undefined) groups.set(key, { name: call.name, count: 1 });
      else existing.count += 1;
    }
    return groups;
  };

  const countErrors = (calls: ReadonlyArray<WindowCall>): Map<string, ErrorGroup> => {
    const groups = new Map<string, ErrorGroup>();
    for (const call of calls) {
      const error = errorTextOf(call);
      if (error === undefined) continue;
      const key = errorKey(call, error);
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          name: call.name,
          error,
          count: 1,
          signatures: new Set([call.signature]),
        });
      } else {
        existing.count += 1;
        existing.signatures.add(call.signature);
      }
    }
    return groups;
  };

  const observe: TurnPacing["observe"] = (observation) => {
    steps += 1;
    if (isCheckInThreshold(steps)) checkInPending = steps;
    const calls = observation.calls;
    if (calls.length === 0) return;
    observedStep = observation.step;
    pendingNotice = undefined;
    stuckNext = false;
    if (calls.some(isProgress)) {
      if (calls.some(isFileChange)) edited = true;
      streak = 0;
      window = [];
      return;
    }
    const mcpOnly = calls.every((call) => call.kind === "mcp" && !isToolSearch(call));
    const incremented = !mcpOnly;
    if (incremented) streak += 1;

    const before = window;
    const added: Array<WindowCall> = calls.map((call) => ({
      name: call.name,
      signature: `${call.name}\u0000${normalizeArguments(call.arguments)}`,
      output: call.output,
      isError: call.isError,
      status: call.status,
    }));
    const combined = [...window, ...added];
    window =
      combined.length > MAX_WINDOW_CALLS
        ? combined.slice(combined.length - MAX_WINDOW_CALLS)
        : combined;

    const beforeResults = countResults(before);
    const afterResults = countResults(window);
    const touchedResultKeys = new Set(added.map(resultKey));
    let crossedResult: CrossedResult | undefined;
    for (const key of touchedResultKeys) {
      const after = afterResults.get(key);
      if (after === undefined) continue;
      const priorCount = beforeResults.get(key)?.count ?? 0;
      if (after.count >= 10 && afterResults.size <= 3) stuckNext = true;
      if (
        crosses(priorCount, after.count, [3, 5]) &&
        (crossedResult === undefined || after.count > crossedResult.count)
      ) {
        crossedResult = { name: after.name, count: after.count };
      }
    }

    const beforeErrors = countErrors(before);
    const afterErrors = countErrors(window);
    const touchedErrorKeys = new Set<string>();
    for (const call of added) {
      const error = errorTextOf(call);
      if (error !== undefined) touchedErrorKeys.add(errorKey(call, error));
    }
    let crossedError: CrossedError | undefined;
    for (const key of touchedErrorKeys) {
      const after = afterErrors.get(key);
      if (after === undefined || after.signatures.size < 2) continue;
      const priorCount = beforeErrors.get(key)?.count ?? 0;
      if (
        crosses(priorCount, after.count, [4, 8]) &&
        (crossedError === undefined || after.count > crossedError.count)
      ) {
        crossedError = { name: after.name, error: after.error, count: after.count };
      }
    }

    if (crossedResult !== undefined) {
      pendingNotice = `${NOTICE_PREFIX}The call ${crossedResult.name} with the same arguments has given the same result ${crossedResult.count} times. Repeating it gives the same result again; change the approach. If you are waiting for something, wait inside one command.`;
    } else if (crossedError !== undefined) {
      pendingNotice = `${NOTICE_PREFIX}The tool ${crossedError.name} returned the same error ${crossedError.count} times with different arguments: ${crossedError.error.slice(0, 200)}. Repeating the call gives the same result; change the approach. If you are waiting for something, wait inside one command.`;
    } else if (incremented && isPacingThreshold(streak)) {
      pendingNotice = pacingNotice(streak, edited);
    }
  };

  const reset = () => {
    streak = 0;
    steps = 0;
    window = [];
    observedStep = undefined;
    pendingNotice = undefined;
    checkInPending = undefined;
    stuckNext = false;
  };

  const closingNotice = (closingState: "step_limit" | "stuck"): string => {
    const reason =
      closingState === "step_limit"
        ? `This turn has reached its limit of ${maxSteps} steps.`
        : "KCode stopped this turn because the same call kept giving the same result.";
    return `${NOTICE_PREFIX}${reason} No tools can run now. Reply with the final answer: what is done, what is not, and how to go on.`;
  };

  const wrapUpNotice = (step: number): string | undefined => {
    if (maxSteps <= 1) return undefined;
    const remaining = maxSteps - step + 1;
    if (remaining <= 1) return undefined;
    const near = Math.min(10, Math.ceil(maxSteps / 10));
    if (remaining !== 3 && remaining !== near) return undefined;
    return `${NOTICE_PREFIX}${remaining} steps left in this turn. Finish the most important remaining work now. The last step is only for the final answer.`;
  };

  const closing: TurnPacing["closing"] = (step) => {
    if (maxSteps <= 1) return undefined;
    if (step === maxSteps) return "step_limit";
    if (step < maxSteps && stuckNext && observedStep !== undefined && step === observedStep + 1) {
      return "stuck";
    }
    return undefined;
  };

  const notice: TurnPacing["notice"] = (step) => {
    const closingState = closing(step);
    if (closingState !== undefined) return closingNotice(closingState);
    const wrapUp = wrapUpNotice(step);
    if (wrapUp !== undefined) {
      checkInPending = undefined;
      return wrapUp;
    }
    if (observedStep !== undefined && step === observedStep + 1 && pendingNotice !== undefined) {
      return pendingNotice;
    }
    if (checkInPending !== undefined) {
      const count = checkInPending;
      checkInPending = undefined;
      return checkInNotice(count);
    }
    return undefined;
  };

  return { observe, reset, notice, closing };
};

export const entriesWithNotice = (
  entries: ReadonlyArray<TranscriptEntry>,
  notice: string,
): ReadonlyArray<TranscriptEntry> => {
  if (entries.length === 0) return [{ role: "user", text: notice }];
  const last = entries[entries.length - 1]!;
  if (last.role === "assistant") return [...entries, { role: "user", text: notice }];
  const appended = (text: string): string => (text.length === 0 ? notice : `${text}\n\n${notice}`);
  const head = entries.slice(0, -1);
  if (last.role === "user" || last.role === "summary") {
    return [...head, { ...last, text: appended(last.text) }];
  }
  return [...head, { ...last, output: appended(last.output) }];
};
