import { assert, describe, it } from "@effect/vitest";
import {
  anthropicEffortBudget,
  buildAnthropicRequest,
  createAnthropicDecoder,
} from "./anthropic.ts";
import type { ModelRequest, WireEvent } from "../types.ts";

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

describe("buildAnthropicRequest", () => {
  it("merges tool results and following user text, and replays current-turn reasoning", () => {
    const request: ModelRequest = {
      ...baseRequest,
      currentTurnStart: 2,
      entries: [
        { role: "user", text: "first" },
        {
          role: "assistant",
          text: "old",
          reasoning: [{ type: "thinking", text: "old thought", signature: "old sig" }],
          toolCalls: [],
        },
        { role: "user", text: "now" },
        {
          role: "assistant",
          text: "",
          reasoning: [
            { type: "thinking", text: "new thought", signature: "sig1" },
            { type: "redacted", data: "opaque" },
            { type: "thinking", text: "unsigned thought" },
          ],
          toolCalls: [
            { id: "call_a", name: "read_file", arguments: '{"path":"a"}' },
            { id: "call_b", name: "bad", arguments: "not json" },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_a",
          toolName: "read_file",
          output: "a contents",
          isError: false,
        },
        {
          role: "tool",
          toolCallId: "call_b",
          toolName: "bad",
          output: "failed",
          isError: true,
        },
        { role: "user", text: "next question" },
      ],
    };
    const body = buildAnthropicRequest(request);
    assert.equal(body.model, "auto");
    assert.equal(body.max_tokens, 32_000);
    assert.equal(body.system, "You are helpful.");
    assert.isTrue(body.stream);
    assert.isUndefined(body.tools);
    assert.deepEqual(body.messages, [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "old" }] },
      { role: "user", content: [{ type: "text", text: "now" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "new thought", signature: "sig1" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "thinking", thinking: "unsigned thought", signature: "" },
          { type: "tool_use", id: "call_a", name: "read_file", input: { path: "a" } },
          {
            type: "tool_use",
            id: "call_b",
            name: "bad",
            input: { _invalid_arguments: "not json" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_a", content: "a contents" },
          {
            type: "tool_result",
            tool_use_id: "call_b",
            content: "failed",
            is_error: true,
          },
          { type: "text", text: "next question" },
        ],
      },
    ]);
  });

  it("never emits two messages of one role in a row", () => {
    const body = buildAnthropicRequest({
      ...baseRequest,
      entries: [
        { role: "user", text: "one" },
        { role: "user", text: "two" },
        { role: "assistant", text: "a", toolCalls: [] },
        { role: "assistant", text: "b", toolCalls: [] },
      ],
    });
    assert.deepEqual(body.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    ]);
  });

  it("keeps assistant text and maps tools with maxOutputTokens", () => {
    const body = buildAnthropicRequest({
      ...baseRequest,
      maxOutputTokens: 1024,
      entries: [
        {
          role: "assistant",
          text: "calling",
          toolCalls: [{ id: "c1", name: "list_files", arguments: "" }],
        },
      ],
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    });
    assert.equal(body.max_tokens, 1024);
    assert.deepEqual(body.tools, [
      {
        name: "read_file",
        description: "Read a file",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
      },
    ]);
    assert.deepEqual(body.messages, [
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          { type: "tool_use", id: "c1", name: "list_files", input: {} },
        ],
      },
    ]);
  });

  it("builds user and tool images, unavailable refs, summary and adaptive effort", () => {
    const image = { mimeType: "image/png", base64: "aGk=" };
    const body = buildAnthropicRequest({
      ...baseRequest,
      effort: "high",
      images: new Map([["attachment:a", image]]),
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
          text: "",
          toolCalls: [{ id: "call_1", name: "read_file", arguments: "{}" }],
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
    });
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.deepEqual(body.output_config, { effort: "high" });
    assert.deepEqual(body.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "Earlier work." },
          { type: "text", text: "look\n[Image b.png is not available to this model.]" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "read_file", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [
              { type: "text", text: "ok\n[Image c.png is not available to this model.]" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "aGk=" },
              },
            ],
          },
        ],
      },
    ]);
  });

  it("maps effort none to disabled thinking and caps the budget fallback", () => {
    const disabled = buildAnthropicRequest({ ...baseRequest, effort: "none" });
    assert.deepEqual(disabled.thinking, { type: "disabled" });
    assert.isUndefined(disabled.output_config);

    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const body = buildAnthropicRequest({ ...baseRequest, effort });
      assert.deepEqual(body.thinking, { type: "adaptive" });
      assert.deepEqual(body.output_config, { effort });
    }

    const budget = buildAnthropicRequest(
      { ...baseRequest, effort: "high", maxOutputTokens: 5000 },
      { thinkingBudgetTokens: 3976 },
    );
    assert.deepEqual(budget.thinking, { type: "enabled", budget_tokens: 3976 });
    assert.isUndefined(budget.output_config);
    assert.equal(
      anthropicEffortBudget({ ...baseRequest, effort: "high", maxOutputTokens: 5000 }),
      2500,
    );
    assert.equal(
      anthropicEffortBudget({ ...baseRequest, effort: "low", maxOutputTokens: 2000 }),
      undefined,
    );
    assert.equal(anthropicEffortBudget({ ...baseRequest, effort: "none" }), undefined);

    for (const [maxOutputTokens, expected] of [
      [undefined, { low: 2048, high: 16000, max: 16000 }],
      [4096, { low: 2048, high: 2048, max: 2048 }],
      [2048, { low: 1024, high: 1024, max: 1024 }],
    ] as const) {
      for (const effort of ["low", "high", "max"] as const) {
        assert.equal(
          anthropicEffortBudget({ ...baseRequest, effort, maxOutputTokens }),
          expected[effort],
        );
      }
    }
  });

  it("keeps an assistant turn with only reasoning and a cut notice", () => {
    const history = buildAnthropicRequest({
      ...baseRequest,
      currentTurnStart: 2,
      entries: [
        { role: "user", text: "A" },
        {
          role: "assistant",
          text: "",
          reasoning: [{ type: "thinking", text: "old thought", signature: "old sig" }],
          toolCalls: [],
        },
        { role: "user", text: "B" },
      ],
    });
    const historyMessages = history.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(historyMessages.length, 3);
    assert.deepEqual(
      historyMessages.map((message) => message.role),
      ["user", "assistant", "user"],
    );
    const placeholder = historyMessages[1]?.content[0]?.text;
    assert.isTrue(typeof placeholder === "string" && placeholder.trim().length > 0);

    const cut = buildAnthropicRequest({
      ...baseRequest,
      currentTurnStart: 0,
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "partial",
          reasoning: [{ type: "thinking", text: "secret thought", signature: "secret sig" }],
          toolCalls: [],
          cut: { reason: "output_limit", droppedTools: ["write_file"], reasoningHeavy: false },
        },
      ],
    });
    const cutMessages = cut.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(cutMessages.length, 3);
    assert.equal(cutMessages[1]?.role, "assistant");
    assert.deepEqual(cutMessages[1]?.content, [{ type: "text", text: "partial" }]);
    assert.equal(cutMessages[2]?.role, "user");
    assert.include(String(cutMessages[2]?.content[0]?.text), "write_file");
    assert.notInclude(JSON.stringify(cut), "secret thought");
    assert.notInclude(JSON.stringify(cut), "secret sig");
  });

  it("maps tool_choice none only when tools are listed", () => {
    const tool = {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: {} },
    };
    const withTools = buildAnthropicRequest({
      ...baseRequest,
      tools: [tool],
      toolChoice: "none",
    });
    assert.deepEqual(withTools.tool_choice, { type: "none" });
    const withoutTools = buildAnthropicRequest({ ...baseRequest, toolChoice: "none" });
    assert.isUndefined(withoutTools.tool_choice);
  });
});

