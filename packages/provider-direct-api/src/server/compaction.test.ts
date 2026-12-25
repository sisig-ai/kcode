import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  buildSummaryText,
  compactionThreshold,
  DEFAULT_CONTEXT_WINDOW,
  estimateEntryTokens,
  estimateTokens,
  RECENT_USER_MESSAGES_HEADING,
  summarize,
  SUMMARY_HEADING,
  SUMMARY_SYSTEM_PROMPT,
} from "./compaction.ts";
import { cutNotice } from "./cut.ts";
import {
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  usage,
} from "./fakeDirectApi.testkit.ts";
import type { TranscriptEntry } from "./types.ts";

const identity = (text: string) => text;

const user = (text: string): TranscriptEntry => ({ role: "user", text });

describe("compaction estimates", () => {
  it("estimates tokens, threshold, and image costs", () => {
    assert.equal(DEFAULT_CONTEXT_WINDOW, 128_000);
    assert.equal(compactionThreshold(128_000), 102_400);
    assert.equal(compactionThreshold(1001), 800);
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd"), 1);
    assert.equal(estimateTokens("abcde"), 2);
    const image = {
      key: "attachment:img-1",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    assert.equal(estimateEntryTokens({ role: "user", text: "hi", images: [image] }), 1_500 + 1);
    assert.equal(
      estimateEntryTokens({
        role: "tool",
        toolCallId: "c",
        toolName: "t",
        output: "xy",
        isError: false,
        images: [image],
      }),
      1_500 + 1,
    );
  });
});

describe("summarize", () => {
  it.effect("sends one rendered user message with no tools and returns the summary and usage", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({
        scripts: [reply("The handover.", { usage: usage(40, 12) })],
      });
      const longOutput = `HEAD-${"a".repeat(6_000)}-TAIL-FACT`;
      const entries: ReadonlyArray<TranscriptEntry> = [
        user("Please fix the bug."),
        {
          role: "assistant",
          text: "Checking.",
          toolCalls: [{ id: "call_1", name: "shell", arguments: `{"cmd":"${"x".repeat(2_500)}"}` }],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "shell",
          output: longOutput,
          isError: false,
        },
      ];
      const result = yield* summarize({
        client: fake.client,
        model: "requested-model",
        entries,
        contextWindow: 128_000,
        redact: identity,
      });
      assert.equal(result.text, "The handover.");
      assert.deepEqual(result.usage, usage(40, 12));
      assert.equal(fake.requests.length, 1);
      const request = fake.requests[0]!;
      assert.equal(request.model, "requested-model");
      assert.equal(request.system, SUMMARY_SYSTEM_PROMPT);
      assert.deepEqual(request.tools, []);
      assert.equal(request.entries.length, 1);
      const message = request.entries[0]!;
      assert.equal(message.role, "user");
      if (message.role !== "user") return;
      assert.include(message.text, "## User");
      assert.include(message.text, "Please fix the bug.");
      assert.include(message.text, "## Assistant");
      assert.include(message.text, "Tool call shell:");
      assert.include(message.text, "## Tool result: shell");
      assert.include(message.text, "HEAD-");
      assert.include(message.text, "-TAIL-FACT");
      assert.notInclude(message.text, "a".repeat(4_001));
      assert.notInclude(message.text, "x".repeat(2_001));
      assert.include(
        message.text,
        "characters left out of this copy; the agent saw the full output ...]",
      );
      assert.include(
        message.text,
        "characters left out of this copy; the agent saw the full arguments ...]",
      );
      assert.match(
        message.text,
        /\[\.\.\. [\d,]+ characters left out of this copy; the agent saw the full output \.\.\.\]/,
      );
    }),
  );

  it.effect("renders a reply cut notice into the handover and counts it in the estimate", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({ scripts: [reply("The handover.")] });
      const cut = {
        reason: "output_limit",
        droppedTools: ["write_file"],
        reasoningHeavy: true,
      } as const;
      const entry: TranscriptEntry = {
        role: "assistant",
        text: "Working on it",
        toolCalls: [],
        cut,
      };
      yield* summarize({
        client: fake.client,
        model: "m",
        entries: [user("Fix the bug."), entry],
        contextWindow: 128_000,
        redact: identity,
      });
      const message = fake.requests[0]!.entries[0]!;
      if (message.role !== "user") return assert.fail("expected a user message");
      assert.include(message.text, cutNotice(cut));
      assert.equal(
        estimateEntryTokens(entry) -
          estimateEntryTokens({ role: "assistant", text: "Working on it", toolCalls: [] }),
        estimateTokens(cutNotice(cut)),
      );
    }),
  );

  it.effect("retries a blank summary with low reasoning and sums the attempts' usage", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({
        scripts: [
          reply("   ", { usage: usage(100, 30, 5, 10) }),
          reply("Recovered summary.", { usage: usage(120, 12, 0, 2) }),
        ],
      });
      const result = yield* summarize({
        client: fake.client,
        model: "m",
        entries: [user("Continue.")],
        contextWindow: 128_000,
        redact: identity,
      });
      assert.equal(result.text, "Recovered summary.");
      assert.deepEqual(result.usage, usage(220, 42, 5, 12));
      assert.equal(fake.requests.length, 2);
      assert.isUndefined(fake.requests[0]!.reasoningLimit);
      assert.equal(fake.requests[1]!.reasoningLimit, "low");
    }),
  );

  it.effect("renders a 35 KB output with its last line and the copy-only mark", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({ scripts: [reply("The handover.")] });
      const lastLine = "FINAL-LINE-FACT: the value is 42";
      const output = `FIRST-LINE\n${"m".repeat(35_000 - lastLine.length - 12)}\n${lastLine}`;
      const entries: ReadonlyArray<TranscriptEntry> = [
        user("Find the final value."),
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "read_file",
          output,
          isError: false,
        },
      ];
      yield* summarize({
        client: fake.client,
        model: "m",
        entries,
        contextWindow: 128_000,
        redact: identity,
      });
      const message = fake.requests[0]!.entries[0]!;
      if (message.role !== "user") return assert.fail("expected a user message");
      assert.include(message.text, "FIRST-LINE");
      assert.include(message.text, lastLine);
      const mark = message.text.match(
        /\[\.\.\. ([\d,]+) characters left out of this copy; the agent saw the full output \.\.\.\]/,
      );
      assert.isNotNull(mark);
      assert.isAbove(message.text.indexOf(lastLine), message.text.indexOf(mark![0]));
      assert.isBelow(message.text.indexOf("FIRST-LINE"), message.text.indexOf(mark![0]));
      const renderedOutput = message.text.slice(
        message.text.indexOf("## Tool result: read_file\n") + "## Tool result: read_file\n".length,
      );
      assert.isAtMost(renderedOutput.length, 4_000);
    }),
  );

  it.effect("keeps the first summary facts in the input of a second compaction", () =>
    Effect.gen(function* () {
      const first = yield* makeFakeDirectApi({
        scripts: [reply("FIRST-SUMMARY-FACT: the build passes with --open")],
      });
      const firstSummary = yield* summarize({
        client: first.client,
        model: "m",
        entries: [user("Run the build.")],
        contextWindow: 128_000,
        redact: identity,
      });
      const storedSummary = buildSummaryText({
        modelSummary: firstSummary.text,
        entries: [user("Run the build.")],
        contextWindow: 128_000,
      });
      const second = yield* makeFakeDirectApi({ scripts: [reply("Second summary.")] });
      yield* summarize({
        client: second.client,
        model: "m",
        entries: [{ role: "summary", text: storedSummary }, user("Fix the lint error.")],
        contextWindow: 128_000,
        redact: identity,
      });
      const message = second.requests[0]!.entries[0]!;
      if (message.role !== "user") return assert.fail("expected a user message");
      assert.include(message.text, "## Earlier summary");
      assert.include(message.text, "FIRST-SUMMARY-FACT: the build passes with --open");
      assert.include(message.text, "Fix the lint error.");
    }),
  );

  it.effect("caps rendered history at 60 % of the window, keeping the start and newest part", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({ scripts: [reply("ok")] });
      const entries: ReadonlyArray<TranscriptEntry> = [
        user(`START-MARKER ${"s".repeat(2_000)}`),
        user(`MIDDLE-MARKER ${"m".repeat(20_000)}`),
        user("END-MARKER"),
      ];
      yield* summarize({
        client: fake.client,
        model: "m",
        entries,
        contextWindow: 1_000,
        redact: identity,
      });
      const message = fake.requests[0]!.entries[0]!;
      if (message.role !== "user") return assert.fail("expected a user message");
      assert.isAtMost(estimateTokens(message.text), 600);
      assert.isAtMost(message.text.length, 2_400);
      assert.include(message.text, "START-MARKER");
      assert.include(message.text, "END-MARKER");
      assert.include(
        message.text,
        "[... earlier history omitted from this handover copy only; the agent saw the full conversation ...]",
      );
      assert.notInclude(message.text, "MIDDLE-MARKER");
      assert.isAtLeast(message.text.indexOf("START-MARKER"), 0);
      assert.isAbove(
        message.text.indexOf("END-MARKER"),
        message.text.indexOf("[... earlier history omitted from this handover copy only"),
      );
    }),
  );

  it.effect(
    "halves the cap on context overflow, retries at most 3 times, and returns the last error",
    () =>
      Effect.gen(function* () {
        const overflow = fakeError({ kind: "context_overflow", detail: "too big", status: 400 });
        const fake = yield* makeFakeDirectApi({
          scripts: [
            errorResponse(overflow),
            errorResponse(overflow),
            errorResponse(overflow),
            reply("after retries", { usage: usage(10, 2) }),
          ],
        });
        const entries = [user("z".repeat(20_000))];
        const result = yield* summarize({
          client: fake.client,
          model: "m",
          entries,
          contextWindow: 1_000,
          redact: identity,
        });
        assert.equal(result.text, "after retries");
        assert.equal(fake.requests.length, 4);
        const lengths = fake.requests.map((request) => {
          const message = request.entries[0]!;
          return message.role === "user" ? message.text.length : -1;
        });
        assert.isAtMost(lengths[0]!, 2_400);
        assert.isAtMost(lengths[1]!, 1_200);
        assert.isAtMost(lengths[2]!, 600);
        assert.isAtMost(lengths[3]!, 300);

        const failing = yield* makeFakeDirectApi({
          scripts: [
            errorResponse(overflow),
            errorResponse(overflow),
            errorResponse(overflow),
            errorResponse(overflow),
          ],
        });
        const error = yield* summarize({
          client: failing.client,
          model: "m",
          entries,
          contextWindow: 1_000,
          redact: identity,
        }).pipe(Effect.flip);
        assert.equal(error.kind, "context_overflow");
        assert.equal(failing.requests.length, 4);
      }),
  );

  it.effect("returns a protocol error when the stream ends without done or with empty text", () =>
    Effect.gen(function* () {
      const noDone = yield* makeFakeDirectApi({
        scripts: [{ type: "events", events: [] }],
      });
      const missing = yield* summarize({
        client: noDone.client,
        model: "m",
        entries: [user("hi")],
        contextWindow: 1_000,
        redact: identity,
      }).pipe(Effect.flip);
      assert.equal(missing.kind, "protocol");

      const empty = yield* makeFakeDirectApi({
        scripts: [reply("   "), reply(""), reply("   ")],
      });
      const emptyError = yield* summarize({
        client: empty.client,
        model: "m",
        entries: [user("hi")],
        contextWindow: 1_000,
        redact: identity,
      }).pipe(Effect.flip);
      assert.equal(emptyError.kind, "protocol");
      assert.equal(emptyError.detail, "The model returned an empty summary.");
      assert.equal(empty.requests.length, 3);
      assert.deepEqual(
        empty.requests.map((request) => request.reasoningLimit),
        [undefined, "low", "off"],
      );
    }),
  );
});

