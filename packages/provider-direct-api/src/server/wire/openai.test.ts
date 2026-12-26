import { assert, describe, it } from "@effect/vitest";
import { buildOpenAIRequest, createOpenAIDecoder } from "./openai.ts";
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

describe("buildOpenAIRequest", () => {
  it("builds system, user, assistant and tool messages", () => {
    const request: ModelRequest = {
      ...baseRequest,
      currentTurnStart: 2,
      entries: [
        { role: "user", text: "first" },
        {
          role: "assistant",
          text: "old answer",
          reasoning: [{ type: "thinking", text: "old reasoning" }],
          toolCalls: [],
        },
        { role: "user", text: "now" },
        {
          role: "assistant",
          text: "",
          reasoning: [
            { type: "thinking", text: "new " },
            { type: "thinking", text: "reasoning" },
            { type: "redacted", data: "opaque" },
          ],
          toolCalls: [{ id: "call_a", name: "read_file", arguments: '{"path":"a"}' }],
        },
        {
          role: "tool",
          toolCallId: "call_a",
          toolName: "read_file",
          output: "contents",
          isError: false,
        },
      ],
    };
    const body = buildOpenAIRequest(request);
    assert.equal(body.model, "auto");
    assert.isTrue(body.stream);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.isUndefined(body.max_tokens);
    assert.isUndefined(body.tools);
    assert.isUndefined(body.reasoning_effort);
    assert.deepEqual(body.messages, [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "first" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "now" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "new reasoning",
        tool_calls: [
          {
            id: "call_a",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"a"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_a", content: "contents" },
    ]);
  });

  it("keeps assistant text with tool calls and omits an empty system message", () => {
    const body = buildOpenAIRequest({
      ...baseRequest,
      system: "",
      entries: [
        {
          role: "assistant",
          text: "calling",
          toolCalls: [{ id: "c1", name: "list_files", arguments: "" }],
        },
      ],
    });
    assert.deepEqual(body.messages, [
      {
        role: "assistant",
        content: "calling",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "list_files", arguments: "{}" } },
        ],
      },
    ]);
  });

  it("maps tools and maxOutputTokens", () => {
    const body = buildOpenAIRequest({
      ...baseRequest,
      maxOutputTokens: 4096,
      tools: [
        {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
    });
    assert.equal(body.max_tokens, 4096);
    assert.deepEqual(body.tools, [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
  });

  it("builds user and tool images, unavailable refs, summary and effort", () => {
    const image = { mimeType: "image/png", base64: "aGk=" };
    const body = buildOpenAIRequest({
      ...baseRequest,
      effort: "high",
      images: new Map([["attachment:a", image]]),
      entries: [
        { role: "summary", text: "Earlier work.", beforeTokens: 100, afterTokens: 20 },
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
          images: [{ key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 }],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "read_file",
          output: "second",
          isError: false,
          images: [
            { key: "attachment:missing", name: "m.png", mimeType: "image/png", sizeBytes: 8 },
          ],
        },
      ],
    });
    assert.equal(body.reasoning_effort, "high");
    assert.deepEqual(body.messages, [
      { role: "system", content: "You are helpful." },
      {
        role: "user",
        content: [
          { type: "text", text: "Earlier work." },
          { type: "text", text: "look\n[Image b.png is not available to this model.]" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "second\n[Image m.png is not available to this model.]",
      },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } }],
      },
    ]);
  });

  it("sends every effort level as reasoning_effort", () => {
    for (const effort of ["none", "low", "medium", "high", "xhigh", "max"]) {
      const body = buildOpenAIRequest({ ...baseRequest, effort });
      assert.equal(body.reasoning_effort, effort);
    }
  });

  it("keeps reasoning-only assistant turns, notices cuts, and repairs malformed arguments", () => {
    const history = buildOpenAIRequest({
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
    const historyMessages = history.messages as Array<Record<string, unknown>>;
    assert.deepEqual(
      historyMessages.map((message) => message.role),
      ["system", "user", "assistant", "user"],
    );
    const placeholder = historyMessages[2]?.content;
    assert.isTrue(typeof placeholder === "string" && placeholder.trim().length > 0);

    const cut = buildOpenAIRequest({
      ...baseRequest,
      currentTurnStart: 0,
      entries: [
        { role: "user", text: "ask" },
        {
          role: "assistant",
          text: "partial",
          reasoning: [{ type: "thinking", text: "secret thought" }],
          toolCalls: [],
          cut: { reason: "output_limit", droppedTools: ["write_file"], reasoningHeavy: false },
        },
      ],
    });
    const cutMessages = cut.messages as Array<Record<string, unknown>>;
    assert.deepEqual(cutMessages[2], { role: "assistant", content: "partial" });
    assert.equal(cutMessages[3]?.role, "user");
    assert.include(String(cutMessages[3]?.content), "write_file");
    assert.notInclude(JSON.stringify(cutMessages), "secret thought");

    const malformed = buildOpenAIRequest({
      ...baseRequest,
      entries: [
        {
          role: "assistant",
          text: "",
          toolCalls: [{ id: "c1", name: "read", arguments: "{bad" }],
        },
      ],
    });
    const malformedMessages = malformed.messages as Array<Record<string, unknown>>;
    const calls = malformedMessages[1]?.tool_calls as Array<{
      function: { arguments: string };
    }>;
    const parsed: unknown = JSON.parse(calls[0]?.function.arguments ?? "");
    assert.deepEqual(parsed, { _invalid_arguments: "{bad" });
  });

  it("merges consecutive plain user and assistant messages", () => {
    const body = buildOpenAIRequest({
      ...baseRequest,
      entries: [
        { role: "user", text: "one" },
        { role: "summary", text: "two" },
        {
          role: "assistant",
          text: "a",
          reasoning: [{ type: "thinking", text: "r1" }],
          toolCalls: [],
        },
        {
          role: "assistant",
          text: "b",
          reasoning: [{ type: "thinking", text: "r2" }],
          toolCalls: [],
        },
        {
          role: "assistant",
          text: "",
          reasoning: [{ type: "thinking", text: "r3" }],
          toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }],
        },
      ],
    });
    assert.deepEqual(body.messages, [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "one\n\ntwo" },
      {
        role: "assistant",
        content: "a\n\nb",
        reasoning_content: "r1\n\nr2\n\nr3",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } },
        ],
      },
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
    const body = buildOpenAIRequest({
      ...baseRequest,
      images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
      entries,
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    for (let index = 1; index < messages.length; index += 1) {
      assert.isFalse(
        messages[index - 1]?.role === "user" && messages[index]?.role === "user",
        `two adjacent user messages: ${JSON.stringify(messages)}`,
      );
      assert.isFalse(
        messages[index - 1]?.role === "assistant" && messages[index]?.role === "assistant",
        `two adjacent assistant messages: ${JSON.stringify(messages)}`,
      );
    }
  });

  it("sends tool_choice only when tools are listed", () => {
    const tool = {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: {} },
    };
    const withTools = buildOpenAIRequest({
      ...baseRequest,
      tools: [tool],
      toolChoice: "none",
    });
    assert.equal(withTools.tool_choice, "none");
    const withoutTools = buildOpenAIRequest({ ...baseRequest, toolChoice: "none" });
    assert.isUndefined(withoutTools.tool_choice);
  });
});

