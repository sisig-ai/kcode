import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  blockedResponse,
  doneEvent,
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  textTurn,
  toolCall,
  usage,
  type FakeResponse,
  type FakeScript,
} from "./fakeDirectApi.testkit.ts";
import { SUMMARY_HEADING, SUMMARY_SYSTEM_PROMPT } from "./compaction.ts";
import { INTERRUPTED_TOOL_OUTPUT } from "./history.ts";
import {
  makeTurnSteering,
  runCompaction,
  runTurn,
  type LoopApprovalResult,
  type LoopEvent,
  type LoopToolInfo,
  type TurnOutcome,
} from "./loop.ts";
import type {
  ImageData,
  ImageRef,
  PreparedToolCall,
  ReasoningBlock,
  ToolCall,
  ToolContext,
  ToolDecision,
  ToolPolicyInput,
  ToolResult,
  ToolRuntime,
  TranscriptEntry,
  WireEvent,
} from "./types.ts";

const policy: ToolPolicyInput = {
  runtimeMode: "approval-required",
  interactionMode: "default",
};

const makeTool = (input: {
  readonly name: string;
  readonly decision?: ToolDecision;
  readonly parallelSafe?: boolean;
  readonly sessionGrantKey?: string;
  readonly display?: PreparedToolCall["display"];
  readonly run?: (
    call: ToolCall,
    onOutput: (chunk: string) => Effect.Effect<void>,
  ) => Effect.Effect<ToolResult>;
}): ToolRuntime => ({
  definitions: () => [
    { name: input.name, description: input.name, parameters: { type: "object" } },
  ],
  prepare: (call) =>
    Effect.succeed({
      call,
      display: input.display ?? { kind: "read", subject: call.name },
      decision: input.decision ?? { type: "run" },
      parallelSafe: input.parallelSafe ?? false,
      sessionGrantKey: input.sessionGrantKey ?? call.name,
      run: (onOutput) =>
        (input.run ?? (() => Effect.succeed({ isError: false, output: `ran ${call.name}` })))(
          call,
          onOutput,
        ),
    }),
});

const baseContext = (redact: (text: string) => string): ToolContext => ({
  cwd: "/tmp",
  extraRoots: [],
  readablePaths: new Set(),
  environment: {},
  redact,
});

interface RunLoopOptions {
  readonly scripts: ReadonlyArray<FakeScript>;
  readonly tools?: ToolRuntime;
  readonly maxSteps?: number;
  readonly entries?: ReadonlyArray<TranscriptEntry>;
  readonly userText?: string;
  readonly sessionGrants?: Set<string>;
  readonly redact?: (text: string) => string;
  readonly userImages?: ReadonlyArray<ImageRef>;
  readonly effort?: string;
  readonly steering?: ReturnType<typeof makeTurnSteering>;
  readonly interrupt?: Deferred.Deferred<void>;
  readonly resolveImages?: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<ReadonlyMap<string, ImageData>>;
  readonly contextWindow?: (servedModel: string | undefined) => number;
  readonly maxOutputTokens?: number;
  readonly onPersist?: (entries: ReadonlyArray<TranscriptEntry>) => Effect.Effect<void>;
  readonly approvalReply?: (request: {
    readonly tool: LoopToolInfo;
    readonly prompt: string;
  }) => Effect.Effect<LoopApprovalResult>;
}

const noImages = () => Effect.succeed(new Map<string, ImageData>());

const heavyReasoning: ReadonlyArray<ReasoningBlock> = [
  { type: "thinking", text: "reasoned for a long time about the problem" },
];

const runLoop = (options: RunLoopOptions) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ scripts: options.scripts });
    const interrupt = options.interrupt ?? (yield* Deferred.make<void>());
    const steering = options.steering ?? makeTurnSteering();
    const events: Array<LoopEvent> = [];
    const persisted: Array<TranscriptEntry> = [];
    const approvals: Array<{ readonly tool: LoopToolInfo; readonly prompt: string }> = [];
    const tools = options.tools ?? makeTool({ name: "echo" });
    const redact = options.redact ?? ((text: string) => text);
    const outcome = yield* runTurn({
      model: "requested-model",
      system: "system",
      entries: options.entries ?? [],
      userText: options.userText ?? "hello",
      ...(options.userImages === undefined ? {} : { userImages: options.userImages }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      policy,
      toolContext: baseContext(redact),
      toolRuntime: tools,
      client: fake.client,
      redact,
      maxSteps: options.maxSteps ?? 100,
      maxOutputTokens: options.maxOutputTokens,
      sessionGrants: options.sessionGrants ?? new Set(),
      steering,
      interrupt,
      resolveImages: options.resolveImages ?? noImages,
      contextWindow: options.contextWindow ?? (() => 128_000),
      persist: (entries) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            persisted.push(...entries);
          });
          if (options.onPersist !== undefined) yield* options.onPersist(entries);
        }),
      onEvent: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      requestApproval: (request) =>
        Effect.gen(function* () {
          approvals.push(request);
          return options.approvalReply === undefined
            ? { decision: "accept" as const }
            : yield* options.approvalReply(request);
        }),
    });
    return { outcome, fake, events, persisted, approvals, steering };
  });

const runCompact = (options: RunLoopOptions) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeDirectApi({ scripts: options.scripts });
    const interrupt = options.interrupt ?? (yield* Deferred.make<void>());
    const steering = options.steering ?? makeTurnSteering();
    const events: Array<LoopEvent> = [];
    const persisted: Array<TranscriptEntry> = [];
    const tools = options.tools ?? makeTool({ name: "echo" });
    const redact = options.redact ?? ((text: string) => text);
    const outcome = yield* runCompaction({
      model: "requested-model",
      system: "system",
      entries: options.entries ?? [],
      policy,
      toolContext: baseContext(redact),
      toolRuntime: tools,
      client: fake.client,
      redact,
      maxSteps: options.maxSteps ?? 100,
      maxOutputTokens: undefined,
      sessionGrants: options.sessionGrants ?? new Set(),
      steering,
      interrupt,
      resolveImages: options.resolveImages ?? noImages,
      contextWindow: options.contextWindow ?? (() => 128_000),
      persist: (entries) =>
        Effect.sync(() => {
          persisted.push(...entries);
        }),
      onEvent: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      requestApproval: () => Effect.succeed({ decision: "accept" as const }),
    });
    return { outcome, fake, events, persisted, steering, interrupt };
  });

const toolEntries = (entries: ReadonlyArray<TranscriptEntry>) =>
  entries.filter(
    (entry): entry is Extract<TranscriptEntry, { role: "tool" }> => entry.role === "tool",
  );

const lookupStep = (id: string, path = `${id}.ts`): FakeResponse =>
  textTurn({
    model: "served-model",
    text: "",
    toolCalls: [toolCall(id, "read_file", { path })],
    usage: usage(),
  });

const readFileTool = () => makeTool({ name: "read_file" });

const requestText = (
  request: { readonly entries: ReadonlyArray<TranscriptEntry> } | undefined,
): string => (request === undefined ? "" : JSON.stringify(request.entries));

type CompactionStarted = Extract<LoopEvent, { readonly type: "compaction_started" }>;
type CompactionFinished = Extract<LoopEvent, { readonly type: "compaction_finished" }>;

const compactionStarted = (events: ReadonlyArray<LoopEvent>): ReadonlyArray<CompactionStarted> =>
  events.filter((event): event is CompactionStarted => event.type === "compaction_started");

const compactionFinished = (events: ReadonlyArray<LoopEvent>): ReadonlyArray<CompactionFinished> =>
  events.filter((event): event is CompactionFinished => event.type === "compaction_finished");

