// One-turn mode: subscribe, send the prompt, follow the run it starts to a terminal
// status, print only the final assistant text to stdout. Exit codes: 0 completed,
// 1 failed or dropped, 2 waiting on an answer, 130 interrupted by the user.

import type { OrchestrationV2ThreadStreamItem, RunId } from "@kcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { Style } from "./ansi.ts";
import { renderEntry } from "./renderTranscript.ts";
import type { MaestroSession } from "./session.ts";
import {
  createTranscriptState,
  finalAssistantText,
  pendingRequest,
  pendingRequests,
  transcriptReduce,
  type TranscriptState,
} from "./transcript.ts";

export interface MaestroPrintOptions {
  readonly prompt: string;
  readonly verbose: boolean;
  readonly style: Style;
  readonly width?: number;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Succeeds when the user interrupts (SIGINT); the run is interrupted before exiting 130. */
  readonly interrupt: Deferred.Deferred<never>;
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const VERBOSE_TOOL_TYPES: ReadonlySet<string> = new Set([
  "dynamic_tool",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "todo_list",
]);

const messageOf = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

type Step =
  | { readonly kind: "item"; readonly item: OrchestrationV2ThreadStreamItem }
  | { readonly kind: "interrupted" }
  | { readonly kind: "disconnected"; readonly message: string };

export const runMaestroPrint = Effect.fn("MaestroPrint.run")(function* (
  session: MaestroSession,
  options: MaestroPrintOptions,
) {
  const width = Math.max(1, options.width ?? 80);
  const queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
  const subscription = yield* Stream.runForEach(session.subscribe, (item) =>
    Queue.offer(queue, item),
  ).pipe(Effect.forkScoped);

  const takeStep: Effect.Effect<Step> = Queue.take(queue).pipe(
    Effect.map((item): Step => ({ kind: "item", item })),
    Effect.raceFirst(
      Deferred.await(options.interrupt).pipe(Effect.as({ kind: "interrupted" } satisfies Step)),
    ),
    Effect.raceFirst(
      Deferred.await(session.disconnected).pipe(
        Effect.catch((error) =>
          Effect.succeed({ kind: "disconnected", message: error.message } satisfies Step),
        ),
      ),
    ),
    Effect.raceFirst(
      Fiber.await(subscription).pipe(
        Effect.map((exit): Step => ({
          kind: "disconnected",
          message: Exit.isFailure(exit)
            ? `Connection to the KCode server at ${session.origin} dropped. ${messageOf(exit.cause)}`
            : `Connection to the KCode server at ${session.origin} ended.`,
        })),
      ),
    ),
  );

  let state: TranscriptState = createTranscriptState();
  let snapshotSeen = false;
  while (!snapshotSeen) {
    const step = yield* takeStep;
    if (step.kind === "interrupted") return 130;
    if (step.kind === "disconnected") {
      options.stderr(`${step.message}\n`);
      return 1;
    }
    state = transcriptReduce(state, step.item);
    snapshotSeen = step.item.kind === "snapshot";
  }

  const pendingAtSnapshot = new Set(
    pendingRequests(state).flatMap((pending) =>
      pending.kind === "secret" ? [String(pending.item.id)] : [String(pending.requestId)],
    ),
  );

  const sent = yield* session.sendMessage(options.prompt).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        options.stderr(`${messageOf(error)}\n`);
        return null;
      }),
    ),
    Effect.raceFirst(
      Deferred.await(session.disconnected).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            options.stderr(`${error.message}\n`);
            return null;
          }),
        ),
      ),
    ),
  );
  if (sent === null) return 1;
  const messageId = sent.messageId;

  const verboseSeen = new Map<string, string>();
  const emitVerbose = (entry: TranscriptState["entries"][number]): void => {
    if (!options.verbose) return;
    const isReasoningDone = entry.type === "reasoning" && !entry.streaming;
    const isToolDone =
      VERBOSE_TOOL_TYPES.has(entry.type) &&
      (entry.status === "completed" ||
        entry.status === "failed" ||
        entry.status === "interrupted" ||
        entry.status === "cancelled");
    const isError = entry.type === "error";
    const isCheckpoint = entry.type === "checkpoint";
    if (!isReasoningDone && !isToolDone && !isError && !isCheckpoint) return;
    const text = entry.type === "reasoning" || entry.type === "assistant_message" ? entry.text : "";
    const fingerprint = `${entry.status}:${text.length}`;
    if (verboseSeen.get(String(entry.id)) === fingerprint) return;
    verboseSeen.set(String(entry.id), fingerprint);
    const lines = renderEntry(entry, { width, style: options.style, verbose: true });
    options.stderr(`${lines.join("\n")}\n`);
  };

  let runId: RunId | null = null;
  while (true) {
    const step = yield* takeStep;
    if (step.kind === "interrupted") {
      if (runId !== null) {
        yield* session.interrupt(runId).pipe(Effect.ignore);
      }
      return 130;
    }
    if (step.kind === "disconnected") {
      options.stderr(`${step.message}\n`);
      return 1;
    }
    state = transcriptReduce(state, step.item);
    for (const entry of state.entries) emitVerbose(entry);

    if (runId === null) {
      const run = state.runs.find((candidate) => candidate.userMessageId === messageId);
      const userEntry = state.entries.find(
        (entry) => entry.type === "user_message" && entry.messageId === messageId,
      );
      runId = run?.id ?? userEntry?.runId ?? null;
    }

    const pending = pendingRequest(state);
    if (pending !== null) {
      const pendingKey =
        pending.kind === "secret" ? String(pending.item.id) : String(pending.requestId);
      const entryRunId =
        pending.kind === "secret" ? pending.item.runId : (pending.item?.runId ?? null);
      const belongsToRun =
        runId === null || entryRunId === null || String(entryRunId) === String(runId);
      if (!pendingAtSnapshot.has(pendingKey) && belongsToRun) {
        options.stderr(
          "The run is waiting for an answer (approval, question, or secret). Run `kcode maestro` interactively to respond.\n",
        );
        return 2;
      }
    }

    if (runId === null) continue;
    const finished = state.runs.find((candidate) => candidate.id === runId);
    if (finished === undefined || !TERMINAL_RUN_STATUSES.has(finished.status)) continue;
    if (finished.status === "completed") {
      const text = finalAssistantText(state, runId);
      options.stdout(`${text.replace(/\n+$/u, "")}\n`);
      return 0;
    }
    if (finished.status === "interrupted") {
      options.stderr("The run was interrupted.\n");
      return 1;
    }
    const errorEntry = [...state.entries]
      .reverse()
      .find((entry) => entry.type === "error" && entry.runId === runId);
    const detail = errorEntry?.type === "error" ? `: ${errorEntry.failure.message}` : "";
    options.stderr(`The run stopped with status ${finished.status}${detail}\n`);
    return 1;
  }
});