describe("createOpenAIDecoder", () => {
  it("decodes reasoning, text, interleaved tool calls and usage", () => {
    const decoder = createOpenAIDecoder();
    const chunks: ReadonlyArray<Record<string, unknown>> = [
      {
        id: "c1",
        model: "glm-5p3",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Think " } }],
      },
      {
        id: "c1",
        model: "glm-5p3",
        choices: [{ index: 0, delta: { reasoning_content: "more" } }],
      },
      { id: "c1", model: "glm-5p3", choices: [{ index: 0, delta: { content: "Hé" } }] },
      { id: "c1", model: "glm-5p3", choices: [{ index: 0, delta: { content: "llo" } }] },
      {
        model: "glm-5p3",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  id: "call_a",
                  function: { arguments: "", name: "read_file" },
                  type: "function",
                  index: 0,
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  id: "call_b",
                  function: { arguments: "", name: "list_files" },
                  type: "function",
                  index: 1,
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  function: { arguments: '{"path": "a.txt"}' },
                  type: "function",
                  index: 0,
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  function: { arguments: '{"path": "b"}' },
                  type: "function",
                  index: 1,
                },
              ],
            },
          },
        ],
      },
      { choices: [{ finish_reason: "tool_calls", index: 0, delta: {} }] },
    ];
    const events: Array<WireEvent> = [];
    for (const chunk of chunks) events.push(...decoder(chunk));
    events.push(
      ...decoder({
        choices: [],
        usage: {
          completion_tokens: 24,
          prompt_tokens: 165,
          total_tokens: 189,
          completion_tokens_details: { reasoning_tokens: 7 },
          prompt_tokens_details: { cached_tokens: 164 },
        },
      }),
    );
    events.push(...decoder("[DONE]"));
    events.push(...decoder.end());

    assert.deepEqual(events.slice(0, 1), [{ type: "model", model: "glm-5p3" }]);
    assert.deepInclude(events, { type: "reasoning", delta: "Think " });
    assert.deepInclude(events, { type: "text", delta: "Hé" });
    assert.deepEqual(doneOf(events), {
      type: "done",
      stopReason: "tool_calls",
      text: "Héllo",
      reasoning: [{ type: "thinking", text: "Think more" }],
      toolCalls: [
        { id: "call_a", name: "read_file", arguments: '{"path": "a.txt"}' },
        { id: "call_b", name: "list_files", arguments: '{"path": "b"}' },
      ],
      usage: {
        inputTokens: 165,
        outputTokens: 24,
        cachedInputTokens: 164,
        reasoningTokens: 7,
      },
    });
  });

  it("accepts delta.reasoning and generates globally unique tool call ids", () => {
    const decoder = createOpenAIDecoder();
    const events = [
      ...decoder({
        model: "served",
        choices: [
          {
            index: 0,
            delta: {
              reasoning: "r",
              tool_calls: [
                { index: 0, function: { name: "one", arguments: "{}" } },
                { index: 1, function: { name: "two", arguments: "{}" } },
              ],
            },
          },
        ],
      }),
      ...decoder({ choices: [{ index: 0, finish_reason: "stop", delta: {} }] }),
      ...decoder.end(),
    ];
    const done = doneOf(events);
    assert.equal(done.toolCalls.length, 2);
    const [one, two] = done.toolCalls;
    assert.match(one?.id ?? "", /^call_[0-9a-f]{24}$/);
    assert.match(two?.id ?? "", /^call_[0-9a-f]{24}$/);
    assert.notEqual(one?.id, two?.id);
    assert.equal(one?.name, "one");
    assert.equal(two?.name, "two");
    assert.equal(done.stopReason, "tool_calls");
    assert.deepEqual(done.reasoning, [{ type: "thinking", text: "r" }]);
    assert.deepInclude(events, { type: "reasoning", delta: "r" });

    const otherDecoder = createOpenAIDecoder();
    const otherEvents = [
      ...otherDecoder({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { name: "one", arguments: "{}" } }],
            },
          },
        ],
      }),
      ...otherDecoder({ choices: [{ index: 0, finish_reason: "stop", delta: {} }] }),
      ...otherDecoder.end(),
    ];
    assert.notEqual(doneOf(otherEvents).toolCalls[0]?.id, one?.id);
  });

  it("continues the last call without an index and starts a new call on a new id", () => {
    const decoder = createOpenAIDecoder();
    const events = [
      ...decoder({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id: "call_a", index: 0, function: { name: "read_file", arguments: '{"path":' } },
              ],
            },
          },
        ],
      }),
      ...decoder({
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ function: { arguments: '"a"}' } }] },
          },
        ],
      }),
      ...decoder({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id: "call_b", index: 0, function: { name: "list_files", arguments: "{}" } },
              ],
            },
          },
        ],
      }),
      ...decoder({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { id: "call_c", index: 1, function: { name: "search", arguments: "{}" } },
              ],
            },
          },
        ],
      }),
      ...decoder({ choices: [{ index: 0, finish_reason: "tool_calls", delta: {} }] }),
      ...decoder.end(),
    ];
    assert.deepEqual(doneOf(events).toolCalls, [
      { id: "call_a", name: "read_file", arguments: '{"path":"a"}' },
      { id: "call_b", name: "list_files", arguments: "{}" },
      { id: "call_c", name: "search", arguments: "{}" },
    ]);
  });

  it("maps every finish reason and lets length win over tool calls", () => {
    const decodeWith = (finish: string, withTools: boolean) => {
      const decoder = createOpenAIDecoder();
      const events: Array<WireEvent> = [];
      if (withTools) {
        events.push(
          ...decoder({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: "" } }],
                },
              },
            ],
          }),
        );
      }
      events.push(...decoder({ choices: [{ index: 0, finish_reason: finish, delta: {} }] }));
      events.push(...decoder.end());
      return doneOf(events).stopReason;
    };
    assert.equal(decodeWith("stop", false), "stop");
    assert.equal(decodeWith("tool_calls", false), "tool_calls");
    assert.equal(decodeWith("function_call", false), "tool_calls");
    assert.equal(decodeWith("length", false), "length");
    assert.equal(decodeWith("content_filter", false), "content_filter");
    assert.equal(decodeWith("weird", false), "unknown");
    assert.equal(decodeWith("stop", true), "tool_calls");
    assert.equal(decodeWith("length", true), "length");
    assert.equal(decodeWith("content_filter", true), "content_filter");
  });

  it("treats refusal deltas as text", () => {
    const decoder = createOpenAIDecoder();
    const events = [
      ...decoder({
        choices: [{ index: 0, delta: { content: null, refusal: "I can't " } }],
      }),
      ...decoder({ choices: [{ index: 0, delta: { refusal: "help." } }] }),
      ...decoder({ choices: [{ index: 0, finish_reason: "stop", delta: {} }] }),
      ...decoder.end(),
    ];
    assert.deepInclude(events, { type: "text", delta: "I can't " });
    assert.deepInclude(events, { type: "text", delta: "help." });
    const done = doneOf(events);
    assert.equal(done.text, "I can't help.");
    assert.equal(done.stopReason, "stop");
  });

  it("emits done on finish_reason at EOF and on [DONE], but not on truncation", () => {
    const finished = createOpenAIDecoder();
    finished({
      choices: [{ index: 0, delta: { content: "x" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    });
    const done = doneOf(finished.end());
    assert.equal(done.stopReason, "stop");
    assert.deepEqual(done.usage, {
      inputTokens: 3,
      outputTokens: 4,
      cachedInputTokens: 0,
      reasoningTokens: 0,
    });

    const sentinel = createOpenAIDecoder();
    const events = [
      ...sentinel({ choices: [{ index: 0, delta: { content: "y" } }] }),
      ...sentinel("[DONE]"),
    ];
    assert.equal(doneOf(events).text, "y");

    const truncated = createOpenAIDecoder();
    truncated({ choices: [{ index: 0, delta: { content: "z" } }] });
    assert.deepEqual(truncated.end(), []);
  });
});
