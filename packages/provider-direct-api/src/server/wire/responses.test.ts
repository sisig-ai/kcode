import { assert, describe, it } from "@effect/vitest";
import { buildResponsesRequest, createResponsesDecoder } from "./responses.ts";
import type { ModelRequest, TranscriptEntry, WireEvent } from "../types.ts";

const baseRequest: ModelRequest = {
  model: "auto",
  system: "You are helpful.",
  entries: [{ role: "user", text: "hi" }],
  currentTurnStart: 0,
  tools: [],
  maxOutputTokens: undefined,
};

const doneOf = (events: ReadonlyArray<WireEvent>) => {
  const done = events.find(
    (event): event is Extract<WireEvent, { readonly type: "done" }> => event.type === "done",
  );
  assert.isDefined(done, "expected a done event");
  return done;
};

describe("buildResponsesRequest", () => {
  it("builds a text request with store false and the full view", () => {
    assert.deepEqual(buildResponsesRequest(baseRequest), {
      model: "auto",
      instructions: "You are helpful.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
    });
  });

  it("builds images, tool images, summary, effort, encrypted reasoning and tools", () => {
    const image = { mimeType: "image/png", base64: "aGk=" };
    const request: ModelRequest = {
      ...baseRequest,
      currentTurnStart: 1,
      effort: "high",
      maxOutputTokens: 4096,
      images: new Map([["attachment:a", image]]),
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      entries: [
        { role: "summary", text: "Earlier work." },
        {
          role: "user",
          text: "look",
          images: [
            { key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 },
            { key: "attachment:b", name: "b.png", mimeType: "image/png", sizeBytes: 8 },
          ],
        },
        {
          role: "assistant",
          text: "old answer",
          reasoning: [
            { type: "thinking", text: "plain thought" },
            { type: "encrypted", id: "rs_old", data: "oldenc", text: "old summary" },
          ],
          toolCalls: [],
        },
        { role: "user", text: "next" },
        {
          role: "assistant",
          text: "",
          reasoning: [
            { type: "thinking", text: "ignored" },
            { type: "encrypted", id: "rs_1", data: "enc1", text: "" },
          ],
          toolCalls: [{ id: "call_1", name: "read_file", arguments: '{"path":"a"}' }],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "read_file",
          output: "ok",
          isError: false,
          images: [
            { key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 },
            { key: "attachment:c", name: "c.png", mimeType: "image/png", sizeBytes: 8 },
          ],
        },
      ],
    };
    assert.deepEqual(buildResponsesRequest(request), {
      model: "auto",
      instructions: "You are helpful.",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Earlier work." },
            { type: "input_text", text: "look\n[Image b.png is not available to this model.]" },
            { type: "input_image", image_url: "data:image/png;base64,aGk=" },
          ],
        },
        {
          type: "reasoning",
          id: "rs_old",
          encrypted_content: "oldenc",
          summary: [{ type: "summary_text", text: "old summary" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "old answer" }],
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
        { type: "reasoning", id: "rs_1", encrypted_content: "enc1", summary: [] },
        { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a"}' },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "ok\n[Image c.png is not available to this model.]",
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }],
        },
      ],
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: [
        {
          type: "function",
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      max_output_tokens: 4096,
      reasoning: { effort: "high", summary: "auto" },
    });
  });

  it("omits include and replayed encrypted reasoning when reasoning is disabled", () => {
    const request: ModelRequest = {
      ...baseRequest,
      entries: [
        {
          role: "assistant",
          text: "answer",
          reasoning: [{ type: "encrypted", id: "rs_1", data: "enc", text: "summary" }],
          toolCalls: [],
        },
      ],
    };
    const body = buildResponsesRequest(request, { includeReasoning: false });
    assert.isUndefined(body.include);
    assert.deepEqual(body.input, [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
    ]);
  });

  it("sends every effort level with summary auto", () => {
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
      const body = buildResponsesRequest({ ...baseRequest, effort });
      assert.deepEqual(body.reasoning, { effort, summary: "auto" });
    }
  });

  it("keeps reasoning-only assistant turns, notices cuts, and repairs malformed arguments", () => {
    const history = buildResponsesRequest({
      ...baseRequest,
      currentTurnStart: 2,
      entries: [
        { role: "user", text: "A" },
        {
          role: "assistant",
          text: "",
          reasoning: [{ type: "thinking", text: "old thought" }],
          toolCalls: [],
        },
        { role: "user", text: "B" },
      ],
    });
    const historyInput = history.input as Array<Record<string, unknown>>;
    assert.equal(historyInput.length, 3);
    assert.deepEqual(
      historyInput.map((item) => item.role),
      ["user", "assistant", "user"],
    );
    const placeholder = historyInput[1]?.content as Array<{ text?: unknown }>;
    const placeholderText = placeholder[0]?.text;
    assert.isTrue(typeof placeholderText === "string" && placeholderText.trim().length > 0);

    const cut = buildResponsesRequest({
      ...baseRequest,
      currentTurnStart: 0,
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "partial",
          reasoning: [
            { type: "encrypted", id: "rs_cut", data: "secret_enc", text: "secret summary" },
          ],
          toolCalls: [],
          cut: { reason: "output_limit", droppedTools: ["write_file"], reasoningHeavy: false },
        },
      ],
    });
    const cutInput = cut.input as Array<Record<string, unknown>>;
    assert.equal(cutInput.length, 3);
    assert.deepEqual(cutInput[1], {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "partial" }],
    });
    assert.equal(cutInput[2]?.role, "user");
    assert.include(JSON.stringify(cutInput[2]), "write_file");
    assert.notInclude(JSON.stringify(cutInput), "secret_enc");
    assert.notInclude(JSON.stringify(cutInput), "secret summary");

    const malformed = buildResponsesRequest({
      ...baseRequest,
      entries: [
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "c1", name: "read", arguments: "{bad" }],
        },
      ],
    });
    const malformedInput = malformed.input as Array<Record<string, unknown>>;
    assert.equal(malformedInput[0]?.type, "function_call");
    const parsed: unknown = JSON.parse(String(malformedInput[0]?.arguments));
    assert.deepEqual(parsed, { _invalid_arguments: "{bad" });
  });

  it("merges consecutive plain user and assistant messages", () => {
    const body = buildResponsesRequest({
      ...baseRequest,
      entries: [
        { role: "user", text: "one" },
        { role: "summary", text: "two" },
        { role: "assistant", text: "a", toolCalls: [] },
        { role: "assistant", text: "b", toolCalls: [] },
        {
          role: "assistant",
          text: "c",
          toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
        },
      ],
    });
    assert.deepEqual(body.input, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "one\n\ntwo" }] },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "a\n\nb\n\nc" }],
      },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
    ]);
  });

  const imageRef = {
    key: "attachment:a",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 8,
  };
  const histories: ReadonlyArray<{
    readonly name: string;
    readonly entries: ReadonlyArray<TranscriptEntry>;
  }> = [
    {
      name: "cut + user",
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "partial",
          toolCalls: [],
          cut: { reason: "output_limit", droppedTools: [], reasoningHeavy: false },
        },
        { role: "user", text: "next" },
      ],
    },
    {
      name: "cut + cut",
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "",
          toolCalls: [],
          cut: { reason: "output_limit", droppedTools: [], reasoningHeavy: false },
        },
        {
          role: "assistant",
          text: "partial",
          toolCalls: [],
          cut: { reason: "connection", droppedTools: [], reasoningHeavy: false },
        },
      ],
    },
    {
      name: "summary + user",
      entries: [
        { role: "summary", text: "Earlier work." },
        { role: "user", text: "now" },
      ],
    },
    {
      name: "tool images + steer",
      entries: [
        { role: "user", text: "start" },
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
        },
        {
          role: "tool",
          toolCallId: "c1",
          toolName: "read_file",
          output: "ok",
          isError: false,
          images: [imageRef],
        },
        { role: "user", text: "steer" },
      ],
    },
    {
      name: "interrupted partial + user",
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "partial",
          toolCalls: [],
          cut: { reason: "connection", droppedTools: [], reasoningHeavy: false },
        },
        { role: "user", text: "continue" },
      ],
    },
    {
      name: "text-only assistant + assistant with text and calls",
      entries: [
        { role: "user", text: "ask" },
        { role: "assistant", text: "first", toolCalls: [] },
        {
          role: "assistant",
          text: "second",
          toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
        },
      ],
    },
  ];

  it.each(histories)("keeps user and assistant roles alternated for $name", ({ entries }) => {
    const body = buildResponsesRequest({
      ...baseRequest,
      images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
      entries,
    });
    const items = body.input as Array<Record<string, unknown>>;
    for (let index = 1; index < items.length; index += 1) {
      const previous = items[index - 1];
      const current = items[index];
      assert.isFalse(
        previous?.type === "message" &&
          previous.role === "user" &&
          current?.type === "message" &&
          current.role === "user",
        `two adjacent user messages: ${JSON.stringify(items)}`,
      );
      assert.isFalse(
        previous?.type === "message" &&
          previous.role === "assistant" &&
          current?.type === "message" &&
          current.role === "assistant",
        `two adjacent assistant messages: ${JSON.stringify(items)}`,
      );
    }
  });

  it("sends tool_choice only when tools are listed", () => {
    const tool = {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: {} },
    };
    const withTools = buildResponsesRequest({
      ...baseRequest,
      tools: [tool],
      toolChoice: "none",
    });
    assert.equal(withTools.tool_choice, "none");
    const withoutTools = buildResponsesRequest({ ...baseRequest, toolChoice: "none" });
    assert.isUndefined(withoutTools.tool_choice);
  });
});

