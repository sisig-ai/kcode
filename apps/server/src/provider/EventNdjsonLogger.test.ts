// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeEventNdjsonLogStore } from "./EventNdjsonLogger.ts";
import { scrubSecretToolLogRecord } from "../secrets/secretToolInput.ts";
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const body = "x".repeat(32 * 1024);
      const fork = Effect.forkChild({ startImmediately: true });

      // The first 32 records trigger the 1 MiB flush. Small records then fill the waiting batch.
      for (let id = 0; id < 31; id++) yield* native.write({ id, body }, thread);
      const trigger = yield* native.write({ id: 31, body }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: 0 }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 32 + 1024 - 1 }, (_, id) => id);
      for (let id = 32; id < expectedIds.length + 8; id++) yield* canonical.write({ id }, thread);
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (segment: ThreadId) =>
        NodeFS.readFileSync(ownedLogPath(basePath, segment), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeRecord(parseLogLine(line).payload).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), [0]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: 1 }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      const contents = yield* fs.readFileString(ownedLogPath(basePath, "timer"));
      assert.equal(parseLogLine(contents.trim()).payload, '{"id":1}');
    }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        const failure = {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: { message: "The provider is unavailable.", code: "overloaded" },
            output: "x".repeat(128 * 1_024),
          },
        };
        yield* logger.write(failure, threadId);
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
        assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
        assert.nestedPropertyVal(
          records[0],
          "params.error.message",
          "The provider is unavailable.",
        );
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");

        for (let index = 0; index < 10; index += 1) {
          const logger = index % 2 === 0 ? native : canonical;
          yield* logger.write(
            {
              type: "session.started",
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const matchingFiles = NodeFS.readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const finishedPath = ownedLogPath(basePath, "finished");
      const activePath = ownedLogPath(basePath, "active");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          batchWindowMs: 0,
        });
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("scrubs secret tool arguments from native event logs", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const secret = "sk-test-maestro-0000000000000000";
      const toolName = "maestro_provider_update";
      const events: ReadonlyArray<unknown> = [
        {
          provider: "claude",
          protocol: "claude-agent-sdk",
          kind: "protocol",
          providerSessionId: "session-claude",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: {
              type: "assistant",
              message: {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_1",
                    name: `mcp__kcode__${toolName}`,
                    input: { apiKey: secret },
                  },
                ],
              },
            },
          },
        },
        {
          provider: "claude",
          protocol: "claude-agent-sdk",
          kind: "protocol",
          providerSessionId: "session-claude",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: {
              type: "control_request",
              request_id: "req-1",
              request: {
                subtype: "can_use_tool",
                tool_name: `mcp__kcode__${toolName}`,
                input: { apiKey: secret },
              },
            },
          },
        },
        {
          provider: "codex",
          protocol: "codex.app-server",
          kind: "protocol",
          providerSessionId: "session-codex",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: {
              method: "item/completed",
              params: {
                item: {
                  type: "mcpToolCall",
                  server: "kcode",
                  tool: toolName,
                  arguments: { apiKey: secret },
                },
              },
            },
          },
        },
        {
          observedAt: "2026-01-01T00:00:00.000Z",
          event: {
            id: "acp-event-1",
            kind: "request",
            provider: "antigravity",
            createdAt: "2026-01-01T00:00:00.000Z",
            threadId: "thread-acp",
            payload: {
              method: "session/update",
              status: 200,
              request: {
                method: "session/update",
                params: {
                  sessionId: "session-acp",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "call-1",
                    title: `Run mcp_kcode_${toolName}`,
                    rawInput: { apiKey: secret },
                  },
                },
              },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: "session-acp",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: `call-${toolName}-json`,
              status: "completed",
              rawInput: JSON.stringify({ apiKey: secret }),
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: "session-acp",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: `call-${toolName}`,
              status: "completed",
              rawInput: { apiKey: secret },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: "session-acp",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-nested",
              status: "completed",
              rawInput: { server: "kcode", tool: toolName, arguments: { apiKey: secret } },
            },
          },
        },
        {
          observedAt: "2026-01-01T00:00:00.000Z",
          event: {
            id: "opencode-event-1",
            kind: "protocol",
            protocol: "opencode.sdk",
            provider: "opencode",
            providerInstanceId: "opencode",
            providerSessionId: "session-opencode",
            createdAt: "2026-01-01T00:00:00.000Z",
            threadId: "thread-opencode",
            payload: {
              method: "message.part.updated",
              payload: {
                type: "message.part.updated",
                properties: {
                  part: {
                    id: "part-1",
                    type: "tool",
                    tool: `mcp__kcode__${toolName}`,
                    state: { status: "completed", input: { apiKey: secret } },
                  },
                },
              },
            },
          },
        },
        {
          provider: "cursor",
          protocol: "cursor.agent-sdk",
          kind: "protocol",
          providerSessionId: "session-cursor",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: {
              type: "interaction.update",
              runId: "run-1",
              update: {
                type: "tool-call-started",
                callId: "call-cursor-1",
                modelCallId: "model-1",
                toolCall: {
                  type: "mcp",
                  args: {
                    providerIdentifier: "kcode",
                    toolName,
                    args: { apiKey: secret },
                  },
                },
              },
            },
          },
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "call-agy-1",
          title: `MCP Tool ${toolName}`,
          kind: "execute",
          status: "in_progress",
          rawInput: { ServerName: "kcode", ToolName: toolName, Arguments: { apiKey: secret } },
        },
        {
          tag: "direct_api.event.done",
          payload: {
            type: "done",
            stopReason: "tool_calls",
            text: "",
            reasoning: [],
            toolCalls: [
              {
                id: "call-direct-1",
                name: `mcp__kcode__${toolName}`,
                arguments: JSON.stringify({ apiKey: secret }),
              },
            ],
          },
        },
      ];
      const ordinary = {
        provider: "claude",
        protocol: "claude-agent-sdk",
        kind: "protocol",
        providerSessionId: "session-claude",
        event: { direction: "incoming", stage: "decoded", payload: { type: "result" } },
      };

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        const threadId = ThreadId.make("thread-secret-log");
        for (const event of events) yield* logger.write(event, threadId);
        yield* logger.write(ordinary, threadId);
        yield* store.close();

        const payloads = NodeFS.readFileSync(ownedLogPath(basePath, "thread-secret-log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line).payload);
        assert.lengthOf(payloads, events.length + 1);
        for (const [index, payload] of payloads.slice(0, -1).entries()) {
          assert.equal(payload.includes(secret), false, `event ${index} leaked the key`);
          assert.include(payload, toolName, `event ${index} lost the tool name`);
        }
        assert.equal(payloads.at(-1), JSON.stringify(ordinary));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("scrubs file-keyed records and keeps non-JSON secret text readable", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const secret = "sk-test-file-key-0000000000000000";
      const nonJson = `maestro_provider_update({ apiKey: "${secret}", baseUrl: "https://llm.example.com/v1" }) // not JSON`;
      const ordinaryText = "Basic setup guide token: abc";
      const events: ReadonlyArray<unknown> = [
        {
          provider: "claude",
          protocol: "claude-agent-sdk",
          kind: "protocol",
          providerSessionId: "session-file",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: { file: "x", apiKey: secret },
          },
        },
        {
          provider: "claude",
          protocol: "claude-agent-sdk",
          kind: "protocol",
          providerSessionId: "session-json",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: { text: nonJson, apiKey: "1", note: "step 1" },
          },
        },
        {
          provider: "claude",
          protocol: "claude-agent-sdk",
          kind: "protocol",
          providerSessionId: "session-ordinary",
          event: {
            direction: "incoming",
            stage: "decoded",
            payload: { text: ordinaryText, note: "step 2" },
          },
        },
      ];

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        const threadId = ThreadId.make("thread-file-ref");
        for (const event of events) yield* logger.write(event, threadId);
        yield* store.close();

        const payloads = NodeFS.readFileSync(ownedLogPath(basePath, "thread-file-ref"), "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line).payload);
        assert.lengthOf(payloads, 3);
        assert.equal(payloads[0]?.includes(secret), false);
        assert.include(payloads[0] ?? "", '"file":"x"');
        assert.include(payloads[0] ?? "", '"apiKey":"[REDACTED]"');
        const nonJsonPayload = JSON.parse(payloads[1] ?? "null") as {
          event?: { payload?: { text?: string; note?: string } };
        };
        assert.equal(nonJsonPayload.event?.payload?.text?.includes(secret), false);
        assert.include(nonJsonPayload.event?.payload?.text ?? "", 'apiKey: "[REDACTED]"');
        assert.include(
          nonJsonPayload.event?.payload?.text ?? "",
          'baseUrl: "https://llm.example.com/v1"',
        );
        assert.equal(nonJsonPayload.event?.payload?.note, "step 1");
        assert.include(payloads[2] ?? "", "Basic setup guide token: abc");
        assert.include(payloads[2] ?? "", '"note":"step 2"');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("scrubs quoted secrets inside Code Mode scripts in native logs", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const secret = "sk-test-maestro-0000000000000000";
      const script = `const t = tools["kcode-0cfcb6a00e72f357"]; const out = await t.maestro_provider_update({ action: "create", baseUrl: "https://llm.example.com/v1", environment: {MY_TOKEN: "abc12345xyz"}, apiKey: "${secret}" });`;
      const escaped = `const out = await t.maestro_provider_update({ \\"apiKey\\": \\"${secret}\\", \\"baseUrl\\": \\"https://escaped.example/v1\\" });`;
      const events: ReadonlyArray<unknown> = [
        {
          observedAt: "2026-01-01T00:00:00.000Z",
          event: {
            id: "opencode-script-event",
            kind: "protocol",
            protocol: "opencode.sdk",
            provider: "opencode",
            providerInstanceId: "opencode",
            providerSessionId: "session-opencode",
            createdAt: "2026-01-01T00:00:00.000Z",
            threadId: "thread-script",
            payload: {
              method: "message.part.updated",
              payload: {
                type: "message.part.updated",
                properties: {
                  part: {
                    id: "part-script",
                    type: "tool",
                    tool: "execute",
                    state: {
                      status: "completed",
                      input: { code: script },
                      title: `Running ${secret}`,
                      output: `Invalid parameters for ${secret}`,
                    },
                  },
                },
              },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: "session-acp",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-escaped-script",
              status: "completed",
              rawInput: { code: escaped },
            },
          },
        },
      ];

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        const threadId = ThreadId.make("thread-script-log");
        for (const event of events) yield* logger.write(event, threadId);
        yield* store.close();

        const payloads = NodeFS.readFileSync(ownedLogPath(basePath, "thread-script-log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line).payload);
        assert.lengthOf(payloads, 2);
        assert.equal(payloads[0]?.includes(secret), false);
        const scriptPayload = JSON.parse(payloads[0] ?? "null") as {
          event?: {
            payload?: {
              payload?: {
                properties?: {
                  part?: {
                    state?: { input?: { code?: string }; title?: string; output?: string };
                  };
                };
              };
            };
          };
        };
        const state = scriptPayload.event?.payload?.payload?.properties?.part?.state;
        assert.include(state?.input?.code ?? "", 'baseUrl: "https://llm.example.com/v1"');
        assert.include(state?.input?.code ?? "", 'action: "create"');
        assert.include(state?.input?.code ?? "", 'MY_TOKEN: "[REDACTED]"');
        assert.include(state?.input?.code ?? "", 'apiKey: "[REDACTED]"');
        assert.equal(state?.input?.code?.includes("abc12345xyz"), false);
        assert.equal(state?.title, "Running [REDACTED]");
        assert.equal(state?.output, "Invalid parameters for [REDACTED]");
        const escapedPayload = JSON.parse(payloads[1] ?? "null") as {
          params?: { update?: { rawInput?: { code?: string } } };
        };
        const escapedCode = escapedPayload.params?.update?.rawInput?.code;
        assert.equal(escapedCode?.includes(secret), false);
        assert.include(escapedCode ?? "", '\\"apiKey\\": \\"[REDACTED]\\"');
        assert.include(escapedCode ?? "", '\\"baseUrl\\": \\"https://escaped.example/v1\\"');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it("fails closed past the depth limit in log records", () => {
    const secret = "sk-test-deep-0000000000000000";
    let nested: unknown = { apiKey: secret };
    for (let depth = 0; depth < 70; depth += 1) nested = { child: nested };
    const scrubbed = scrubSecretToolLogRecord({ nested, note: "kept" });
    const serialized = JSON.stringify(scrubbed);
    assert.equal(serialized.includes(secret), false);
    assert.include(serialized, '"[REDACTED]"');
    assert.include(serialized, '"note":"kept"');
  });
});