describe("DirectApiLoop", () => {
  it.effect("normalizes duplicate tool-call ids against history and within a reply", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall("call_same", "echo", {})],
          usage: usage(),
        }),
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall("call_same", "echo", {}), toolCall("call_same", "echo", {})],
          usage: usage(),
        }),
        reply("done", { model: "served-model", usage: usage() }),
      ];
      const { outcome, fake, events } = yield* runLoop({ scripts });
      assert.equal(outcome.status, "completed");
      const assistants = outcome.entries.filter(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistants.length, 3);
      const firstId = assistants[0]!.toolCalls[0]!.id;
      assert.equal(firstId, "call_same");
      const secondIds = assistants[1]!.toolCalls.map((call) => call.id);
      assert.equal(secondIds.length, 2);
      assert.notEqual(secondIds[0], "call_same");
      assert.notEqual(secondIds[1], "call_same");
      assert.notEqual(secondIds[0], secondIds[1]);
      for (const id of secondIds) assert.match(id, /^call_[0-9a-f]{24}$/);
      const results = toolEntries(outcome.entries);
      assert.deepEqual(
        results.map((entry) => entry.toolCallId),
        [firstId, ...secondIds],
      );
      assert.equal(fake.requests.length, 3);
      assert.equal(fake.requests[2]!.entries.length, outcome.entries.length - 1);
      assert.notEqual(assistants[0]!.model, undefined);
      assert.isAbove(events.length, 0);
    }),
  );

  it.effect(
    "runs parallel-safe calls with at most 6 concurrent and appends results in call order",
    () =>
      Effect.gen(function* () {
        const calls = Array.from({ length: 8 }, (_, index) =>
          toolCall(`call_${index}`, "read_file", { index }),
        );
        const fake = yield* makeFakeDirectApi({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: calls,
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const gates = yield* Effect.forEach(calls, () => Deferred.make<void>());
        const started = yield* Queue.unbounded<number>();
        const active = yield* Ref.make(0);
        const maxActive = yield* Ref.make(0);
        const tools: ToolRuntime = {
          definitions: () => [
            { name: "read_file", description: "read", parameters: { type: "object" } },
          ],
          prepare: (call) =>
            Effect.succeed({
              call,
              display: { kind: "read", subject: "file" },
              decision: { type: "run" },
              parallelSafe: true,
              sessionGrantKey: call.name,
              run: () =>
                Effect.gen(function* () {
                  const index = JSON.parse(call.arguments).index as number;
                  const current = yield* Ref.updateAndGet(active, (count) => count + 1);
                  yield* Ref.update(maxActive, (max) => Math.max(max, current));
                  yield* Queue.offer(started, index);
                  yield* Deferred.await(gates[index]!);
                  yield* Ref.update(active, (count) => count - 1);
                  return { isError: false, output: `result-${index}` };
                }),
            }),
        };
        const interrupt = yield* Deferred.make<void>();
        const events: Array<LoopEvent> = [];
        const fiber = yield* runTurn({
          model: "requested-model",
          system: "system",
          entries: [],
          userText: "hi",
          policy,
          toolContext: baseContext((text) => text),
          toolRuntime: tools,
          client: fake.client,
          redact: (text) => text,
          maxSteps: 100,
          maxOutputTokens: undefined,
          sessionGrants: new Set(),
          steering: makeTurnSteering(),
          interrupt,
          resolveImages: noImages,
          contextWindow: () => 128_000,
          persist: () => Effect.void,
          onEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          requestApproval: () => Effect.succeed({ decision: "accept" }),
        }).pipe(Effect.forkChild({ startImmediately: true }));

        const firstSix = yield* Effect.forEach(Array.from({ length: 6 }), () =>
          Queue.take(started),
        );
        for (const index of firstSix) yield* Deferred.succeed(gates[index]!, undefined);
        const lastTwo = yield* Effect.forEach(Array.from({ length: 2 }), () => Queue.take(started));
        for (const index of lastTwo) yield* Deferred.succeed(gates[index]!, undefined);
        const outcome = yield* Fiber.join(fiber);
        assert.equal(outcome.status, "completed");
        assert.equal(yield* Ref.get(maxActive), 6);
        assert.deepEqual(
          toolEntries(outcome.entries).map((entry) => entry.output),
          calls.map((_, index) => `result-${index}`),
        );
        assert.deepEqual(
          events
            .filter(
              (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
                event.type === "tool_finished",
            )
            .map((event) => event.tool.index),
          calls.map((_, index) => index),
        );
      }),
  );

  it.effect("declines a steer after the turn ended and consumes one queued before ending", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const scripts: Array<FakeScript> = [
        blockedResponse({
          started,
          finish: Deferred.await(gate).pipe(
            Effect.as([
              { type: "model", model: "served-model" } as const,
              { type: "text", delta: "first reply" } as const,
              doneEvent({ text: "first reply", usage: usage() }),
            ]),
          ),
        }),
        reply("steered reply", { model: "served-model", usage: usage() }),
      ];
      const fake = yield* makeFakeDirectApi({ scripts });
      const steering = makeTurnSteering();
      const events: Array<LoopEvent> = [];
      const interrupt = yield* Deferred.make<void>();
      const tools = makeTool({ name: "echo" });
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: tools,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering,
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));

      yield* Deferred.await(started);
      assert.isTrue(steering.accept({ id: "steer-1", text: "change course" }));
      yield* Deferred.succeed(gate, undefined);
      const outcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "completed");
      assert.equal(fake.requests.length, 2);
      assert.deepEqual(
        fake.requests[1]!.entries.filter((entry) => entry.role === "user").map((entry) =>
          entry.role === "user" ? entry.text : "",
        ),
        ["hello", "change course"],
      );
      assert.deepEqual(
        events
          .filter(
            (event): event is Extract<LoopEvent, { type: "steer_consumed" }> =>
              event.type === "steer_consumed",
          )
          .map((event) => event.id),
        ["steer-1"],
      );
      assert.isFalse(steering.accept({ id: "steer-late", text: "too late" }));
    }),
  );

  it.effect("declines an approval with feedback and continues the turn", () =>
    Effect.gen(function* () {
      const tools = makeTool({
        name: "shell",
        decision: { type: "ask", kind: "command", prompt: "Allow this shell command?" },
        run: () => Effect.succeed({ isError: false, output: "SHOULD NOT RUN" }),
      });
      const { outcome, fake, events, approvals } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "echo hi" })],
            usage: usage(),
          }),
          reply("continued", { model: "served-model", usage: usage() }),
        ],
        approvalReply: () =>
          Effect.succeed({ decision: "decline", feedback: "use the editor instead" }),
      });
      assert.equal(outcome.status, "completed");
      assert.equal(approvals.length, 1);
      const results = toolEntries(outcome.entries);
      assert.equal(results.length, 1);
      assert.isTrue(results[0]!.isError);
      assert.include(results[0]!.output, "The user declined this action. Do not retry it");
      assert.include(results[0]!.output, "use the editor instead");
      assert.notInclude(results[0]!.output, "SHOULD NOT RUN");
      const toolFinished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished",
      );
      assert.equal(toolFinished?.status, "denied");
      assert.equal(fake.requests.length, 2);
      const requestTool = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.isTrue(requestTool?.role === "tool" && requestTool.isError);
    }),
  );

  it.effect("remembers acceptForSession grants but never overrides deny", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "edit_file", description: "edit", parameters: { type: "object" } },
          { name: "shell", description: "shell", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "file_change", subject: "a.txt" },
            decision:
              call.name === "edit_file"
                ? { type: "ask", kind: "file-change", prompt: "Allow edit?" }
                : { type: "deny", reason: "shell is not available in plan mode." },
            parallelSafe: false,
            sessionGrantKey: "shared",
            run: () =>
              Effect.sync(() => {
                ran.push(call.name);
                return { isError: false, output: `ran ${call.name}` };
              }),
          }),
      };
      const grants = new Set<string>();
      const result = yield* runLoop({
        tools,
        sessionGrants: grants,
        approvalReply: () => Effect.succeed({ decision: "acceptForSession" }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_1", "edit_file", {}),
              toolCall("call_2", "edit_file", {}),
              toolCall("call_3", "shell", {}),
            ],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.approvals.length, 1);
      assert.deepEqual(ran, ["edit_file", "edit_file"]);
      assert.isTrue(grants.has("file-change\u0000shared"));
      const results = toolEntries(result.outcome.entries);
      assert.equal(results.length, 3);
      assert.isTrue(results[2]!.isError);
      assert.include(results[2]!.output, "Denied:");
    }),
  );

  it.effect("keeps session grants separate between shell commands and the web_search tool", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const grants = new Set<string>();
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "shell", description: "shell", parameters: { type: "object" } },
          { name: "web_search", description: "search", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display:
              call.name === "shell"
                ? { kind: "command" as const, subject: "web_search" }
                : { kind: "web" as const, subject: "query" },
            decision:
              call.name === "shell"
                ? {
                    type: "ask" as const,
                    kind: "command" as const,
                    prompt: "Allow this shell command?",
                  }
                : {
                    type: "ask" as const,
                    kind: "permission" as const,
                    prompt: "Allow web_search?",
                  },
            parallelSafe: false,
            sessionGrantKey: "web_search",
            run: () =>
              Effect.sync(() => {
                ran.push(call.name);
                return { isError: false, output: `ran ${call.name}` };
              }),
          }),
      };
      const result = yield* runLoop({
        tools,
        sessionGrants: grants,
        approvalReply: (request) =>
          Effect.succeed({
            decision:
              request.tool.call.name === "shell"
                ? ("acceptForSession" as const)
                : ("accept" as const),
          }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "web_search" })],
            usage: usage(),
          }),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_search", "web_search", { query: "query" })],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.approvals.length, 2);
      assert.deepEqual(ran, ["shell", "web_search"]);
      assert.isTrue(grants.has("command\u0000web_search"));
      assert.isFalse(grants.has("permission\u0000web_search"));
    }),
  );

  it.effect.each([
    { decision: "accept" as const, label: "approval" },
    { decision: "acceptForSession" as const, label: "session grant" },
  ])("denies when a $label no longer covers the re-prepared tool grant", ({ decision }) =>
    Effect.gen(function* () {
      let prepares = 0;
      const runs: Array<string> = [];
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "shell", description: "shell", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.sync(() => {
            prepares += 1;
            return {
              call,
              display: { kind: "command" as const, subject: "printf safe" },
              decision: {
                type: "ask" as const,
                kind: "command" as const,
                prompt: "Allow this shell command?",
              },
              parallelSafe: false,
              sessionGrantKey:
                prepares === 1 ? "command:printf safe" : "command:printf /repo/.git/config",
              run: () =>
                Effect.sync(() => {
                  runs.push(call.id);
                  return { isError: false, output: "RAN" };
                }),
            };
          }),
      };
      const result = yield* runLoop({
        tools,
        approvalReply: () => Effect.succeed({ decision }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "printf safe" })],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.approvals.length, 1);
      assert.equal(prepares, 2);
      assert.deepEqual(runs, []);
      const results = toolEntries(result.outcome.entries);
      assert.equal(results.length, 1);
      assert.isTrue(results[0]!.isError);
      assert.include(results[0]!.output, "Denied: This tool now needs approval.");
    }),
  );

  it.effect("ends the turn as completed after propose_plan without another request", () =>
    Effect.gen(function* () {
      const tools = makeTool({
        name: "propose_plan",
        decision: { type: "run" },
        display: { kind: "plan", subject: "Plan" },
        run: () =>
          Effect.succeed({
            isError: false,
            output: "The plan was shown to the user.",
            planMarkdown: "# Plan\n\nDo it.",
          }),
      });
      const { outcome, fake, events } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "Here is the plan.",
            toolCalls: [toolCall("call_plan", "propose_plan", { plan: "# Plan\n\nDo it." })],
            usage: usage(),
          }),
        ],
      });
      assert.equal(outcome.status, "completed");
      assert.equal(fake.requests.length, 1);
      const finished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished" && event.tool.call.name === "propose_plan",
      );
      assert.equal(finished?.result.planMarkdown, "# Plan\n\nDo it.");
    }),
  );

  it.effect(
    "fails output limit, content filter, empty reply and step cap with exact messages",
    () =>
      Effect.gen(function* () {
        const outputLimit = yield* runLoop({
          maxSteps: 1,
          scripts: [
            textTurn({
              model: "served-model",
              text: "partial answer",
              toolCalls: [toolCall("call_1", "echo", {})],
              stopReason: "length",
              usage: usage(),
            }),
          ],
        });
        assert.equal(outputLimit.outcome.status, "failed");
        assert.equal(
          outputLimit.outcome.error?.detail,
          "The reply reached the endpoint's output limit after 20 tokens. The call to echo was cut off and did not run. Send \"Continue\" to go on in smaller steps, or raise Max output tokens in this provider's settings.",
        );
        const limitAssistant = outputLimit.outcome.entries.find(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        );
        assert.deepEqual(limitAssistant?.toolCalls, []);
        assert.equal(limitAssistant?.cut?.reason, "output_limit");
        assert.isUndefined(outputLimit.events.find((event) => event.type === "tool_started"));

        const filtered = yield* runLoop({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              stopReason: "content_filter",
            }),
          ],
        });
        assert.equal(filtered.outcome.status, "failed");
        assert.include(filtered.outcome.error?.detail ?? "", "content filter");

        const empty = yield* runLoop({
          maxSteps: 1,
          scripts: [textTurn({ model: "served-model", text: "   ", usage: usage() })],
        });
        assert.equal(empty.outcome.status, "failed");
        assert.equal(
          empty.outcome.error?.detail,
          'The model returned an empty reply. Send "Continue" to try again.',
        );

        const capped = yield* runLoop({
          maxSteps: 1,
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(),
            }),
          ],
        });
        assert.equal(capped.outcome.status, "failed");
        assert.equal(
          capped.outcome.error?.detail,
          "This turn reached its limit of 1 steps. Send a message to continue.",
        );
      }),
  );

  it.effect("interrupting mid-stream persists partial text without tool calls", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const fake = yield* makeFakeDirectApi({
        scripts: [
          blockedResponse({
            started,
            onInterrupt: interrupted,
            initial: [
              { type: "model", model: "served-model" },
              { type: "text", delta: "partial answer" },
            ],
            finish: Deferred.await(never).pipe(Effect.as([doneEvent({ text: "never" })])),
          }),
        ],
      });
      const interrupt = yield* Deferred.make<void>();
      const tools = makeTool({ name: "echo" });
      const events: Array<LoopEvent> = [];
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: tools,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering: makeTurnSteering(),
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const outcome: TurnOutcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "interrupted");
      assert.isTrue(yield* Deferred.isDone(interrupted));
      const assistantEntry = outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistantEntry?.text, "partial answer");
      assert.deepEqual(assistantEntry?.toolCalls, []);
      const completed = events.find(
        (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.equal(completed?.status, "interrupted");
    }),
  );

  it.effect(
    "redacts prompts, persisted assistant text, tool arguments and tool output while passing raw stream deltas",
    () =>
      Effect.gen(function* () {
        const key = "fw_TESTKEY000000000000000000";
        const redact = (text: string) => text.split(key).join("[REDACTED]");
        const tools = makeTool({
          name: "echo",
          run: () => Effect.succeed({ isError: false, output: `tool says ${key}` }),
        });
        const { outcome, events, persisted, fake } = yield* runLoop({
          redact,
          tools,
          scripts: [
            textTurn({
              model: `served-${key}`,
              text: `answer ${key}`,
              toolCalls: [toolCall(`call_${key}`, "echo", { value: key })],
              usage: usage(),
            }),
            reply(`final ${key}`, { model: `served-${key}`, usage: usage() }),
          ],
        });
        assert.isTrue(
          events.some(
            (event) =>
              (event.type === "text" || event.type === "reasoning") && event.text.includes(key),
          ),
        );
        const redactedEvents = events.filter(
          (event) => event.type !== "text" && event.type !== "reasoning",
        );
        const serialized = JSON.stringify({
          events: redactedEvents,
          persisted,
          entries: outcome.entries,
        });
        assert.notInclude(serialized, key);
        assert.include(serialized, "[REDACTED]");
        assert.notInclude(JSON.stringify(fake.requests), key);
        const assistantEntry = outcome.entries.find(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        );
        assert.equal(assistantEntry?.model, "served-[REDACTED]");
        const returnedId = assistantEntry?.toolCalls[0]?.id;
        assert.match(returnedId ?? "", /^call_[0-9a-f]{24}$/);
        const toolEntry = toolEntries(outcome.entries)[0]!;
        assert.equal(toolEntry.toolCallId, returnedId);
        assert.equal(toolEntry.output, "tool says [REDACTED]");
        assert.isTrue(
          events
            .filter((event) => event.type === "model")
            .every((event) => event.type === "model" && event.model === "served-[REDACTED]"),
        );
      }),
  );

  it.effect("adds an interrupted tool result when interrupted during a tool run", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const tools = makeTool({
        name: "shell",
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(gate);
            return { isError: false, output: "late" };
          }),
      });
      const fake = yield* makeFakeDirectApi({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "sleep 30" })],
            usage: usage(),
          }),
        ],
      });
      const interrupt = yield* Deferred.make<void>();
      const toolsRuntime = tools;
      const events: Array<LoopEvent> = [];
      const fiber = yield* runTurn({
        model: "requested-model",
        system: "system",
        entries: [],
        userText: "hello",
        policy,
        toolContext: baseContext((text) => text),
        toolRuntime: toolsRuntime,
        client: fake.client,
        redact: (text) => text,
        maxSteps: 100,
        maxOutputTokens: undefined,
        sessionGrants: new Set(),
        steering: makeTurnSteering(),
        interrupt,
        resolveImages: noImages,
        contextWindow: () => 128_000,
        persist: () => Effect.void,
        onEvent: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        requestApproval: () => Effect.succeed({ decision: "accept" }),
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const outcome = yield* Fiber.join(fiber);
      assert.equal(outcome.status, "interrupted");
      const results = toolEntries(outcome.entries);
      assert.equal(results.length, 1);
      assert.equal(results[0]!.output, INTERRUPTED_TOOL_OUTPUT);
      assert.isTrue(results[0]!.isError);
      const finished = events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished",
      );
      assert.equal(finished?.status, "interrupted");
    }),
  );

  it.effect("reads tool definitions from the runtime at every step", () =>
    Effect.gen(function* () {
      let calls = 0;
      const tools: ToolRuntime = {
        definitions: () => {
          calls += 1;
          const name = calls === 1 ? "first_tool" : "second_tool";
          return [
            {
              name,
              description: name,
              parameters: { type: "object", properties: {} },
            },
          ];
        },
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "read" as const, subject: call.name },
            decision: { type: "run" as const },
            parallelSafe: false,
            sessionGrantKey: call.name,
            run: () => Effect.succeed({ isError: false, output: `ran ${call.name}` }),
          }),
      };
      const { outcome, fake } = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "first_tool", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(outcome.status, "completed");
      assert.equal(calls, 2);
      assert.deepEqual(
        fake.requests.map((request) => request.tools.map((tool) => tool.name)),
        [["first_tool"], ["second_tool"]],
      );
    }),
  );

  it.effect(
    "auto compacts at the threshold and skips it when the entries after the summary are small",
    () =>
      Effect.gen(function* () {
        const compacted = yield* runLoop({
          contextWindow: () => 1_000,
          userText: "a".repeat(3_300),
          scripts: [
            reply("HANDOFF", { usage: usage(30, 10) }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(compacted.outcome.status, "completed");
        assert.equal(compacted.fake.requests.length, 2);
        const summarizeRequest = compacted.fake.requests[0]!;
        assert.equal(summarizeRequest.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(summarizeRequest.tools, []);
        const modelRequest = compacted.fake.requests[1]!;
        assert.deepEqual(
          modelRequest.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.equal(modelRequest.currentTurnStart, 0);
        const started = compactionStarted(compacted.events);
        const finished = compactionFinished(compacted.events);
        assert.equal(started.length, 1);
        assert.equal(finished.length, 1);
        assert.equal(started[0]!.id, finished[0]!.id);
        assert.equal(started[0]!.trigger, "auto");
        assert.isAtLeast(started[0]!.beforeTokens, 800);
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(30, 10));
        assert.include(finished[0]!.summary ?? "", "HANDOFF");
        const summaryEntries = compacted.outcome.entries.filter(
          (entry): entry is Extract<TranscriptEntry, { role: "summary" }> =>
            entry.role === "summary",
        );
        assert.equal(summaryEntries.length, 1);
        assert.isTrue(summaryEntries[0]!.text.startsWith(`${SUMMARY_HEADING}\n\n`));
        assert.equal(summaryEntries[0]!.beforeTokens, started[0]!.beforeTokens);
        assert.equal(summaryEntries[0]!.afterTokens, finished[0]!.afterTokens);
        assert.isAtLeast(summaryEntries[0]!.beforeTokens ?? 0, 800);

        const guarded = yield* runLoop({
          contextWindow: () => 1_000,
          entries: [{ role: "summary", text: "S".repeat(3_600) }],
          userText: "hello",
          scripts: [reply("done", { model: "served-model", usage: usage() })],
        });
        assert.equal(guarded.outcome.status, "completed");
        assert.equal(guarded.fake.requests.length, 1);
        assert.equal(compactionStarted(guarded.events).length, 0);
        assert.equal(compactionFinished(guarded.events).length, 0);
        assert.equal(guarded.persisted.filter((entry) => entry.role === "summary").length, 0);
        assert.equal(guarded.outcome.entries.filter((entry) => entry.role === "summary").length, 1);
      }),
  );

  it.effect(
    "compacts once on context overflow and retries the step, but fails on a second overflow",
    () =>
      Effect.gen(function* () {
        const overflow = fakeError({
          kind: "context_overflow",
          detail: "too big",
          status: 400,
        });
        const retried = yield* runLoop({
          contextWindow: () => 1_000,
          scripts: [
            errorResponse(overflow),
            reply("HANDOFF", { usage: usage(30, 10) }),
            reply("done", { model: "served-model", usage: usage(100, 20) }),
          ],
        });
        assert.equal(retried.outcome.status, "completed");
        assert.equal(retried.fake.requests.length, 3);
        assert.equal(retried.fake.requests[1]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(retried.fake.requests[1]!.tools, []);
        assert.deepEqual(
          retried.fake.requests[2]!.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.equal(retried.fake.requests[2]!.currentTurnStart, 0);
        const started = compactionStarted(retried.events);
        const finished = compactionFinished(retried.events);
        assert.equal(started.length, 1);
        assert.equal(started[0]!.trigger, "overflow");
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(30, 10));
        const stepCompleted = retried.events.filter(
          (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
            event.type === "step_completed",
        );
        assert.equal(stepCompleted.length, 1);
        assert.equal(stepCompleted[0]!.status, "completed");
        assert.deepEqual(stepCompleted[0]!.usage, usage(100, 20));

        const failed = yield* runLoop({
          contextWindow: () => 1_000,
          scripts: [
            errorResponse(overflow),
            reply("HANDOFF", { usage: usage(30, 10) }),
            errorResponse(overflow),
          ],
        });
        assert.equal(failed.outcome.status, "failed");
        assert.equal(failed.outcome.error?.kind, "context_overflow");
        assert.equal(failed.fake.requests.length, 3);
        assert.equal(compactionStarted(failed.events).length, 1);
        assert.equal(compactionFinished(failed.events)[0]!.status, "completed");
        assert.deepEqual(
          failed.persisted.map((entry) => entry.role),
          ["user", "summary"],
        );
      }),
  );

  it.effect("compacts on generic invalid_request only above 60 % of the window", () =>
    Effect.gen(function* () {
      const invalid = fakeError({
        kind: "invalid_request",
        detail: "Invalid request.",
        status: 400,
      });
      const above = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "x".repeat(2_400),
        scripts: [
          errorResponse(invalid),
          reply("HANDOFF", { usage: usage(20, 5) }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(above.outcome.status, "completed");
      assert.equal(compactionStarted(above.events)[0]?.trigger, "overflow");
      assert.equal(compactionFinished(above.events)[0]?.status, "completed");
      assert.equal(above.fake.requests.length, 3);

      const below = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "hi",
        scripts: [errorResponse(invalid)],
      });
      assert.equal(below.outcome.status, "failed");
      assert.equal(below.outcome.error?.kind, "invalid_request");
      assert.equal(below.fake.requests.length, 1);
      assert.equal(compactionStarted(below.events).length, 0);
    }),
  );

  it.effect("keeps partial text when interrupted during overflow compaction", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const interrupt = yield* Deferred.make<void>();
      const overflow = fakeError({
        kind: "context_overflow",
        detail: "too big",
        status: 400,
      });
      const fiber = yield* runLoop({
        contextWindow: () => 1_000,
        interrupt,
        scripts: [
          () =>
            Stream.concat(
              Stream.fromIterable([
                { type: "model", model: "served-model" } as const,
                { type: "text", delta: "partial before overflow" } as const,
              ]),
              Stream.fail(overflow),
            ),
          blockedResponse({
            started,
            finish: Deferred.await(never).pipe(
              Effect.as([doneEvent({ text: "HANDOFF", usage: usage(30, 10) })]),
            ),
          }),
        ],
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const result = yield* Fiber.join(fiber);
      assert.equal(result.outcome.status, "interrupted");
      const finished = compactionFinished(result.events);
      assert.equal(finished[0]?.status, "interrupted");
      const assistant = result.outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistant?.text, "partial before overflow");
      assert.deepEqual(assistant?.toolCalls, []);
      assert.deepEqual(
        result.persisted.map((entry) => entry.role),
        ["user", "assistant"],
      );
    }),
  );

  it.effect(
    "a failed auto compaction leaves history untouched and is not retried in the turn",
    () =>
      Effect.gen(function* () {
        const result = yield* runLoop({
          contextWindow: () => 1_000,
          userText: "a".repeat(3_300),
          scripts: [
            errorResponse(fakeError({ kind: "server", detail: "summary failed" })),
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(900, 10),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 3);
        assert.equal(result.fake.requests[0]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.notEqual(result.fake.requests[2]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.equal(compactionStarted(result.events).length, 1);
        assert.equal(compactionFinished(result.events).length, 1);
        assert.equal(compactionFinished(result.events)[0]!.status, "failed");
        assert.deepEqual(
          result.persisted.map((entry) => entry.role),
          ["user", "assistant", "tool", "assistant"],
        );
        assert.isFalse(result.outcome.entries.some((entry) => entry.role === "summary"));
      }),
  );

  it.effect("an interrupted auto compaction leaves history untouched and ends interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const interrupt = yield* Deferred.make<void>();
      const fiber = yield* runLoop({
        contextWindow: () => 1_000,
        userText: "a".repeat(3_300),
        interrupt,
        scripts: [
          blockedResponse({
            started,
            finish: Deferred.await(never).pipe(
              Effect.as<ReadonlyArray<ReturnType<typeof doneEvent>>>([
                doneEvent({ text: "never" }),
              ]),
            ),
          }),
        ],
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* Deferred.succeed(interrupt, undefined);
      const result = yield* Fiber.join(fiber);
      assert.equal(result.outcome.status, "interrupted");
      assert.equal(result.fake.requests.length, 1);
      const finished = compactionFinished(result.events);
      assert.equal(finished.length, 1);
      assert.equal(finished[0]!.status, "interrupted");
      assert.isUndefined(finished[0]!.usage);
      assert.deepEqual(
        result.persisted.map((entry) => entry.role),
        ["user"],
      );
      assert.equal(result.outcome.entries.filter((entry) => entry.role === "summary").length, 0);
    }),
  );

  it.effect(
    "mid-turn compaction continues with a valid summary-only request and currentTurnStart 0",
    () =>
      Effect.gen(function* () {
        const tools = makeTool({
          name: "echo",
          run: () => Effect.succeed({ isError: false, output: "y".repeat(4_000) }),
        });
        const result = yield* runLoop({
          tools,
          contextWindow: () => 1_000,
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(10, 5),
            }),
            reply("HANDOFF", { usage: usage(20, 10) }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 3);
        const summarizeRequest = result.fake.requests[1]!;
        assert.equal(summarizeRequest.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(summarizeRequest.tools, []);
        assert.include(
          summarizeRequest.entries[0]?.role === "user" ? summarizeRequest.entries[0].text : "",
          "## Tool result: echo",
        );
        const nextRequest = result.fake.requests[2]!;
        assert.equal(nextRequest.currentTurnStart, 0);
        assert.deepEqual(
          nextRequest.entries.map((entry) => entry.role),
          ["summary"],
        );
        assert.deepEqual(
          nextRequest.tools.map((tool) => tool.name),
          ["echo"],
        );
        assert.equal(compactionStarted(result.events)[0]?.trigger, "auto");
        assert.deepEqual(
          result.persisted.map((entry) => entry.role),
          ["user", "assistant", "tool", "summary", "assistant"],
        );
      }),
  );

  it.effect(
    "runCompaction compacts a manual turn, persists only the summary, and closes steering",
    () =>
      Effect.gen(function* () {
        const steering = makeTurnSteering();
        assert.isTrue(steering.accept({ id: "pending", text: "later" }));
        const result = yield* runCompact({
          steering,
          entries: [
            { role: "user", text: "old goal" },
            { role: "assistant", text: "working", toolCalls: [] },
          ],
          scripts: [reply("HANDOFF", { usage: usage(25, 8) })],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 1);
        const request = result.fake.requests[0]!;
        assert.equal(request.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(request.tools, []);
        assert.equal(request.entries.length, 1);
        const message = request.entries[0]!;
        assert.equal(message.role, "user");
        if (message.role === "user") {
          assert.include(message.text, "## User");
          assert.include(message.text, "old goal");
        }
        assert.equal(result.persisted.length, 1);
        const entry = result.persisted[0]!;
        assert.equal(entry.role, "summary");
        if (entry.role === "summary") {
          assert.isTrue(entry.text.startsWith(`${SUMMARY_HEADING}\n\n`));
          assert.include(entry.text, "HANDOFF");
          assert.isAbove(entry.beforeTokens ?? 0, 0);
          assert.isAbove(entry.afterTokens ?? 0, 0);
        }
        const started = compactionStarted(result.events);
        const finished = compactionFinished(result.events);
        assert.equal(started[0]!.trigger, "manual");
        assert.equal(finished[0]!.status, "completed");
        assert.deepEqual(finished[0]!.usage, usage(25, 8));
        assert.equal(finished[0]!.summary, "HANDOFF");
        assert.equal(result.events.filter((event) => event.type === "steer_cancelled").length, 1);
        assert.isFalse(steering.accept({ id: "late", text: "no" }));
      }),
  );

  it.effect(
    "runCompaction reports nothing to compact without calling the model or storing a row",
    () =>
      Effect.gen(function* () {
        for (const entries of [
          [],
          [{ role: "summary", text: "only a summary" }] as ReadonlyArray<TranscriptEntry>,
        ]) {
          const result = yield* runCompact({ entries, scripts: [] });
          assert.equal(result.outcome.status, "completed");
          assert.equal(result.fake.requests.length, 0);
          assert.equal(result.persisted.length, 0);
          const started = compactionStarted(result.events);
          const finished = compactionFinished(result.events);
          assert.equal(started.length, 1);
          assert.equal(started[0]!.trigger, "manual");
          assert.equal(finished.length, 1);
          assert.equal(finished[0]!.status, "completed");
          assert.equal(finished[0]!.summary, "Nothing to compact yet.");
        }
      }),
  );

  it.effect(
    "runCompaction returns a failed outcome on error and interrupted on interrupt without new rows",
    () =>
      Effect.gen(function* () {
        const failed = yield* runCompact({
          entries: [{ role: "user", text: "hi" }],
          scripts: [errorResponse(fakeError({ kind: "server", detail: "nope" }))],
        });
        assert.equal(failed.outcome.status, "failed");
        assert.equal(failed.outcome.error?.detail, "nope");
        assert.equal(failed.persisted.length, 0);
        assert.equal(compactionFinished(failed.events)[0]!.status, "failed");
        assert.equal(failed.outcome.entries.length, 1);

        const steering = makeTurnSteering();
        assert.isTrue(steering.accept({ id: "pending", text: "later" }));
        const started = yield* Deferred.make<void>();
        const never = yield* Deferred.make<void>();
        const interrupt = yield* Deferred.make<void>();
        const fiber = yield* runCompact({
          entries: [{ role: "user", text: "hi" }],
          steering,
          interrupt,
          scripts: [
            blockedResponse({
              started,
              finish: Deferred.await(never).pipe(
                Effect.as<ReadonlyArray<ReturnType<typeof doneEvent>>>([
                  doneEvent({ text: "never" }),
                ]),
              ),
            }),
          ],
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* Deferred.succeed(interrupt, undefined);
        const interrupted = yield* Fiber.join(fiber);
        assert.equal(interrupted.outcome.status, "interrupted");
        assert.equal(interrupted.persisted.length, 0);
        assert.equal(compactionFinished(interrupted.events)[0]!.status, "interrupted");
        assert.equal(
          interrupted.events.filter((event) => event.type === "steer_cancelled").length,
          1,
        );
        assert.isFalse(steering.accept({ id: "late", text: "no" }));
      }),
  );

  it.effect("two compactions in a row keep the first summary's facts in the next input", () =>
    Effect.gen(function* () {
      const first = yield* runCompact({
        entries: [
          { role: "user", text: "older question" },
          { role: "user", text: "newer goal" },
        ],
        scripts: [reply("FIRST-FACT: src/main.ts exports run")],
      });
      assert.equal(first.outcome.status, "completed");
      const firstStored = first.persisted[0]!;
      assert.equal(firstStored.role, "summary");
      const second = yield* runCompact({
        entries: [firstStored, { role: "user", text: "next goal" }],
        scripts: [reply("NEW-SUMMARY")],
      });
      assert.equal(second.outcome.status, "completed");
      const message = second.fake.requests[0]!.entries[0]!;
      assert.equal(message.role, "user");
      if (message.role === "user") {
        assert.include(message.text, "## Earlier summary");
        assert.include(message.text, "FIRST-FACT: src/main.ts exports run");
        assert.include(message.text, "next goal");
      }
      const secondStored = second.persisted[0]!;
      assert.equal(secondStored.role, "summary");
      if (secondStored.role === "summary") {
        assert.include(secondStored.text, "NEW-SUMMARY");
        assert.include(secondStored.text, "next goal");
      }
    }),
  );

  it.effect("passes effort and user images to the request and persists the image refs", () =>
    Effect.gen(function* () {
      const imageRef: ImageRef = {
        key: "attachment:img-1",
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 12,
      };
      const resolvedEntries: Array<ReadonlyArray<TranscriptEntry>> = [];
      const data: ImageData = { mimeType: "image/png", base64: "AAAA" };
      const result = yield* runLoop({
        effort: "high",
        userImages: [imageRef],
        resolveImages: (entries) =>
          Effect.sync(() => {
            resolvedEntries.push(entries);
            return new Map([[imageRef.key, data]]);
          }),
        scripts: [reply("done", { model: "served-model", usage: usage() })],
      });
      assert.equal(result.outcome.status, "completed");
      const request = result.fake.requests[0]!;
      assert.equal(request.effort, "high");
      assert.deepEqual(request.images?.get(imageRef.key), data);
      const userEntry = request.entries.find((entry) => entry.role === "user");
      assert.equal(userEntry?.role, "user");
      if (userEntry?.role === "user") assert.deepEqual(userEntry.images, [imageRef]);
      assert.isAtLeast(resolvedEntries.length, 1);
      const persistedUser = result.persisted.find((entry) => entry.role === "user");
      assert.equal(persistedUser?.role, "user");
      if (persistedUser?.role === "user") assert.deepEqual(persistedUser.images, [imageRef]);
    }),
  );

  it.effect("puts tool result and steer images on entries and redacts image names", () =>
    Effect.gen(function* () {
      const key = "fw_TESTKEY000000000000000000";
      const redact = (text: string) => text.split(key).join("[REDACTED]");
      const toolImage: ImageRef = {
        key: "sha256:abcdef",
        name: `render-${key}.png`,
        mimeType: "image/png",
        sizeBytes: 10,
      };
      const steerImage: ImageRef = {
        key: "attachment:steer-1",
        name: `steer-${key}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: 8,
      };
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "screenshot", description: "shot", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "read", subject: call.name },
            decision: { type: "run" },
            parallelSafe: false,
            sessionGrantKey: call.name,
            run: () => Effect.succeed({ isError: false, output: "captured", images: [toolImage] }),
          }),
      };
      const steering = makeTurnSteering();
      assert.isTrue(steering.accept({ id: "steer-1", text: "look here", images: [steerImage] }));
      const dataByKey = new Map<string, ImageData>([
        [toolImage.key, { mimeType: "image/png", base64: "BBBB" }],
        [steerImage.key, { mimeType: "image/jpeg", base64: "CCCC" }],
      ]);
      const result = yield* runLoop({
        tools,
        steering,
        redact,
        resolveImages: (entries) =>
          Effect.sync(() => {
            const map = new Map<string, ImageData>();
            for (const entry of entries) {
              if (entry.role !== "user" && entry.role !== "tool") continue;
              for (const image of entry.images ?? []) {
                const data = dataByKey.get(image.key);
                if (data !== undefined) map.set(image.key, data);
              }
            }
            return map;
          }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "screenshot", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const second = result.fake.requests[1]!;
      const toolEntry = second.entries.find((entry) => entry.role === "tool");
      assert.equal(toolEntry?.role, "tool");
      if (toolEntry?.role === "tool") {
        assert.equal(toolEntry.images?.length, 1);
        assert.equal(toolEntry.images?.[0]?.key, toolImage.key);
        assert.notInclude(toolEntry.images?.[0]?.name ?? "", key);
        assert.include(toolEntry.images?.[0]?.name ?? "", "[REDACTED]");
      }
      assert.equal(second.images?.get(toolImage.key)?.base64, "BBBB");
      const steerEntry = second.entries.find(
        (entry) => entry.role === "user" && entry.text === "look here",
      );
      assert.equal(steerEntry?.role, "user");
      if (steerEntry?.role === "user") {
        assert.equal(steerEntry.images?.length, 1);
        assert.equal(steerEntry.images?.[0]?.key, steerImage.key);
        assert.notInclude(steerEntry.images?.[0]?.name ?? "", key);
      }
      assert.equal(second.images?.get(steerImage.key)?.base64, "CCCC");
      const persistedTool = result.persisted.find((entry) => entry.role === "tool");
      assert.equal(persistedTool?.role, "tool");
      if (persistedTool?.role === "tool") {
        assert.equal(persistedTool.images?.[0]?.key, toolImage.key);
        assert.notInclude(JSON.stringify(persistedTool), key);
      }
      const persistedSteer = result.persisted.find(
        (entry) => entry.role === "user" && entry.text === "look here",
      );
      assert.equal(persistedSteer?.role, "user");
      if (persistedSteer?.role === "user") {
        assert.equal(persistedSteer.images?.[0]?.key, steerImage.key);
        assert.notInclude(JSON.stringify(persistedSteer), key);
      }
    }),
  );

  it.effect(
    "carries widened MCP ask kinds, appName and display through approval and redacts them",
    () =>
      Effect.gen(function* () {
        const key = "fw_TESTKEY000000000000000000";
        const redact = (text: string) => text.split(key).join("[REDACTED]");
        const tools: ToolRuntime = {
          definitions: () => [
            { name: "mcp__srv__run", description: "run", parameters: { type: "object" } },
          ],
          prepare: (call) =>
            Effect.succeed({
              call,
              display: {
                kind: "mcp",
                subject: `srv-${key}: run`,
                mcp: {
                  serverName: `srv-${key}`,
                  toolName: `run-${key}`,
                  title: `Title ${key}`,
                },
              },
              decision: {
                type: "ask",
                kind: "mcp-elicitation",
                prompt: `Allow ${key}?`,
                appName: `app-${key}`,
              },
              parallelSafe: false,
              sessionGrantKey: "mcp\0srv\0run",
              run: () => Effect.succeed({ isError: false, output: "ok" }),
            }),
        };
        const interrupt = yield* Deferred.make<void>();
        const steering = makeTurnSteering();
        const fake = yield* makeFakeDirectApi({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "mcp__srv__run", {})],
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const events: Array<LoopEvent> = [];
        const approvals: Array<{ readonly kind: string; readonly appName?: string }> = [];
        const persisted: Array<TranscriptEntry> = [];
        const outcome = yield* runTurn({
          model: "requested-model",
          system: "system",
          entries: [],
          userText: "hello",
          policy,
          toolContext: baseContext(redact),
          toolRuntime: tools,
          client: fake.client,
          redact,
          maxSteps: 100,
          maxOutputTokens: undefined,
          sessionGrants: new Set(),
          steering,
          interrupt,
          resolveImages: noImages,
          contextWindow: () => 128_000,
          persist: (entries) =>
            Effect.sync(() => {
              persisted.push(...entries);
            }),
          onEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          requestApproval: (request) =>
            Effect.sync(() => {
              approvals.push({
                kind: request.kind,
                ...(request.appName === undefined ? {} : { appName: request.appName }),
              });
              return { decision: "accept" as const };
            }),
        });
        assert.equal(outcome.status, "completed");
        assert.equal(approvals.length, 1);
        assert.equal(approvals[0]!.kind, "mcp-elicitation");
        assert.equal(approvals[0]!.appName, "app-[REDACTED]");
        const started = events.find(
          (event): event is Extract<LoopEvent, { type: "tool_started" }> =>
            event.type === "tool_started",
        );
        assert.equal(started?.tool.display.kind, "mcp");
        assert.equal(started?.tool.display.mcp?.serverName, "srv-[REDACTED]");
        assert.equal(started?.tool.display.mcp?.toolName, "run-[REDACTED]");
        assert.equal(started?.tool.display.mcp?.title, "Title [REDACTED]");
        const decision = started?.tool.decision;
        assert.equal(decision?.type, "ask");
        if (decision?.type === "ask") {
          assert.equal(decision.kind, "mcp-elicitation");
          assert.equal(decision.appName, "app-[REDACTED]");
        }
        assert.notInclude(JSON.stringify({ events, approvals, persisted }), key);
      }),
  );

  it.effect("replays an encrypted reasoning block unchanged on the next step", () =>
    Effect.gen(function* () {
      const encrypted = {
        type: "encrypted" as const,
        id: "rs_1",
        data: "opaque-encrypted-blob",
        text: "visible summary",
      };
      const result = yield* runLoop({
        tools: makeTool({ name: "echo" }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            reasoning: [encrypted],
            toolCalls: [toolCall("call_1", "echo", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const assistant = result.fake.requests[1]!.entries.find(
        (entry) => entry.role === "assistant",
      );
      assert.equal(assistant?.role, "assistant");
      if (assistant?.role === "assistant") {
        assert.deepEqual(assistant.reasoning, [encrypted]);
      }
      const reasoningEvent = result.events.find(
        (event): event is Extract<LoopEvent, { readonly type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.include(
        reasoningEvent?.reasoning.find((block) => block.type === "encrypted")?.text ?? "",
        "visible summary",
      );
    }),
  );

  it.effect("recovers a truncated tool call without running it and tells the model", () =>
    Effect.gen(function* () {
      const ran: Array<string> = [];
      const tools = makeTool({
        name: "write_file",
        run: () =>
          Effect.sync(() => {
            ran.push("ran");
            return { isError: false, output: "ran" };
          }),
      });
      const result = yield* runLoop({
        tools,
        scripts: [
          textTurn({
            model: "served-model",
            text: "partial",
            toolCalls: [toolCall("call_1", "write_file", { path: "a.txt" })],
            stopReason: "length",
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.deepEqual(ran, []);
      assert.equal(result.fake.requests.length, 2);
      const cutEntry = result.fake.requests[1]!.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(cutEntry?.text, "partial");
      assert.deepEqual(cutEntry?.toolCalls, []);
      assert.isUndefined(cutEntry?.reasoning);
      assert.equal(cutEntry?.cut?.reason, "output_limit");
      assert.deepEqual(cutEntry?.cut?.droppedTools, ["write_file"]);
      assert.isUndefined(result.events.find((event) => event.type === "tool_started"));
      const retries = result.events.filter(
        (event): event is Extract<LoopEvent, { type: "retry" }> => event.type === "retry",
      );
      assert.equal(retries.length, 1);
      assert.equal(retries[0]!.retry.attempt, 1);
      assert.equal(retries[0]!.retry.maxAttempts, 3);
      assert.equal(retries[0]!.retry.delayMs, 0);
      assert.equal(retries[0]!.retry.error.kind, "protocol");
      assert.isTrue(retries[0]!.retry.error.retryable);
      assert.equal(
        retries[0]!.retry.error.detail,
        "The reply reached the output limit: the call to write_file did not run",
      );
      const stepCompleted = result.events.filter(
        (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.equal(stepCompleted[0]!.status, "completed");
    }),
  );

  it.effect(
    "lowers reasoning after a reasoning-heavy cut and keeps it for the rest of the turn",
    () =>
      Effect.gen(function* () {
        const result = yield* runLoop({
          tools: makeTool({ name: "echo" }),
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              reasoning: heavyReasoning,
              stopReason: "length",
              usage: usage(100, 20, 0, 15),
            }),
            textTurn({
              model: "served-model",
              text: "",
              reasoning: heavyReasoning,
              stopReason: "length",
              usage: usage(100, 20, 0, 15),
            }),
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_1", "echo", {})],
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 4);
        assert.isUndefined(result.fake.requests[0]!.reasoningLimit);
        assert.equal(result.fake.requests[1]!.reasoningLimit, "low");
        assert.equal(result.fake.requests[2]!.reasoningLimit, "off");
        assert.equal(result.fake.requests[3]!.reasoningLimit, "off");
      }),
  );

  it.effect("stops at once when a reasoning-heavy cut repeats with reasoning off", () =>
    Effect.gen(function* () {
      const result = yield* runLoop({
        effort: "low",
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            reasoning: heavyReasoning,
            stopReason: "length",
            usage: usage(100, 20, 0, 15),
          }),
          textTurn({
            model: "served-model",
            text: "",
            reasoning: heavyReasoning,
            stopReason: "length",
            usage: usage(100, 20, 0, 15),
          }),
          reply("should not run", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "failed");
      assert.equal(result.fake.requests.length, 2);
      assert.equal(result.fake.requests[1]!.reasoningLimit, "off");
      assert.equal(
        result.outcome.error?.detail,
        'The reply reached the endpoint\'s output limit after 20 tokens. The model used the whole reply for reasoning. KCode continued it once without success. Send "Continue" to go on with less reasoning, or lower Reasoning for this model.',
      );
    }),
  );

  it.effect(
    "fails after three recoveries with cap and usage, then Continue starts with low reasoning",
    () =>
      Effect.gen(function* () {
        const cutTurn = () =>
          textTurn({
            model: "served-model",
            text: "partial",
            reasoning: heavyReasoning,
            stopReason: "length",
            usage: usage(100, 20_000, 0, 15_000),
          });
        const result = yield* runLoop({
          maxOutputTokens: 32_000,
          scripts: [cutTurn(), cutTurn(), cutTurn(), cutTurn()],
        });
        assert.equal(result.outcome.status, "failed");
        assert.equal(result.fake.requests.length, 4);
        assert.equal(
          result.outcome.error?.detail,
          'The reply reached the output limit of 32,000 tokens. It used 20,000. KCode continued it 3 times without success. Send "Continue" to go on with less reasoning, or lower Reasoning for this model.',
        );
        const continued = yield* runLoop({
          maxOutputTokens: 32_000,
          entries: result.outcome.entries,
          userText: "Continue",
          scripts: [reply("done", { model: "served-model", usage: usage() })],
        });
        assert.equal(continued.outcome.status, "completed");
        assert.equal(continued.fake.requests.length, 1);
        assert.equal(continued.fake.requests[0]!.reasoningLimit, "low");
      }),
  );

  it.effect("keeps partial text on a text cut and resumes", () =>
    Effect.gen(function* () {
      const result = yield* runLoop({
        scripts: [
          textTurn({
            model: "served-model",
            text: "partial answer",
            stopReason: "length",
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const cutEntry = result.fake.requests[1]!.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(cutEntry?.text, "partial answer");
      assert.deepEqual(cutEntry?.toolCalls, []);
      assert.equal(cutEntry?.cut?.reason, "output_limit");
      assert.isUndefined(cutEntry?.reasoning);
    }),
  );

  it.effect("recovers an empty reply and fails after four empty replies in a row", () =>
    Effect.gen(function* () {
      const recovered = yield* runLoop({
        scripts: [
          textTurn({ model: "served-model", text: "   ", usage: usage() }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(recovered.outcome.status, "completed");
      assert.equal(recovered.fake.requests.length, 2);
      const cutEntry = recovered.fake.requests[1]!.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(cutEntry?.cut?.reason, "empty_reply");
      assert.equal(cutEntry?.text, "");

      const failed = yield* runLoop({
        scripts: Array.from({ length: 4 }, () =>
          textTurn({ model: "served-model", text: "", usage: usage() }),
        ),
      });
      assert.equal(failed.outcome.status, "failed");
      assert.equal(failed.fake.requests.length, 4);
      assert.equal(
        failed.outcome.error?.detail,
        'The model returned an empty reply 4 times in a row. Send "Continue" to try again.',
      );
    }),
  );

  it.effect("fails a cut at the last allowed step without another request", () =>
    Effect.gen(function* () {
      const result = yield* runLoop({
        maxSteps: 2,
        tools: makeTool({ name: "echo" }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "echo", {})],
            usage: usage(),
          }),
          textTurn({
            model: "served-model",
            text: "partial",
            stopReason: "length",
            usage: usage(),
          }),
        ],
      });
      assert.equal(result.outcome.status, "failed");
      assert.equal(result.fake.requests.length, 2);
      assert.include(result.outcome.error?.detail ?? "", "reached the endpoint's output limit");
      assert.notInclude(result.outcome.error?.detail ?? "", "This turn reached its limit");
    }),
  );

  it.effect("ends interrupted with the cut persisted when interrupted during cut handling", () =>
    Effect.gen(function* () {
      const interrupt = yield* Deferred.make<void>();
      const result = yield* runLoop({
        interrupt,
        scripts: [
          textTurn({
            model: "served-model",
            text: "partial",
            stopReason: "length",
            usage: usage(),
          }),
        ],
        onPersist: (entries) =>
          entries.some((entry) => entry.role === "assistant" && entry.cut !== undefined)
            ? Deferred.succeed(interrupt, undefined).pipe(Effect.asVoid)
            : Effect.void,
      });
      assert.equal(result.outcome.status, "interrupted");
      assert.equal(result.fake.requests.length, 1);
      const cutEntry = result.outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(cutEntry?.cut?.reason, "output_limit");
      assert.equal(cutEntry?.text, "partial");
      const completed = result.events.find(
        (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
          event.type === "step_completed",
      );
      assert.equal(completed?.status, "interrupted");
    }),
  );

  it.effect("delivers a steer waiting during a cut after the cut entry", () =>
    Effect.gen(function* () {
      const steering = makeTurnSteering();
      assert.isTrue(steering.accept({ id: "steer-1", text: "focus" }));
      const result = yield* runLoop({
        steering,
        scripts: [
          textTurn({
            model: "served-model",
            text: "partial",
            stopReason: "length",
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const entries = result.fake.requests[1]!.entries;
      assert.deepEqual(
        entries.map((entry) => entry.role),
        ["user", "assistant", "user"],
      );
      const assistantEntry = entries[1];
      assert.equal(
        assistantEntry?.role === "assistant" ? assistantEntry.cut?.reason : undefined,
        "output_limit",
      );
      assert.equal(entries[2]?.role === "user" ? entries[2].text : "", "focus");
      assert.isTrue(
        result.events.some((event) => event.type === "steer_consumed" && event.id === "steer-1"),
      );
    }),
  );

  it.effect("caps recoveries at 8 per turn even with progress in between", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeScript> = [];
      for (let index = 0; index < 8; index += 1) {
        scripts.push(
          textTurn({
            model: "served-model",
            text: "partial",
            stopReason: "length",
            usage: usage(),
          }),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall(`call_${index}`, "echo", {})],
            usage: usage(),
          }),
        );
      }
      scripts.push(
        textTurn({
          model: "served-model",
          text: "partial",
          stopReason: "length",
          usage: usage(),
        }),
      );
      const result = yield* runLoop({ scripts });
      assert.equal(result.outcome.status, "failed");
      assert.equal(result.fake.requests.length, 17);
      assert.equal(result.events.filter((event) => event.type === "retry").length, 8);
      assert.include(result.outcome.error?.detail ?? "", "reached the endpoint's output limit");
    }),
  );

  it.effect("restart resets partial text and reasoning and forgets an earlier done event", () =>
    Effect.gen(function* () {
      const restartScript: FakeScript = () =>
        Stream.fromIterable([
          { type: "model", model: "served-model" },
          { type: "text", delta: "void partial" },
          { type: "reasoning", delta: "void reasoning" },
          doneEvent({ text: "void early done", usage: usage() }),
          { type: "restart" },
          { type: "text", delta: "final answer" },
          doneEvent({ text: "final answer", usage: usage() }),
        ]);
      const result = yield* runLoop({ scripts: [restartScript] });
      assert.equal(result.outcome.status, "completed");
      assert.deepEqual(
        result.events
          .filter(
            (event): event is Extract<LoopEvent, { type: "text" | "reasoning" }> =>
              event.type === "text" || event.type === "reasoning",
          )
          .map((event) => [event.type, event.text]),
        [
          ["text", "void partial"],
          ["reasoning", "void reasoning"],
          ["text", ""],
          ["reasoning", ""],
          ["text", "final answer"],
        ],
      );
      const assistant = result.outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistant?.text, "final answer");
      assert.isUndefined(assistant?.cut);
    }),
  );

  it.effect("persists partial output with a connection cut when the stream fails", () =>
    Effect.gen(function* () {
      const failed = yield* runLoop({
        scripts: [
          () =>
            Stream.concat(
              Stream.fromIterable([
                { type: "model", model: "served-model" } as const,
                { type: "text", delta: "partial text" } as const,
              ]),
              Stream.fail(fakeError({ kind: "network", detail: "connection lost" })),
            ),
        ],
      });
      assert.equal(failed.outcome.status, "failed");
      assert.equal(failed.outcome.error?.detail, "connection lost");
      const assistant = failed.persisted.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(assistant?.text, "partial text");
      assert.deepEqual(assistant?.toolCalls, []);
      assert.deepEqual(assistant?.cut, {
        reason: "connection",
        droppedTools: [],
        reasoningHeavy: false,
      });
      assert.isUndefined(assistant?.reasoning);

      const ended = yield* runLoop({
        scripts: [
          () =>
            Stream.fromIterable([
              { type: "model", model: "served-model" } as const,
              { type: "text", delta: "cut short" } as const,
            ]),
        ],
      });
      assert.equal(ended.outcome.status, "failed");
      const endedAssistant = ended.persisted.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(endedAssistant?.text, "cut short");
      assert.equal(endedAssistant?.cut?.reason, "connection");

      const reasoningOnly = yield* runLoop({
        scripts: [
          () =>
            Stream.concat(
              Stream.fromIterable([
                { type: "model", model: "served-model" } as const,
                { type: "reasoning", delta: "thinking only" } as const,
              ]),
              Stream.fail(fakeError({ kind: "network", detail: "connection lost" })),
            ),
        ],
      });
      assert.equal(reasoningOnly.outcome.status, "failed");
      const reasoningAssistant = reasoningOnly.persisted.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(reasoningAssistant?.text, "");
      assert.deepEqual(reasoningAssistant?.toolCalls, []);
      assert.equal(reasoningAssistant?.cut?.reason, "connection");
      const continued = yield* runLoop({
        entries: reasoningOnly.outcome.entries,
        userText: "Continue",
        scripts: [reply("done", { model: "served-model", usage: usage() })],
      });
      assert.equal(continued.outcome.status, "completed");
      assert.deepEqual(
        continued.fake.requests[0]!.entries.map((entry) => entry.role),
        ["user", "assistant", "user"],
      );
      const continuedAssistant = continued.fake.requests[0]!.entries[1];
      assert.equal(
        continuedAssistant?.role === "assistant" ? continuedAssistant.cut?.reason : undefined,
        "connection",
      );

      const restarted = yield* runLoop({
        scripts: [
          () =>
            Stream.concat(
              Stream.fromIterable([
                { type: "model", model: "served-model" } as const,
                { type: "text", delta: "void partial" } as const,
                { type: "restart" } as const,
              ]),
              Stream.fail(fakeError({ kind: "network", detail: "connection lost" })),
            ),
        ],
      });
      const restartedAssistant = restarted.persisted.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant",
      );
      assert.equal(restartedAssistant?.text, "");
      assert.equal(restartedAssistant?.cut?.reason, "connection");

      const refused = yield* runLoop({
        scripts: [errorResponse(fakeError({ kind: "network", detail: "connection refused" }))],
      });
      assert.equal(refused.outcome.status, "failed");
      assert.deepEqual(
        refused.persisted.map((entry) => entry.role),
        ["user"],
      );
    }),
  );

  it.effect("returns invalid arguments as a failed tool result without the denied prefix", () =>
    Effect.gen(function* () {
      const reason = 'Expected an object for "path".';
      const result = yield* runLoop({
        tools: makeTool({
          name: "write_file",
          decision: { type: "deny", reason, invalidArguments: true },
        }),
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "write_file", "not json")],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      const results = toolEntries(result.outcome.entries);
      assert.equal(results.length, 1);
      assert.isTrue(results[0]!.isError);
      assert.equal(results[0]!.output, reason);
      assert.notInclude(results[0]!.output, "Denied:");
      const finished = result.events.find(
        (event): event is Extract<LoopEvent, { type: "tool_finished" }> =>
          event.type === "tool_finished",
      );
      assert.equal(finished?.status, "failed");
      const secondEntry = result.fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.equal(secondEntry?.role === "tool" ? secondEntry.output : "", reason);
    }),
  );

  it.effect("nudges at 15, 20 and 25 lookup steps and keeps notices out of persisted history", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 26; step += 1) {
        scripts.push(lookupStep(`call_${step}`, `file-${step}.ts`));
      }
      scripts.push(reply("done", { model: "served-model", usage: usage() }));
      const result = yield* runLoop({
        maxSteps: 100,
        tools: readFileTool(),
        scripts,
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 27);
      for (let index = 0; index <= 14; index += 1) {
        assert.notInclude(requestText(result.fake.requests[index]), "[KCode notice");
      }
      assert.include(
        requestText(result.fake.requests[15]),
        "You have used 15 steps in a row on looking things up",
      );
      for (let index = 16; index <= 19; index += 1) {
        assert.notInclude(requestText(result.fake.requests[index]), "[KCode notice");
      }
      assert.include(
        requestText(result.fake.requests[20]),
        "You have now used 20 steps in a row on looking things up, and no file has been changed with the file tools.",
      );
      for (let index = 21; index <= 24; index += 1) {
        assert.notInclude(requestText(result.fake.requests[index]), "[KCode notice");
      }
      assert.include(
        requestText(result.fake.requests[25]),
        "You have now used 25 steps in a row on looking things up, and no file has been changed with the file tools.",
      );
      assert.include(requestText(result.fake.requests[25]), "Stop looking things up.");
      assert.notInclude(requestText(result.fake.requests[26]), "[KCode notice");
      assert.notInclude(JSON.stringify(result.persisted), "[KCode notice");
      assert.notInclude(JSON.stringify(result.outcome.entries), "[KCode notice");
    }),
  );

  it.effect("a successful file change resets pacing and switches to the edited wording", () =>
    Effect.gen(function* () {
      const tools: ToolRuntime = {
        definitions: () => [
          { name: "read_file", description: "read", parameters: { type: "object" } },
          { name: "edit_file", description: "edit", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display:
              call.name === "edit_file"
                ? { kind: "file_change" as const, subject: "a.ts" }
                : { kind: "read" as const, subject: "a.ts" },
            decision: { type: "run" as const },
            parallelSafe: false,
            sessionGrantKey: call.name,
            run: () => Effect.succeed({ isError: false, output: `ran ${call.name}` }),
          }),
      };
      const scripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 10; step += 1) {
        scripts.push(lookupStep(`call_${step}`, `file-${step}.ts`));
      }
      scripts.push(
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall("call_edit", "edit_file", { path: "a.ts" })],
          usage: usage(),
        }),
      );
      for (let step = 12; step <= 26; step += 1) {
        scripts.push(lookupStep(`call_${step}`, `file-${step}.ts`));
      }
      scripts.push(reply("done", { model: "served-model", usage: usage() }));
      const result = yield* runLoop({ maxSteps: 100, tools, scripts });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 27);
      assert.notInclude(requestText(result.fake.requests[15]), "[KCode notice");
      assert.include(
        requestText(result.fake.requests[26]),
        "You have used 15 steps since your last file change.",
      );
      assert.include(requestText(result.fake.requests[26]), "If not, make the next change now.");
      assert.notInclude(JSON.stringify(result.persisted), "[KCode notice");
      assert.notInclude(JSON.stringify(result.outcome.entries), "[KCode notice");
    }),
  );

  it.effect("keeps a notice in request entries after an overflow compaction in the same step", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 15; step += 1) {
        scripts.push(lookupStep(`call_${step}`, `file-${step}.ts`));
      }
      scripts.push(
        errorResponse(fakeError({ kind: "context_overflow", detail: "too big", status: 400 })),
      );
      scripts.push(reply("HANDOFF", { usage: usage(30, 10) }));
      scripts.push(reply("done", { model: "served-model", usage: usage() }));
      const result = yield* runLoop({
        maxSteps: 100,
        contextWindow: () => 100_000,
        tools: readFileTool(),
        scripts,
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 18);
      const initial = result.fake.requests[15]!;
      assert.include(requestText(initial), "You have used 15 steps in a row on looking things up");
      const retried = result.fake.requests[17]!;
      assert.deepEqual(
        retried.entries.map((entry) => entry.role),
        ["summary"],
      );
      assert.include(requestText(retried), "You have used 15 steps in a row on looking things up");
      assert.notInclude(requestText(retried), "No tools can run now");
      assert.notInclude(JSON.stringify(result.persisted), "[KCode notice");
      assert.notInclude(JSON.stringify(result.outcome.entries), "[KCode notice");
      assert.equal(compactionFinished(result.events)[0]!.status, "completed");
    }),
  );

  it.effect("finds an A/B/A/B repeated-call loop", () =>
    Effect.gen(function* () {
      const a = (id: string) =>
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall(id, "read_file", { path: "a.ts" })],
          usage: usage(),
        });
      const b = (id: string) =>
        textTurn({
          model: "served-model",
          text: "",
          toolCalls: [toolCall(id, "read_file", { path: "b.ts" })],
          usage: usage(),
        });
      const result = yield* runLoop({
        maxSteps: 100,
        tools: readFileTool(),
        scripts: [
          a("call_1"),
          b("call_2"),
          a("call_3"),
          b("call_4"),
          a("call_5"),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 6);
      for (let index = 0; index <= 4; index += 1) {
        assert.notInclude(requestText(result.fake.requests[index]), "[KCode notice");
      }
      const notice = requestText(result.fake.requests[5]);
      assert.include(notice, "has given the same result 3 times");
      assert.include(notice, "change the approach");
      assert.include(notice, "wait inside one command");
    }),
  );

  it.effect("ends a stuck closing step as completed with text and drops leftover tool calls", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 10; step += 1) scripts.push(lookupStep(`call_${step}`, "same.ts"));
      scripts.push(
        textTurn({
          model: "served-model",
          text: "final answer",
          toolCalls: [toolCall("call_dropped", "read_file", { path: "dropped.ts" })],
          usage: usage(),
        }),
      );
      const result = yield* runLoop({ maxSteps: 100, tools: readFileTool(), scripts });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 11);
      const closing = result.fake.requests[10]!;
      assert.equal(closing.toolChoice, "none");
      assert.deepEqual(
        closing.tools.map((tool) => tool.name),
        ["read_file"],
      );
      assert.equal(closing.reasoningLimit, "low");
      assert.include(requestText(closing), "No tools can run now");
      assert.include(requestText(closing), "same call kept giving the same result");
      const lastAssistant = result.outcome.entries
        .filter(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        )
        .at(-1)!;
      assert.equal(lastAssistant.text, "final answer");
      assert.deepEqual(lastAssistant.toolCalls, []);
      assert.notInclude(JSON.stringify(result.outcome.entries), "call_dropped");
      assert.notInclude(JSON.stringify(result.persisted), "call_dropped");
      assert.isFalse(
        result.events.some(
          (event) => event.type === "tool_started" && event.tool.call.id === "call_dropped",
        ),
      );
    }),
  );

  it.effect("shows wrap-up notices before the closing step when the limit is 12", () =>
    Effect.gen(function* () {
      const scripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 11; step += 1) {
        scripts.push(lookupStep(`call_${step}`, `file-${step}.ts`));
      }
      scripts.push(reply("final answer", { model: "served-model", usage: usage() }));
      const result = yield* runLoop({ maxSteps: 12, tools: readFileTool(), scripts });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 12);
      for (let index = 0; index <= 8; index += 1) {
        assert.notInclude(requestText(result.fake.requests[index]), "[KCode notice");
      }
      const threeLeft = requestText(result.fake.requests[9]);
      assert.include(threeLeft, "3 steps left in this turn");
      assert.include(threeLeft, "Finish the most important remaining work now");
      assert.include(threeLeft, "The last step is only for the final answer");
      const twoLeft = requestText(result.fake.requests[10]);
      assert.include(twoLeft, "2 steps left in this turn");
      const closing = result.fake.requests[11]!;
      assert.equal(closing.toolChoice, "none");
      assert.deepEqual(
        closing.tools.map((tool) => tool.name),
        ["read_file"],
      );
      assert.equal(closing.reasoningLimit, "low");
      assert.include(requestText(closing), "reached its limit of 12 steps");
      assert.include(requestText(closing), "No tools can run now");
      assert.notInclude(JSON.stringify(result.persisted), "[KCode notice");
      assert.notInclude(JSON.stringify(result.outcome.entries), "[KCode notice");
    }),
  );

  it.effect("fails a closing step without text clearly for the step limit and for stuck", () =>
    Effect.gen(function* () {
      const limitTools = readFileTool();
      const limited = yield* runLoop({
        maxSteps: 2,
        tools: limitTools,
        scripts: [
          lookupStep("call_1", "a.ts"),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_dropped", "read_file", { path: "dropped.ts" })],
            usage: usage(),
          }),
        ],
      });
      assert.equal(limited.outcome.status, "failed");
      assert.equal(
        limited.outcome.error?.detail,
        "This turn reached its limit of 2 steps. Send a message to continue.",
      );
      assert.equal(limited.fake.requests.length, 2);
      assert.equal(limited.fake.requests[1]!.toolChoice, "none");
      assert.notInclude(JSON.stringify(limited.persisted), "call_dropped");
      assert.notInclude(JSON.stringify(limited.outcome.entries), "call_dropped");

      const stuckScripts: Array<FakeResponse> = [];
      for (let step = 1; step <= 10; step += 1) {
        stuckScripts.push(lookupStep(`call_${step}`, "same.ts"));
      }
      stuckScripts.push(textTurn({ model: "served-model", text: "", usage: usage() }));
      const stuck = yield* runLoop({
        maxSteps: 100,
        tools: readFileTool(),
        scripts: stuckScripts,
      });
      assert.equal(stuck.outcome.status, "failed");
      assert.equal(
        stuck.outcome.error?.detail,
        "KCode stopped the turn because the same call kept giving the same result. Send a message to continue.",
      );
      assert.equal(stuck.fake.requests.length, 11);
      assert.equal(stuck.fake.requests[10]!.toolChoice, "none");
      assert.notInclude(stuck.outcome.error?.detail ?? "", "empty reply");
    }),
  );

  it.effect("marks a content-filtered closing step as failed", () =>
    Effect.gen(function* () {
      const result = yield* runLoop({
        maxSteps: 2,
        tools: readFileTool(),
        scripts: [
          lookupStep("call_1", "a.ts"),
          textTurn({
            model: "served-model",
            text: "partial answer",
            stopReason: "content_filter",
            usage: usage(),
          }),
        ],
      });
      assert.equal(result.outcome.status, "failed");
      assert.include(result.outcome.error?.detail ?? "", "content filter");
      const completed = result.events.find(
        (event): event is Extract<LoopEvent, { type: "step_completed" }> =>
          event.type === "step_completed" && event.step === 2,
      );
      assert.equal(completed?.status, "failed");
    }),
  );

  it.effect("a waiting steer in a stuck closing resets pacing and continues the turn", () =>
    Effect.gen(function* () {
      const steering = makeTurnSteering();
      const scripts: Array<FakeScript> = [];
      for (let step = 1; step <= 10; step += 1) scripts.push(lookupStep(`call_${step}`, "same.ts"));
      scripts.push(() => {
        steering.accept({ id: "steer-1", text: "change direction" });
        return Stream.fromIterable<WireEvent>([
          { type: "model", model: "served-model" },
          doneEvent({ text: "", usage: usage() }),
        ]);
      });
      scripts.push(reply("done", { model: "served-model", usage: usage() }));
      const result = yield* runLoop({ maxSteps: 100, tools: readFileTool(), steering, scripts });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 12);
      const closing = result.fake.requests[10]!;
      assert.equal(closing.toolChoice, "none");
      const continued = result.fake.requests[11]!;
      assert.isUndefined(continued.toolChoice);
      assert.include(requestText(continued), "change direction");
      assert.notInclude(requestText(continued), "No tools can run now");
      assert.include(JSON.stringify(result.persisted), "change direction");
      assert.isTrue(
        result.events.some((event) => event.type === "steer_consumed" && event.id === "steer-1"),
      );
    }),
  );

  it.effect("aborts a stream whose reasoning runs on and recovers with low reasoning", () =>
    Effect.gen(function* () {
      const aborted = yield* Deferred.make<void>();
      const runaway: FakeScript = () =>
        Stream.concat(
          Stream.fromIterable<WireEvent>([
            { type: "model", model: "served-model" },
            { type: "reasoning", delta: "r".repeat(60_000) },
          ]),
          Stream.never,
        ).pipe(Stream.ensuring(Deferred.succeed(aborted, undefined).pipe(Effect.asVoid)));
      const result = yield* runLoop({
        scripts: [runaway, reply("done", { model: "served-model", usage: usage() })],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      assert.isUndefined(result.fake.requests[0]!.reasoningLimit);
      assert.equal(result.fake.requests[1]!.reasoningLimit, "low");
      assert.isTrue(yield* Deferred.isDone(aborted));
      const cutEntry = result.outcome.entries.find(
        (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
          entry.role === "assistant" && entry.cut !== undefined,
      );
      assert.equal(cutEntry?.cut?.reason, "output_limit");
      assert.equal(cutEntry?.cut?.stoppedEarly, true);
      assert.isTrue(cutEntry?.cut?.reasoningHeavy);
      const retry = result.events.find(
        (event): event is Extract<LoopEvent, { type: "retry" }> => event.type === "retry",
      );
      assert.include(retry?.retry.error.detail ?? "", "reasoning for too long");
      const answer = result.outcome.entries
        .filter(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant" && entry.cut === undefined,
        )
        .at(-1);
      assert.equal(answer?.text, "done");
    }),
  );

  it.effect.each([{ effort: "none" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }])(
    "keeps the reasoning guard off when effort is $effort",
    ({ effort }) =>
      Effect.gen(function* () {
        const runawayThenAnswer: FakeScript = () =>
          Stream.fromIterable<WireEvent>([
            { type: "model", model: "served-model" },
            { type: "reasoning", delta: "r".repeat(60_000) },
            { type: "text", delta: "answer" },
            doneEvent({ text: "answer", usage: usage() }),
          ]);
        const result = yield* runLoop({ effort, scripts: [runawayThenAnswer] });
        assert.equal(result.outcome.status, "completed");
        assert.equal(result.fake.requests.length, 1);
        const assistant = result.outcome.entries.find(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        );
        assert.equal(assistant?.text, "answer");
        assert.isUndefined(assistant?.cut);
      }),
  );

  it.effect("keeps the reasoning guard off on the closing step", () =>
    Effect.gen(function* () {
      const runawayThenAnswer: FakeScript = () =>
        Stream.fromIterable<WireEvent>([
          { type: "model", model: "served-model" },
          { type: "reasoning", delta: "r".repeat(60_000) },
          { type: "text", delta: "final answer" },
          doneEvent({ text: "final answer", usage: usage() }),
        ]);
      const result = yield* runLoop({
        maxSteps: 2,
        tools: readFileTool(),
        scripts: [lookupStep("call_1", "a.ts"), runawayThenAnswer],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 2);
      assert.equal(result.fake.requests[1]!.toolChoice, "none");
      const answer = result.outcome.entries
        .filter(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        )
        .at(-1);
      assert.equal(answer?.text, "final answer");
      assert.isUndefined(answer?.cut);
    }),
  );

  it.effect("keeps the reasoning guard off when reasoningLimit is off", () =>
    Effect.gen(function* () {
      const heavyCut = (): FakeScript => () =>
        Stream.fromIterable<WireEvent>([
          { type: "model", model: "served-model" },
          doneEvent({
            text: "partial",
            reasoning: heavyReasoning,
            stopReason: "length",
            usage: usage(100, 20, 0, 15),
          }),
        ]);
      const runawayThenAnswer: FakeScript = () =>
        Stream.fromIterable<WireEvent>([
          { type: "model", model: "served-model" },
          { type: "reasoning", delta: "r".repeat(60_000) },
          { type: "text", delta: "answer" },
          doneEvent({ text: "answer", usage: usage() }),
        ]);
      const result = yield* runLoop({
        scripts: [heavyCut(), heavyCut(), runawayThenAnswer],
      });
      assert.equal(result.outcome.status, "completed");
      assert.equal(result.fake.requests.length, 3);
      assert.isUndefined(result.fake.requests[0]!.reasoningLimit);
      assert.equal(result.fake.requests[1]!.reasoningLimit, "low");
      assert.equal(result.fake.requests[2]!.reasoningLimit, "off");
      const assistant = result.outcome.entries
        .filter(
          (entry): entry is Extract<TranscriptEntry, { role: "assistant" }> =>
            entry.role === "assistant",
        )
        .at(-1);
      assert.equal(assistant?.text, "answer");
      assert.isUndefined(assistant?.cut);
    }),
  );
});