describe("createAnthropicDecoder", () => {
  it("decodes thinking, redacted thinking, text, tool use and usage", () => {
    const decoder = createAnthropicDecoder();
    const events: Array<WireEvent> = [
      ...decoder({
        type: "message_start",
        message: {
          model: "served-model",
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 3,
            cache_creation_input_tokens: 2,
            output_tokens: 0,
          },
        },
      }),
      ...decoder({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Plan " },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "it" },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      ...decoder({ type: "content_block_stop", index: 0 }),
      ...decoder({
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: "opaque" },
      }),
      ...decoder({ type: "content_block_stop", index: 1 }),
      ...decoder({
        type: "content_block_start",
        index: 2,
        content_block: { type: "text", text: "" },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 2,
        delta: { type: "text_delta", text: "Hel" },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 2,
        delta: { type: "text_delta", text: "lo" },
      }),
      ...decoder({ type: "content_block_stop", index: 2 }),
      ...decoder({
        type: "content_block_start",
        index: 3,
        content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 3,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      }),
      ...decoder({
        type: "content_block_delta",
        index: 3,
        delta: { type: "input_json_delta", partial_json: ' "a.txt"}' },
      }),
      ...decoder({ type: "content_block_stop", index: 3 }),
      ...decoder({
        type: "content_block_start",
        index: 4,
        content_block: { type: "tool_use", id: "toolu_2", name: "list_files", input: {} },
      }),
      ...decoder({ type: "content_block_stop", index: 4 }),
      ...decoder({
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: {
          input_tokens: 10,
          output_tokens: 7,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
        },
      }),
      ...decoder({ type: "ping" }),
    ];
    assert.deepInclude(events, { type: "model", model: "served-model" });
    assert.deepInclude(events, { type: "reasoning", delta: "Plan " });
    assert.deepInclude(events, { type: "text", delta: "Hel" });
    const done = doneOf([...events, ...decoder({ type: "message_stop" }), ...decoder.end()]);
    assert.deepEqual(done, {
      type: "done",
      stopReason: "tool_calls",
      text: "Hello",
      reasoning: [
        { type: "thinking", text: "Plan it", signature: "sig" },
        { type: "redacted", data: "opaque" },
      ],
      toolCalls: [
        { id: "toolu_1", name: "read_file", arguments: '{"path": "a.txt"}' },
        { id: "toolu_2", name: "list_files", arguments: "" },
      ],
      usage: {
        inputTokens: 15,
        outputTokens: 7,
        cachedInputTokens: 3,
        reasoningTokens: 0,
      },
    });
  });

  it("keeps an empty thinking signature and uses non-empty initial tool input", () => {
    const decoder = createAnthropicDecoder();
    const events = [
      ...decoder({
        type: "message_start",
        message: { model: "m", usage: { input_tokens: 1 } },
      }),
      ...decoder({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "empty sig", signature: "" },
      }),
      ...decoder({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "t1", name: "read", input: { path: "x" } },
      }),
      ...decoder({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 2 },
      }),
      ...decoder({ type: "message_stop" }),
    ];
    const done = doneOf(events);
    assert.deepEqual(done.reasoning, [{ type: "thinking", text: "empty sig", signature: "" }]);
    assert.deepEqual(done.toolCalls, [{ id: "t1", name: "read", arguments: '{"path":"x"}' }]);
    assert.equal(done.stopReason, "tool_calls");
    assert.deepEqual(done.usage, {
      inputTokens: 1,
      outputTokens: 2,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    });
  });

  it("maps every stop reason and lets length win over tool calls", () => {
    const decodeWith = (stopReason: string, withTool: boolean) => {
      const decoder = createAnthropicDecoder();
      const events: Array<WireEvent> = [
        ...decoder({ type: "message_start", message: { model: "m", usage: {} } }),
      ];
      if (withTool) {
        events.push(
          ...decoder({
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "t1", name: "read", input: {} },
          }),
        );
      }
      events.push(
        ...decoder({
          type: "message_delta",
          delta: { stop_reason: stopReason },
          usage: {},
        }),
        ...decoder({ type: "message_stop" }),
      );
      return doneOf(events).stopReason;
    };
    assert.equal(decodeWith("end_turn", false), "stop");
    assert.equal(decodeWith("stop_sequence", false), "stop");
    assert.equal(decodeWith("tool_use", false), "tool_calls");
    assert.equal(decodeWith("max_tokens", false), "length");
    assert.equal(decodeWith("model_context_window_exceeded", false), "length");
    assert.equal(decodeWith("refusal", false), "content_filter");
    assert.equal(decodeWith("pause_turn", false), "unknown");
    assert.equal(decodeWith("end_turn", true), "tool_calls");
    assert.equal(decodeWith("max_tokens", true), "length");
    assert.equal(decodeWith("refusal", true), "content_filter");
  });

  it("requires a stop reason or message_stop and ignores error events for the HTTP layer", () => {
    const decoder = createAnthropicDecoder();
    decoder({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    decoder({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } });
    assert.deepEqual(decoder.end(), []);
    assert.deepEqual(
      decoder({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
      [],
    );

    const stopped = createAnthropicDecoder();
    stopped({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    stopped({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "y" } });
    assert.deepEqual(
      stopped({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
      [],
    );
    const done = doneOf(stopped.end());
    assert.equal(done.stopReason, "stop");
    assert.equal(done.text, "y");
    assert.deepEqual(stopped.end(), []);
  });

  it("generates globally unique tool call ids when a tool_use block has none", () => {
    const decode = () => {
      const decoder = createAnthropicDecoder();
      const events = [
        ...decoder({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "", name: "read", input: { path: "a" } },
        }),
        ...decoder({
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: {},
        }),
        ...decoder({ type: "message_stop" }),
      ];
      return doneOf(events).toolCalls[0]?.id ?? "";
    };
    const first = decode();
    const second = decode();
    assert.match(first, /^call_[0-9a-f]{24}$/);
    assert.match(second, /^call_[0-9a-f]{24}$/);
    assert.notEqual(first, second);
  });
});