describe("createResponsesDecoder", () => {
  it("decodes the interleaved two-tool stream", () => {
    const decoder = createResponsesDecoder();
    const events = [
      {
        type: "response.created",
        model: "served-model",
        response: { id: "resp_1", model: "served-model" },
      },
      { type: "response.in_progress", response: { id: "resp_1", model: "served-model" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.content_part.added",
        output_index: 0,
        item_id: "rs_1",
        part: { type: "reasoning_text", text: "" },
      },
      {
        type: "response.reasoning_text.delta",
        item_id: "rs_1",
        output_index: 0,
        delta: "Think ",
      },
      { type: "response.reasoning_text.delta", item_id: "rs_1", output_index: 0, delta: "it" },
      {
        type: "response.reasoning_text.done",
        item_id: "rs_1",
        output_index: 0,
        text: "Think it",
      },
      { type: "response.content_part.done", output_index: 0, item_id: "rs_1" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "reasoning",
          id: "rs_1",
          content: [{ type: "reasoning_text", text: "Think it" }],
          summary: [],
          encrypted_content: "enc_blob",
        },
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "message", id: "msg_1", role: "assistant", content: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 1,
        delta: "Hel",
      },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_a",
          name: "read_file",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 2,
        delta: '{"path":',
      },
      {
        type: "response.output_item.added",
        output_index: 3,
        item: {
          type: "function_call",
          id: "fc_2",
          call_id: "call_b",
          name: "list_files",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_2",
        output_index: 3,
        delta: '{"path":"b"}',
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 1,
        delta: "lo",
      },
      {
        type: "response.output_text.done",
        item_id: "msg_1",
        output_index: 1,
        text: "Hello",
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_1",
        output_index: 2,
        arguments: '{"path":"a.txt"}',
      },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_a",
          name: "read_file",
          arguments: '{"path":"a.txt"}',
        },
      },
      {
        type: "response.output_item.done",
        output_index: 3,
        item: {
          type: "function_call",
          id: "fc_2",
          call_id: "call_b",
          name: "list_files",
          arguments: '{"path":"b"}',
        },
      },
      {
        type: "response.completed",
        model: "served-model",
        response: {
          status: "completed",
          model: "served-model",
          output: [],
          usage: {
            input_tokens: 165,
            input_tokens_details: { cached_tokens: 164 },
            output_tokens: 24,
            output_tokens_details: { reasoning_tokens: 7 },
          },
        },
      },
    ];
    const out: Array<WireEvent> = [];
    for (const event of events) out.push(...decoder(event));
    out.push(...decoder.end());

    assert.deepEqual(out[0], { type: "model", model: "served-model" });
    assert.deepInclude(out, { type: "reasoning", delta: "Think " });
    assert.deepInclude(out, { type: "text", delta: "Hel" });
    assert.deepEqual(doneOf(out), {
      type: "done",
      stopReason: "tool_calls",
      text: "Hello",
      reasoning: [{ type: "encrypted", id: "rs_1", data: "enc_blob", text: "Think it" }],
      toolCalls: [
        { id: "call_a", name: "read_file", arguments: '{"path":"a.txt"}' },
        { id: "call_b", name: "list_files", arguments: '{"path":"b"}' },
      ],
      usage: {
        inputTokens: 165,
        outputTokens: 24,
        cachedInputTokens: 164,
        reasoningTokens: 7,
      },
    });
  });

  it("streams reasoning summaries and gives a thinking block without encrypted content", () => {
    const decoder = createResponsesDecoder();
    const events = [
      ...decoder({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      }),
      ...decoder({
        type: "response.reasoning_summary_text.delta",
        item_id: "rs_1",
        output_index: 0,
        delta: "Sum",
      }),
      ...decoder({
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "reasoning",
          id: "rs_1",
          content: [],
          summary: [{ type: "summary_text", text: "Sum" }],
        },
      }),
      ...decoder({
        type: "response.completed",
        response: { status: "completed", model: "served", output: [] },
      }),
    ];
    assert.deepInclude(events, { type: "reasoning", delta: "Sum" });
    assert.deepEqual(doneOf(events).reasoning, [{ type: "thinking", text: "Sum" }]);
  });

  it("maps response.incomplete reasons to length and content_filter", () => {
    for (const [reason, expected] of [
      ["max_output_tokens", "length"],
      ["content_filter", "content_filter"],
    ] as const) {
      const decoder = createResponsesDecoder();
      decoder({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1", role: "assistant" },
      });
      decoder({
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        delta: "partial",
      });
      const done = doneOf(
        decoder({
          type: "response.incomplete",
          response: { status: "incomplete", incomplete_details: { reason } },
        }),
      );
      assert.equal(done.stopReason, expected);
      assert.equal(done.text, "partial");
      assert.deepEqual(decoder.end(), []);
    }
  });

  it("returns no done event when the stream ends without a terminal event", () => {
    const decoder = createResponsesDecoder();
    decoder({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant" },
    });
    decoder({
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      delta: "x",
    });
    assert.deepEqual(decoder.end(), []);
    assert.deepEqual(
      decoder({ type: "response.failed", response: { error: { code: "bad", message: "no" } } }),
      [],
    );
  });
});
