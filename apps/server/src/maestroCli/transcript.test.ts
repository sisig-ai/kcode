import { describe, expect, it } from "vite-plus/test";

import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@kcode/contracts";

import {
  activeRun,
  createTranscriptState,
  finalAssistantText,
  isBusy,
  pendingRequest,
  statusLine,
  transcriptReduce,
  type TranscriptState,
} from "./transcript.ts";

function turnItem(fields: Record<string, unknown>): OrchestrationV2TurnItem {
  return {
    id: "item-1",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

function run(fields: Record<string, unknown>): OrchestrationV2Run {
  return {
    id: "run-1",
    threadId: "thread-1",
    ordinal: 1,
    status: "running",
    startedAt: null,
    ...fields,
  } as unknown as OrchestrationV2Run;
}

function turnItemEvent(
  sequence: number,
  item: OrchestrationV2TurnItem,
): OrchestrationV2ThreadStreamItem {
  return {
    kind: "event",
    sequence,
    event: { type: "turn-item.updated", payload: item },
  } as unknown as OrchestrationV2ThreadStreamItem;
}

function snapshot(
  sequence: number,
  projection: Record<string, unknown>,
): OrchestrationV2ThreadStreamItem {
  return {
    kind: "snapshot",
    snapshotSequence: sequence,
    projection,
  } as unknown as OrchestrationV2ThreadStreamItem;
}

function assistantText(
  text: string,
  streaming: boolean,
  runId: string | null,
): OrchestrationV2TurnItem {
  return turnItem({
    type: "assistant_message",
    text,
    streaming,
    runId,
    messageId: "message-1",
  });
}

describe("transcriptReduce entries", () => {
  it("replaces an entry in place on turn-item.updated", () => {
    let state = transcriptReduce(
      createTranscriptState(),
      turnItemEvent(1, assistantText("hel", true, null)),
    );
    state = transcriptReduce(state, turnItemEvent(2, assistantText("hello", false, null)));
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]?.type).toBe("assistant_message");
    expect(state.lastSequence).toBe(2);

    const other = turnItemEvent(3, turnItem({ id: "item-2", type: "user_message", text: "hi" }));
    state = transcriptReduce(state, other);
    expect(state.entries).toHaveLength(2);
  });

  it("ignores unknown kinds and event types without throwing", () => {
    const state: TranscriptState = createTranscriptState();
    const unknownKind = { kind: "mystery" } as unknown as OrchestrationV2ThreadStreamItem;
    expect(transcriptReduce(state, unknownKind)).toBe(state);
    const unknownEvent = {
      kind: "event",
      sequence: 9,
      event: { type: "something.else", payload: {} },
    } as unknown as OrchestrationV2ThreadStreamItem;
    const next = transcriptReduce(state, unknownEvent);
    expect(next.entries).toEqual([]);
    expect(next.lastSequence).toBe(9);
  });
});

describe("transcriptReduce runs and pending requests", () => {
  it("tracks the active run and names the running tool in the status line", () => {
    let state = transcriptReduce(createTranscriptState(), {
      kind: "event",
      sequence: 1,
      event: { type: "run.updated", payload: run({}) },
    } as unknown as OrchestrationV2ThreadStreamItem);
    expect(activeRun(state)?.id).toBe("run-1");
    expect(isBusy(state)).toBe(true);
    expect(statusLine(state)).toBe("Thinking…");

    state = transcriptReduce(
      state,
      turnItemEvent(
        2,
        turnItem({
          type: "dynamic_tool",
          toolName: "kcode_thread_list",
          input: {},
          runId: "run-1",
          status: "running",
        }),
      ),
    );
    expect(statusLine(state)).toBe("kcode_thread_list");

    state = transcriptReduce(state, {
      kind: "event",
      sequence: 3,
      event: { type: "run.updated", payload: run({ status: "completed" }) },
    } as unknown as OrchestrationV2ThreadStreamItem);
    expect(activeRun(state)).toBeNull();
    expect(isBusy(state)).toBe(false);
    expect(statusLine(state)).toBe("");
  });

  it("derives a pending approval with its prompt", () => {
    let state = transcriptReduce(
      createTranscriptState(),
      turnItemEvent(
        1,
        turnItem({
          type: "approval_request",
          requestId: "req-1",
          requestKind: "command",
          prompt: "Run ls?",
          status: "waiting",
        }),
      ),
    );
    state = transcriptReduce(state, {
      kind: "event",
      sequence: 2,
      event: {
        type: "runtime-request.updated",
        payload: { id: "req-1", kind: "command", status: "pending" },
      },
    } as unknown as OrchestrationV2ThreadStreamItem);
    const pending = pendingRequest(state);
    expect(pending?.kind).toBe("approval");
    expect(pending?.kind === "approval" ? pending.prompt : null).toBe("Run ls?");
    expect(statusLine(state)).toBe("Approval needed");
  });

  it("surfaces a pending secret request when no runtime request is pending", () => {
    const state = transcriptReduce(
      createTranscriptState(),
      turnItemEvent(
        1,
        turnItem({
          type: "secret_request",
          label: "API key",
          reason: "needed",
          secretStatus: "pending",
          status: "waiting",
        }),
      ),
    );
    expect(pendingRequest(state)?.kind).toBe("secret");
  });
});

describe("transcriptReduce snapshots and final text", () => {
  it("replaces state on a repeated snapshot without duplicating entries", () => {
    const projection = {
      turnItems: [assistantText("hello", false, "run-1")],
      runs: [run({})],
      runtimeRequests: [],
      visibleTurnItems: [],
    };
    let state = transcriptReduce(createTranscriptState(), snapshot(10, projection));
    state = transcriptReduce(state, snapshot(20, projection));
    expect(state.entries).toHaveLength(1);
    expect(state.lastSequence).toBe(20);
  });

  it("returns the last non-streaming assistant text for a run", () => {
    let state = createTranscriptState();
    state = transcriptReduce(state, turnItemEvent(1, assistantText("draft", true, "run-1")));
    state = transcriptReduce(
      state,
      turnItemEvent(2, {
        ...assistantText("final", false, "run-1"),
        id: "item-2",
      } as OrchestrationV2TurnItem),
    );
    state = transcriptReduce(
      state,
      turnItemEvent(3, {
        ...assistantText("other run", false, "run-2"),
        id: "item-3",
      } as OrchestrationV2TurnItem),
    );
    expect(finalAssistantText(state, "run-1")).toBe("final");
    expect(finalAssistantText(state, "run-9")).toBe("");
  });
});