describe("buildSummaryText", () => {
  it("writes the heading, model summary, and recent user messages within 10 % of the window", () => {
    const key = "fw_TESTKEY000000000000000000";
    const redact = (text: string) => text.split(key).join("[REDACTED]");
    const text = buildSummaryText({
      modelSummary: `summary ${key}`,
      entries: [
        user("old user message that should not fit"),
        { role: "summary", text: "older summary" },
        user("middle message"),
        user("newest"),
        { role: "assistant", text: "reply", toolCalls: [] },
      ],
      contextWindow: 100,
      redact,
    });
    assert.isTrue(text.startsWith(`${SUMMARY_HEADING}\n\n`));
    assert.include(text, "summary [REDACTED]");
    assert.notInclude(text, key);
    assert.include(text, RECENT_USER_MESSAGES_HEADING);
    assert.include(text, "newest");
    assert.notInclude(text, "old user message");
    const section = text.slice(text.indexOf(RECENT_USER_MESSAGES_HEADING));
    assert.isAtMost(estimateTokens(section), 10);
  });

  it("counts the separator before recent user messages in the section budget", () => {
    const text = buildSummaryText({
      modelSummary: "handover",
      entries: [user("abcdefghij")],
      contextWindow: 100,
    });
    const sectionStart = text.indexOf(`\n\n${RECENT_USER_MESSAGES_HEADING}`);
    assert.isAtLeast(sectionStart, 0);
    const section = text.slice(sectionStart);
    assert.isAtMost(estimateTokens(section), 10);
    assert.include(section, "abcdef");
    assert.notInclude(section, "abcdefgh");
  });

  it("orders included user messages oldest to newest and keeps an oversized newest message cut to the budget", () => {
    const entries = [user("first"), user("second"), user("third")];
    const text = buildSummaryText({
      modelSummary: "handover",
      entries,
      contextWindow: 10_000,
    });
    assert.isBelow(text.indexOf("first"), text.indexOf("second"));
    assert.isBelow(text.indexOf("second"), text.indexOf("third"));
    const oversized = `HEAD-MARKER-${"x".repeat(2_000)}-TAIL-MARKER`;
    const kept = buildSummaryText({
      modelSummary: "handover",
      entries: [user(oversized)],
      contextWindow: 1_000,
    });
    assert.include(kept, RECENT_USER_MESSAGES_HEADING);
    assert.include(kept, "[... cut ...]");
    assert.include(kept, "HEAD-MARKER-");
    assert.include(kept, "-TAIL-MARKER");
    const section = kept.slice(kept.indexOf(RECENT_USER_MESSAGES_HEADING));
    assert.isAtMost(estimateTokens(section), 100);
  });

  it("names images of kept user messages on their own lines", () => {
    const image = {
      key: "attachment:img-1",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 12,
    };
    const text = buildSummaryText({
      modelSummary: "handover",
      entries: [
        { role: "user", text: "older", images: [image] },
        { role: "user", text: "newest", images: [image] },
      ],
      contextWindow: 10_000,
    });
    const lines = text.split("\n");
    assert.include(lines, "[Image diagram.png]");
    assert.include(text, "older\n[Image diagram.png]");
  });
});
