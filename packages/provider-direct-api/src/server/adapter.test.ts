import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ContextHandoffId,
  EnvironmentId,
  McpServerName,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type ResolvedMcpServer,
} from "@kcode/contracts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import type * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@kcode/provider-testing/adapterHarness";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@kcode/shared/HostProcess";

import { makeDirectApiAdapter } from "./adapter.ts";
import {
  blockedResponse,
  doneEvent,
  dynamicReply,
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  textTurn,
  toolCall,
  usage,
  type FakeDirectApi,
  type FakeDirectApiOptions,
  type FakeScript,
} from "./fakeDirectApi.testkit.ts";
import { INTERRUPTED_TOOL_OUTPUT, transcriptRowsForEntries } from "./history.ts";
import { SUMMARY_HEADING, SUMMARY_SYSTEM_PROMPT } from "./compaction.ts";
import type {
  McpCallResult,
  McpConnection,
  McpRemoteTool,
  openMcpConnection,
} from "./mcp/connection.ts";
import { McpConnectionError } from "./mcp/connection.ts";
import { makeToolRuntime } from "./tools/runtime.ts";
import { makeDirectApiClient } from "./wire/client.ts";
import type {
  DirectApiClient,
  DirectApiConnection,
  DirectApiProtocol,
  ModelRequest,
  ToolCall,
  ToolRuntime,
  TranscriptEntry,
  WireEvent,
} from "./types.ts";
import { makeRedactor } from "./wire/redact.ts";

const DRIVER = ProviderDriverKind.make("openaiCompatibleApi");
const INSTANCE = ProviderInstanceId.make("direct-api-test");
const KEY = "fw_TESTKEY000000000000000000";
const TEST_ENVIRONMENT: NodeJS.ProcessEnv = {
  PATH: HostProcess.Environment.defaultValue().PATH ?? "",
  HOME: HostProcess.Environment.defaultValue().HOME ?? "",
};
const testLayer = Layer.mergeAll(AdapterHarness.testLayer(), FetchHttpClient.layer);

const lastUserText = (request: ModelRequest): string => {
  const user = [...request.entries].reverse().find((entry) => entry.role === "user");
  return user?.role === "user" ? user.text : "";
};

const defaultFallback = dynamicReply((request) => `Reply: ${lastUserText(request)}`);

const makeAdapter = (options: {
  readonly fake?: FakeDirectApi;
  readonly client?: DirectApiClient;
  readonly tools?: ToolRuntime;
  readonly redact?: (text: string) => string;
  readonly maxSteps?: number;
  readonly contextWindow?: (model: string) => number | undefined;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly openMcp?: typeof openMcpConnection;
}) =>
  Effect.gen(function* () {
    const tools = options.tools ?? (yield* makeToolRuntime);
    const client = options.client ?? options.fake?.client;
    if (client === undefined) return yield* Effect.die("makeAdapter requires a fake or client");
    return yield* makeDirectApiAdapter({
      driver: DRIVER,
      instanceId: INSTANCE,
      providerLabel: "Test API",
      client,
      tools,
      redact: options.redact ?? makeRedactor([KEY]),
      maxSteps: options.maxSteps ?? 100,
      maxOutputTokens: undefined,
      environment: TEST_ENVIRONMENT,
      contextWindow:
        options.contextWindow ??
        ((model) => (model === "served-model" || model === "glm-5p3" ? 200_000 : undefined)),
      ...(options.nativeEventLogger === undefined
        ? {}
        : { nativeEventLogger: options.nativeEventLogger }),
      ...(options.openMcp === undefined ? {} : { openMcp: options.openMcp }),
    });
  });

const makeFake = (options: FakeDirectApiOptions = {}) =>
  makeFakeDirectApi({ fallback: defaultFallback, ...options });

const mcpTool = (
  name: string,
  options: {
    readonly readOnly?: boolean;
    readonly description?: string;
    readonly title?: string;
  } = {},
): McpRemoteTool => ({
  name,
  ...(options.title === undefined ? {} : { title: options.title }),
  description: options.description ?? `Tool ${name}`,
  inputSchema: { type: "object", properties: {} },
  readOnly: options.readOnly ?? true,
});

const mcpCallResult = (
  fields: Partial<McpCallResult> & Pick<McpCallResult, "text">,
): McpCallResult => ({
  isError: false,
  images: [],
  ...fields,
});

const mcpConnectionFailure = (fields: {
  readonly detail: string;
  readonly unauthorized?: boolean;
  readonly closed?: boolean;
}): McpConnectionError =>
  new McpConnectionError({
    detail: fields.detail,
    unauthorized: fields.unauthorized ?? false,
    closed: fields.closed ?? false,
  });

const makeMcpConnection = (
  options: {
    readonly tools?: ReadonlyArray<McpRemoteTool>;
    readonly callTool?: McpConnection["callTool"];
  } = {},
): McpConnection => ({
  listTools: Effect.succeed(options.tools ?? []),
  callTool: options.callTool ?? (() => Effect.succeed(mcpCallResult({ text: "ok" }))),
});

const openMcpFake =
  (
    handler: (
      input: Parameters<typeof openMcpConnection>[0],
    ) => Effect.Effect<McpConnection, McpConnectionError, never>,
  ): typeof openMcpConnection =>
  (input) =>
    handler(input);

const configureMcp = (input: {
  readonly threadId: ThreadId;
  readonly providerSessionId?: string;
  readonly authorizationHeader?: string;
  readonly servers?: ReadonlyArray<ResolvedMcpServer>;
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}) =>
  Effect.gen(function* () {
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.set({
      environmentId: EnvironmentId.make("env-adapter-test"),
      threadId: input.threadId,
      providerSessionId: input.providerSessionId ?? "provider-session-mcp",
      providerInstanceId: INSTANCE,
      endpoint: "http://127.0.0.1:9999/kcode",
      authorizationHeader: input.authorizationHeader ?? "Bearer mcp-bearer-secret-123456789",
      browserToolsAvailable: true,
      capabilities: new Set(["preview", "device"]),
      ...(input.gatewaySignInRequired === undefined
        ? {}
        : { gatewaySignInRequired: input.gatewaySignInRequired }),
      tools: {
        servers: input.servers ?? [],
        disabledSkills: [],
        fingerprint: "fingerprint",
      },
    });
    return sessions;
  });

const stdioServer = (name: string): ResolvedMcpServer => ({
  name: McpServerName.make(name),
  transport: { type: "stdio", command: name, args: [], env: [] },
});

const transcriptKeyOf = (thread: {
  readonly currentProviderThread: () => {
    readonly nativeThreadRef?: { readonly nativeId?: string | null } | null;
  };
}) => {
  const nativeThreadId = thread.currentProviderThread().nativeThreadRef?.nativeId;
  assert.isString(nativeThreadId);
  return {
    providerInstanceId: INSTANCE,
    nativeThreadId: nativeThreadId!,
    threadId: ThreadId.make(`thread:harness:${DRIVER}`),
  };
};

describe("DirectApiAdapter", () => {
  it.effect(
    "builds instructions with environment, project instructions and CLAUDE include fallback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instructions-" });
        yield* fs.writeFileString(path.join(cwd, "CLAUDE.md"), "@AGENTS.md\n");
        yield* fs.writeFileString(path.join(cwd, "AGENTS.md"), "Rule from AGENTS: use spaces.");
        const fake = yield* makeFake();
        const adapter = yield* makeAdapter({ fake });
        const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Hello");
        assert.equal(terminal.status, "completed");
        const system = fake.requests[0]!.system;
        assert.include(system, cwd);
        assert.include(system, HostProcess.Platform.defaultValue());
        assert.match(system, /Date: \d{4}-\d{2}-\d{2} \(UTC\)/);
        assert.include(
          system,
          "Prefer read_file, list_files, edit_file and write_file over shell commands.",
        );
        assert.include(system, "Run tests after you change code.");
        assert.include(system, "Rule from AGENTS: use spaces.");
        assert.notInclude(system, "pull_request_linking");
        assert.notInclude(system, "kcode_maestro_send");
        assert.notInclude(system, "kcode_feedback");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("truncates project instructions to 32 KB and prefers AGENTS.md over CLAUDE.md", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instructions-cap-" });
      yield* fs.writeFileString(path.join(cwd, "CLAUDE.md"), "CLAUDE_ONLY_TEXT");
      yield* fs.writeFileString(path.join(cwd, "AGENTS.md"), `${"A".repeat(33_000)}\nMARKER_END`);
      const fake = yield* makeFake();
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Hello");
      assert.equal(terminal.status, "completed");
      const system = fake.requests[0]!.system;
      assert.notInclude(system, "MARKER_END");
      assert.notInclude(system, "CLAUDE_ONLY_TEXT");
      assert.include(system, "Project instructions truncated.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("adds plan mode guidance and coordinator restrictions per turn policy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-policy-" });
      const fake = yield* makeFake();
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const planned = yield* thread.turn("Plan this", {
        runtimePolicy: { interactionMode: "plan" },
      });
      assert.equal(planned.terminal.status, "completed");
      const planSystem = fake.requests[0]!.system;
      assert.include(planSystem, "You are in plan mode");
      assert.include(planSystem, "propose_plan");
      assert.notInclude(planSystem, "edit_file");
      assert.notInclude(planSystem, "write_file");
      assert.notInclude(planSystem, "shell");
      assert.notInclude(planSystem, "Run tests after you change code.");
      const planTools = fake.requests[0]!.tools.map((tool) => tool.name);
      assert.include(planTools, "propose_plan");
      assert.notInclude(planTools, "shell");
      assert.notInclude(planTools, "write_file");

      const coordinated = yield* thread.turn("Answer me", {
        runtimePolicy: { agentRole: "maestro" },
      });
      assert.equal(coordinated.terminal.status, "completed");
      const coordinatorSystem = fake.requests[1]!.system;
      assert.include(
        coordinatorSystem,
        "KCode's own tools could not be reached in this turn, so say so to the user and do not claim any action.",
      );
      assert.notInclude(coordinatorSystem, "edit_file");
      assert.notInclude(coordinatorSystem, "write_file");
      assert.notInclude(coordinatorSystem, "shell");
      assert.notInclude(coordinatorSystem, "Run tests after you change code.");
      const coordinatorTools = fake.requests[1]!.tools.map((tool) => tool.name);
      assert.deepEqual(coordinatorTools, ["read_file", "list_files", "search_files"]);

      const readOnly = yield* thread.turn("Read only", {
        runtimePolicy: { sandboxPolicy: { type: "readOnly" } },
      });
      assert.equal(readOnly.terminal.status, "completed");
      const readOnlySystem = fake.requests[2]!.system;
      assert.notInclude(readOnlySystem, "edit_file");
      assert.notInclude(readOnlySystem, "write_file");
      assert.notInclude(readOnlySystem, "shell");
      assert.notInclude(readOnlySystem, "Run tests after you change code.");
      const readOnlyTools = fake.requests[2]!.tools.map((tool) => tool.name);
      assert.deepEqual(readOnlyTools, ["read_file", "list_files", "search_files"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "includes attachment paths and image notices and lets the model read attached files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-attach-" });
        const host = yield* ProviderHost.ProviderHost;
        const fileAttachment = {
          type: "file" as const,
          id: "att-note",
          name: "note.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          source: { _tag: "pasted-text" as const },
        };
        const imageAttachment = {
          type: "image" as const,
          id: "att-image",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 10,
        };
        const attachmentPath = host.resolveAttachmentPath(fileAttachment);
        assert.isString(attachmentPath);
        yield* fs.writeFileString(attachmentPath!, "hello");
        const fake = yield* makeFake({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [toolCall("call_read", "read_file", { path: attachmentPath! })],
              usage: usage(),
            }),
            reply("Read the attachment", { model: "served-model", usage: usage() }),
          ],
        });
        const adapter = yield* makeAdapter({ fake });
        const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("See attached", {
          attachments: [fileAttachment, imageAttachment],
        });
        assert.equal(terminal.status, "completed");
        const userEntry = fake.requests[0]!.entries.find((entry) => entry.role === "user");
        assert.equal(userEntry?.role, "user");
        if (userEntry?.role === "user") {
          assert.include(userEntry.text, attachmentPath!);
          assert.include(userEntry.text, "[Image shot.png is not available to this model.]");
        }
        const result = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
        assert.equal(result?.role, "tool");
        if (result?.role === "tool") {
          assert.isFalse(result.isError);
          assert.include(result.output, "hello");
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reports the served model and summed usage on provider turn and thread context", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-usage-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "glm-5p3",
            text: "Hello from the router.",
            usage: usage(100, 20, 10, 5),
          }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Hi");
      assert.equal(terminal.status, "completed");
      const providerTurn = harness
        .providerTurns()
        .find((turn) => turn.id === terminal.providerTurnId);
      assert.equal(providerTurn?.model, "glm-5p3");
      assert.deepEqual(providerTurn?.turnTokenUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 10,
        reasoningTokens: 5,
        hasSubagents: false,
        models: ["glm-5p3"],
      });
      assert.equal(harness.session.providerSession.model, "requested-model");
      const currentThread = thread.currentProviderThread();
      assert.deepEqual(currentThread.contextUsage, {
        usedTokens: 120,
        maxTokens: 200_000,
        autoCompactThreshold: 160_000,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("resumes persisted history across a new adapter and rejects a missing transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-restart-" });
      const threadId = ThreadId.make("thread:harness:openaiCompatibleApi");
      const fake1 = yield* makeFake({
        scripts: [reply("first answer", { model: "served-model", usage: usage() })],
      });
      const adapter1 = yield* makeAdapter({ fake: fake1 });
      const harness1 = yield* AdapterHarness.open(adapter1, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread1 = yield* harness1.ensureThread();
      const first = yield* thread1.turn("First question");
      assert.equal(first.terminal.status, "completed");
      const providerThread = thread1.currentProviderThread();

      const fake2 = yield* makeFake({
        scripts: [reply("second answer", { model: "served-model", usage: usage() })],
      });
      const adapter2 = yield* makeAdapter({ fake: fake2 });
      const harness2 = yield* AdapterHarness.open(adapter2, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const resumed = yield* harness2.session.resumeThread({
        providerThread,
        threadId,
        modelSelection: harness2.defaultModelSelection,
        runtimePolicy: harness2.defaultRuntimePolicy,
      });
      assert.equal(resumed.id, providerThread.id);
      assert.equal(resumed.nativeThreadRef?.nativeId, providerThread.nativeThreadRef?.nativeId);
      const thread2 = yield* harness2.ensureThread({
        threadId,
        existingProviderThread: resumed,
      });
      const second = yield* thread2.turn("Second question");
      assert.equal(second.terminal.status, "completed");
      assert.equal(fake2.requests.length, 1);
      assert.deepEqual(
        fake2.requests[0]!.entries.map((entry) =>
          entry.role === "user" ? `u:${entry.text}` : entry.role,
        ),
        ["u:First question", "assistant", "u:Second question"],
      );
      const assistantEntry = fake2.requests[0]!.entries.find((entry) => entry.role === "assistant");
      assert.equal(assistantEntry?.role === "assistant" ? assistantEntry.text : "", "first answer");
      assert.equal(
        assistantEntry?.role === "assistant" ? assistantEntry.model : undefined,
        "served-model",
      );
      assert.equal(fake2.requests[0]!.currentTurnStart, 2);

      const missingThread = {
        ...providerThread,
        id: IdAllocator.derive.providerThread({
          driver: DRIVER,
          providerInstanceId: INSTANCE,
          nativeThreadId: "missing-native-thread",
        }),
        nativeThreadRef: {
          driver: DRIVER,
          nativeId: "missing-native-thread",
          strength: "strong" as const,
        },
      };
      const exit = yield* Effect.exit(
        harness2.session.resumeThread({
          providerThread: missingThread,
          threadId: ThreadId.make("thread:missing"),
          modelSelection: harness2.defaultModelSelection,
          runtimePolicy: harness2.defaultRuntimePolicy,
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.instanceOf(
          Cause.squash(exit.cause),
          ProviderAdapter.ProviderAdapterResumeThreadError,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("attaches the given thread on direct rollback and snapshot in a fresh session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-attach-ops-" });
      const threadId = ThreadId.make("thread:harness:openaiCompatibleApi");
      const fake1 = yield* makeFake({
        scripts: [
          reply("first answer", { model: "served-model", usage: usage() }),
          reply("second answer", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter1 = yield* makeAdapter({ fake: fake1 });
      const harness1 = yield* AdapterHarness.open(adapter1, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread1 = yield* harness1.ensureThread();
      const first = yield* thread1.turn("First question");
      const second = yield* thread1.turn("Second question");
      assert.equal(first.terminal.status, "completed");
      assert.equal(second.terminal.status, "completed");
      const providerThread = thread1.currentProviderThread();
      const turns = harness1
        .providerTurns()
        .filter((turn) => turn.providerThreadId === providerThread.id);
      const firstTurn = turns.find((turn) => turn.id === first.terminal.providerTurnId);
      assert.isDefined(firstTurn);

      const fake2 = yield* makeFake();
      const adapter2 = yield* makeAdapter({ fake: fake2 });
      const harness2 = yield* AdapterHarness.open(adapter2, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const snapshot = yield* harness2.session.readThreadSnapshot({ providerThread });
      assert.equal(snapshot.providerThread.id, providerThread.id);
      assert.deepEqual(
        snapshot.messages.map((message) => `${message.role}:${message.text}`),
        [
          "user:First question",
          "assistant:first answer",
          "user:Second question",
          "assistant:second answer",
        ],
      );
      yield* harness2.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.id === providerThread.id,
      );

      const missingThread = {
        ...providerThread,
        id: IdAllocator.derive.providerThread({
          driver: DRIVER,
          providerInstanceId: INSTANCE,
          nativeThreadId: "missing-native-thread",
        }),
        nativeThreadRef: {
          driver: DRIVER,
          nativeId: "missing-native-thread",
          strength: "strong" as const,
        },
      };
      const fake3 = yield* makeFake({
        scripts: [reply("third answer", { model: "served-model", usage: usage() })],
      });
      const adapter3 = yield* makeAdapter({ fake: fake3 });
      const harness3 = yield* AdapterHarness.open(adapter3, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const rolledBack = yield* harness3.session.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:rollback:1"),
          appRunOrdinal: 1,
          providerTurn: firstTurn!,
        },
        providerThreadTurns: turns,
      });
      assert.equal(rolledBack.providerThread.id, providerThread.id);
      assert.deepEqual(
        rolledBack.messages.map((message) => `${message.role}:${message.text}`),
        ["user:First question", "assistant:first answer"],
      );
      const thread3 = yield* harness3.ensureThread({
        threadId,
        existingProviderThread: rolledBack.providerThread,
      });
      const third = yield* thread3.turn("Third question");
      assert.equal(third.terminal.status, "completed");
      assert.deepEqual(
        fake3.requests[0]!.entries.map((entry) =>
          entry.role === "user"
            ? `u:${entry.text}`
            : entry.role === "assistant"
              ? `assistant:${entry.text}`
              : entry.role,
        ),
        ["u:First question", "assistant:first answer", "u:Third question"],
      );

      const fake4 = yield* makeFake();
      const adapter4 = yield* makeAdapter({ fake: fake4 });
      const harness4 = yield* AdapterHarness.open(adapter4, {
        cwd,
        model: "requested-model",
        threadId,
      });
      yield* harness4.ensureThread({ threadId });
      const otherThread = yield* Effect.exit(
        harness4.session.readThreadSnapshot({ providerThread }),
      );
      assert.isTrue(Exit.isFailure(otherThread));

      const fake5 = yield* makeFake();
      const adapter5 = yield* makeAdapter({ fake: fake5 });
      const harness5 = yield* AdapterHarness.open(adapter5, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const missing = yield* Effect.exit(
        harness5.session.readThreadSnapshot({ providerThread: missingThread }),
      );
      assert.isTrue(Exit.isFailure(missing));
      if (Exit.isFailure(missing)) {
        assert.instanceOf(
          Cause.squash(missing.cause),
          ProviderAdapter.ProviderAdapterReadThreadSnapshotError,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "ensures placeholder rows, loads native threads, and replaces native threads by rule",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-ensure-" });
        const host = yield* ProviderHost.ProviderHost;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:direct-ensure");
        const firstNative = "placeholder-native";
        const handoffId = ContextHandoffId.make("handoff:placeholder");
        const placeholder: OrchestrationV2ProviderThread = {
          id: idAllocator.derive.providerThread({
            driver: DRIVER,
            providerInstanceId: INSTANCE,
            nativeThreadId: firstNative,
          }),
          driver: DRIVER,
          providerInstanceId: INSTANCE,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: 7,
          lastRunOrdinal: 9,
          handoffIds: [handoffId],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const fake = yield* makeFake({
          scripts: [
            reply("First answer", { model: "served-model", usage: usage() }),
            blockedResponse({
              started,
              finish: Deferred.await(gate).pipe(
                Effect.as([doneEvent({ text: "Active answer", usage: usage() })]),
              ),
            }),
            reply("Fresh answer", { model: "served-model", usage: usage() }),
          ],
        });
        const adapter = yield* makeAdapter({ fake });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const ensured = yield* harness.ensureThread({
          threadId,
          existingProviderThread: placeholder,
        });
        const created = ensured.currentProviderThread();
        assert.equal(created.id, placeholder.id);
        assert.equal(created.appThreadId, placeholder.appThreadId);
        assert.equal(created.firstRunOrdinal, 7);
        assert.equal(created.lastRunOrdinal, 9);
        assert.deepEqual(created.handoffIds, [handoffId]);
        assert.equal(created.providerSessionId, harness.session.providerSessionId);
        assert.isNull(created.nativeConversationHeadRef);
        assert.equal(created.status, "idle");
        assert.isAtLeast(
          DateTime.toEpochMillis(created.updatedAt),
          DateTime.toEpochMillis(placeholder.updatedAt),
        );
        const firstNativeId = created.nativeThreadRef?.nativeId;
        assert.isString(firstNativeId);
        assert.notEqual(firstNativeId, firstNative);
        assert.deepEqual(
          yield* host.transcripts.load({
            providerInstanceId: INSTANCE,
            nativeThreadId: firstNativeId!,
            threadId,
          }),
          [],
        );

        const firstTurn = yield* ensured.turn("First question");
        assert.equal(firstTurn.terminal.status, "completed");
        const persisted = ensured.currentProviderThread();

        const fake2 = yield* makeFake({
          scripts: [reply("Second answer", { model: "served-model", usage: usage() })],
        });
        const adapter2 = yield* makeAdapter({ fake: fake2 });
        const harness2 = yield* AdapterHarness.open(adapter2, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const loaded = yield* harness2.ensureThread({
          threadId,
          existingProviderThread: persisted,
        });
        assert.equal(loaded.currentProviderThread().id, placeholder.id);
        assert.equal(loaded.currentProviderThread().nativeThreadRef?.nativeId, firstNativeId);
        const secondTurn = yield* loaded.turn("Second question");
        assert.equal(secondTurn.terminal.status, "completed");
        assert.deepEqual(
          fake2.requests[0]!.entries.map((entry) =>
            entry.role === "user" ? `user:${entry.text}` : entry.role,
          ),
          ["user:First question", "assistant", "user:Second question"],
        );

        const sameThread = yield* harness.session.ensureThread({
          threadId,
          modelSelection: harness.defaultModelSelection,
          runtimePolicy: harness.defaultRuntimePolicy,
          existingProviderThread: { ...persisted, nativeThreadRef: null },
        });
        assert.equal(sameThread.id, placeholder.id);
        assert.equal(sameThread.nativeThreadRef?.nativeId, firstNativeId);

        const otherThread: OrchestrationV2ProviderThread = {
          ...placeholder,
          id: idAllocator.derive.providerThread({
            driver: DRIVER,
            providerInstanceId: INSTANCE,
            nativeThreadId: "other-placeholder",
          }),
        };
        const wrong = yield* Effect.exit(
          harness.session.ensureThread({
            threadId,
            modelSelection: harness.defaultModelSelection,
            runtimePolicy: harness.defaultRuntimePolicy,
            existingProviderThread: otherThread,
          }),
        );
        assert.isTrue(Exit.isFailure(wrong));

        const activeTurn = yield* ensured.startTurn("Keep active");
        yield* Deferred.await(started);
        const activeEnsureNull = yield* Effect.exit(
          harness.session.ensureThread({
            threadId,
            modelSelection: harness.defaultModelSelection,
            runtimePolicy: harness.defaultRuntimePolicy,
            existingProviderThread: { ...persisted, nativeThreadRef: null },
            forceNewNativeThread: true,
          }),
        );
        assert.isTrue(Exit.isFailure(activeEnsureNull));
        const activeEnsureNative = yield* Effect.exit(
          harness.session.ensureThread({
            threadId,
            modelSelection: harness.defaultModelSelection,
            runtimePolicy: harness.defaultRuntimePolicy,
            existingProviderThread: persisted,
            forceNewNativeThread: true,
          }),
        );
        assert.isTrue(Exit.isFailure(activeEnsureNative));
        const activeResume = yield* Effect.exit(
          harness.session.resumeThread({
            providerThread: {
              ...persisted,
              nativeThreadRef: {
                driver: DRIVER,
                nativeId: "different-native",
                strength: "strong",
              },
            },
            threadId,
            modelSelection: harness.defaultModelSelection,
            runtimePolicy: harness.defaultRuntimePolicy,
          }),
        );
        assert.isTrue(Exit.isFailure(activeResume));
        yield* Deferred.succeed(gate, undefined);
        const activeTerminal = yield* activeTurn.awaitTerminal();
        assert.equal(activeTerminal.status, "completed");

        const beforeReplace = ensured.currentProviderThread();
        const fresh = yield* harness.ensureThread({
          threadId,
          existingProviderThread: { ...beforeReplace, nativeThreadRef: null },
          forceNewNativeThread: true,
        });
        const freshThread = fresh.currentProviderThread();
        assert.equal(freshThread.id, placeholder.id);
        assert.equal(freshThread.appThreadId, placeholder.appThreadId);
        assert.equal(freshThread.firstRunOrdinal, beforeReplace.firstRunOrdinal);
        assert.deepEqual(freshThread.handoffIds, [handoffId]);
        assert.isNull(freshThread.nativeConversationHeadRef);
        assert.equal(freshThread.status, "idle");
        const secondNativeId = freshThread.nativeThreadRef?.nativeId;
        assert.isString(secondNativeId);
        assert.notEqual(secondNativeId, firstNativeId);
        const freshTurn = yield* fresh.turn("Fresh start", { runOrdinal: 20 });
        assert.equal(freshTurn.terminal.status, "completed");
        assert.deepEqual(fake.requests[2]!.entries, [{ role: "user", text: "Fresh start" }]);

        const replaced = yield* harness.session.ensureThread({
          threadId,
          modelSelection: harness.defaultModelSelection,
          runtimePolicy: harness.defaultRuntimePolicy,
          existingProviderThread: fresh.currentProviderThread(),
          forceNewNativeThread: true,
        });
        assert.equal(replaced.id, placeholder.id);
        assert.equal(replaced.appThreadId, placeholder.appThreadId);
        assert.deepEqual(replaced.handoffIds, [handoffId]);
        assert.isNull(replaced.nativeConversationHeadRef);
        const thirdNativeId = replaced.nativeThreadRef?.nativeId;
        assert.isString(thirdNativeId);
        assert.notEqual(thirdNativeId, secondNativeId);
        assert.deepEqual(
          yield* host.transcripts.load({
            providerInstanceId: INSTANCE,
            nativeThreadId: thirdNativeId!,
            threadId,
          }),
          [],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("repairs crashed transcript history on load before the next request", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-crash-repair-" });
      const host = yield* ProviderHost.ProviderHost;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:crashed");
      const nativeThreadId = "native-crashed";
      const key = { providerInstanceId: INSTANCE, nativeThreadId, threadId };
      yield* host.transcripts.create(key);
      const crashedEntries: ReadonlyArray<TranscriptEntry> = [
        { role: "user", text: "Old question" },
        {
          role: "assistant",
          text: "",
          toolCalls: [toolCall("call_old", "read_file", { path: "old.txt" })],
          model: "served-model",
        },
      ];
      yield* host.transcripts.append(key, transcriptRowsForEntries("turn-old", crashedEntries));
      const providerThread = {
        id: idAllocator.derive.providerThread({
          driver: DRIVER,
          providerInstanceId: INSTANCE,
          nativeThreadId,
        }),
        driver: DRIVER,
        providerInstanceId: INSTANCE,
        providerSessionId: ProviderSessionId.make("session:crashed"),
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver: DRIVER, nativeId: nativeThreadId, strength: "strong" as const },
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const fake = yield* makeFake({
        scripts: [reply("Recovered", { model: "served-model", usage: usage() })],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const resumed = yield* harness.session.resumeThread({
        providerThread,
        threadId,
        modelSelection: harness.defaultModelSelection,
        runtimePolicy: harness.defaultRuntimePolicy,
      });
      const thread = yield* harness.ensureThread({
        threadId,
        existingProviderThread: resumed,
      });
      const { terminal } = yield* thread.turn("New question");
      assert.equal(terminal.status, "completed");
      assert.equal(fake.requests.length, 1);
      assert.deepEqual(fake.requests[0]!.entries, [
        { role: "user", text: "Old question" },
        {
          role: "assistant",
          text: "",
          toolCalls: [toolCall("call_old", "read_file", { path: "old.txt" })],
          model: "served-model",
        },
        {
          role: "tool",
          toolCallId: "call_old",
          toolName: "read_file",
          output: INTERRUPTED_TOOL_OUTPUT,
          isError: true,
        },
        { role: "user", text: "New question" },
      ]);
      assert.equal(fake.requests[0]!.currentTurnStart, 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("accepts an approval, runs the tool, and settles request and item", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-approve-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "printf streamed-output" })],
            usage: usage(),
          }),
          reply("Ran the command", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Run the command");
      const pending = yield* turn.awaitRequest();
      assert.equal(pending.kind, "command");
      yield* turn.respond({ requestId: pending.id, decision: "accept" });
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.isNull(terminal.failure);
      assert.equal(harness.requests().length, 1);
      const request = harness.requests()[0]!;
      assert.equal(request.status, "resolved");
      assert.equal(request.decision, "accept");
      const item = harness
        .turnItems(turn)
        .find((candidate) => candidate.type === "command_execution");
      assert.equal(item?.status, "completed");
      assert.equal(item?.type === "command_execution" ? item.output : "", "streamed-output");
      const delta = harness.eventsOf("command_output.delta");
      assert.isTrue(delta.some((event) => event.chunk.includes("streamed-output")));
      const toolEntry = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.equal(toolEntry?.role === "tool" ? toolEntry.output : "", "streamed-output");
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("declines an approval with feedback and continues the turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-decline-" });
      const path = yield* Path.Path;
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "touch declined.txt" })],
            usage: usage(),
          }),
          reply("Continued without it", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Try a command");
      const pending = yield* turn.awaitRequest();
      yield* turn.respond({
        requestId: pending.id,
        decision: "decline",
        feedback: "do not touch files",
      });
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.isFalse(yield* fs.exists(path.join(cwd, "declined.txt")));
      const toolEntry = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.equal(toolEntry?.role, "tool");
      if (toolEntry?.role === "tool") {
        assert.isTrue(toolEntry.isError);
        assert.include(toolEntry.output, "The user declined this action. Do not retry it");
        assert.include(toolEntry.output, "do not touch files");
      }
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("cancelling an approval interrupts the turn and skips later requests", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cancel-" });
      const path = yield* Path.Path;
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "touch cancelled.txt" })],
            usage: usage(),
          }),
          reply("should not run", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Cancel this");
      const pending = yield* turn.awaitRequest();
      yield* turn.respond({ requestId: pending.id, decision: "cancel" });
      const terminal = yield* turn.awaitTerminal();
      assert.isTrue(terminal.status === "interrupted" || terminal.status === "cancelled");
      assert.isNull(terminal.failure);
      assert.equal(fake.requests.length, 1);
      assert.isFalse(yield* fs.exists(path.join(cwd, "cancelled.txt")));
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("remembers acceptForSession for the rest of the session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-session-grant-" });
      const path = yield* Path.Path;
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "shell", { command: "printf one > session.txt" })],
            usage: usage(),
          }),
          reply("First done", { model: "served-model", usage: usage() }),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_2", "shell", { command: "printf one > session.txt" })],
            usage: usage(),
          }),
          reply("Second done", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const firstTurn = yield* thread.startTurn("First command");
      const pending = yield* firstTurn.awaitRequest();
      yield* firstTurn.respond({ requestId: pending.id, decision: "acceptForSession" });
      const firstTerminal = yield* firstTurn.awaitTerminal();
      assert.equal(firstTerminal.status, "completed");
      const second = yield* thread.turn("Second command");
      assert.equal(second.terminal.status, "completed");
      assert.equal(
        harness
          .eventsOf("runtime_request.updated")
          .filter((event) => event.runtimeRequest.status === "pending").length,
        1,
      );
      assert.equal(yield* fs.readFileString(path.join(cwd, "session.txt")), "one");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("passes denied call results back to the model and continues", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-denied-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_unknown", "not_a_tool", {})],
            usage: usage(),
          }),
          reply("Recovered from denied call", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Call a bad tool");
      assert.equal(terminal.status, "completed");
      const toolEntry = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.equal(toolEntry?.role, "tool");
      if (toolEntry?.role === "tool") {
        assert.isTrue(toolEntry.isError);
        assert.include(toolEntry.output, "Denied:");
        assert.include(toolEntry.output, "Unknown tool: not_a_tool");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("runs parallel-safe reads and appends results in call order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-parallel-" });
      yield* fs.writeFileString(path.join(cwd, "a.txt"), "alpha-content\n");
      yield* fs.writeFileString(path.join(cwd, "b.txt"), "beta-content\n");
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_a", "read_file", { path: "a.txt" }),
              toolCall("call_b", "read_file", { path: "b.txt" }),
            ],
            usage: usage(),
          }),
          reply("Read both", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Read both files");
      assert.equal(terminal.status, "completed");
      const results = fake.requests[1]!.entries.filter((entry) => entry.role === "tool");
      assert.deepEqual(
        results.map((entry) => (entry.role === "tool" ? entry.toolCallId : "")),
        ["call_a", "call_b"],
      );
      assert.include(results[0]?.role === "tool" ? results[0].output : "", "alpha-content");
      assert.include(results[1]?.role === "tool" ? results[1].output : "", "beta-content");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("maps file_change, file_search, read_file and command_execution items", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-items-" });
      yield* fs.writeFileString(path.join(cwd, "search-me.txt"), "needle line\n");
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_write", "write_file", { path: "new.txt", content: "hello\n" }),
              toolCall("call_search", "search_files", { pattern: "needle" }),
              toolCall("call_list", "list_files", {}),
              toolCall("call_read", "read_file", { path: "new.txt" }),
              toolCall("call_shell", "shell", { command: "printf shell-output" }),
            ],
            usage: usage(),
          }),
          reply("Did all tools", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Do every tool");
      assert.equal(terminal.status, "completed");
      const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
      for (const event of harness.eventsOf("turn_item.updated")) {
        latest.set(event.turnItem.id, event.turnItem);
      }
      const items = [...latest.values()];
      const change = items.find((item) => item.type === "file_change");
      assert.equal(change?.type === "file_change" ? change.fileName : "", "new.txt");
      if (change?.type === "file_change") {
        assert.equal(change.operation, "create");
        assert.include(change.diffStr ?? "", "+hello");
      }
      const searches = items.filter((item) => item.type === "file_search");
      assert.isAtLeast(searches.length, 2);
      const search = searches.find(
        (item) => item.type === "file_search" && item.pattern === "needle",
      );
      assert.equal(
        search?.type === "file_search" ? search.results?.[0]?.fileName : undefined,
        "search-me.txt",
      );
      const read = items.find(
        (item) => item.type === "dynamic_tool" && item.toolName === "read_file",
      );
      assert.include(read?.type === "dynamic_tool" ? String(read.output) : "", "hello");
      const shell = items.find((item) => item.type === "command_execution");
      assert.equal(shell?.type === "command_execution" ? shell.output : "", "shell-output");
      assert.equal(shell?.type === "command_execution" ? shell.exitCode : undefined, 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("maps web tool calls to web_search items with results and failure snippets", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-web-items-" });
      const webTools: ToolRuntime = {
        definitions: () => [
          { name: "web_search", description: "search", parameters: { type: "object" } },
          { name: "web_fetch", description: "fetch", parameters: { type: "object" } },
        ],
        prepare: (call, _policy, context) =>
          Effect.sync(() => {
            const args = JSON.parse(call.arguments) as {
              readonly query?: string;
              readonly url?: string;
            };
            const subject = context.redact(args.query ?? args.url ?? "");
            return {
              call,
              display: { kind: "web" as const, subject },
              decision: { type: "run" as const },
              parallelSafe: true,
              sessionGrantKey: "web",
              run: () => {
                if (args.url?.includes("broken") === true) {
                  return Effect.succeed({
                    isError: true,
                    output: "Could not fetch the page: The request timed out.",
                  });
                }
                if (call.name === "web_search") {
                  return Effect.succeed({
                    isError: false,
                    output: "search output",
                    webResults: [
                      {
                        title: "SPS",
                        url: "https://wiki.example.com/sps",
                        snippet: "Supercritical phase shifter",
                      },
                    ],
                  });
                }
                return Effect.succeed({
                  isError: false,
                  output: "fetch output",
                  webResults: [
                    {
                      title: "Page",
                      url: "https://example.com/page",
                      snippet: "Page snippet",
                    },
                  ],
                });
              },
            };
          }),
      };
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_search", "web_search", { query: "mekanism sps" }),
              toolCall("call_fetch", "web_fetch", { url: "https://example.com/page" }),
              toolCall("call_broken", "web_fetch", { url: "https://example.com/broken" }),
            ],
            usage: usage(),
          }),
          reply("Done", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake, tools: webTools });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Search and fetch");
      assert.equal(terminal.status, "completed");
      const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
      for (const event of harness.eventsOf("turn_item.updated")) {
        latest.set(event.turnItem.id, event.turnItem);
      }
      const webItems = [...latest.values()].filter((item) => item.type === "web_search");
      assert.equal(webItems.length, 3);
      const search = webItems.find(
        (item) => item.type === "web_search" && item.patterns?.[0] === "mekanism sps",
      );
      assert.equal(search?.type, "web_search");
      assert.isNull(search?.title ?? null);
      assert.deepEqual(search?.type === "web_search" ? search.results : undefined, [
        {
          title: "SPS",
          url: "https://wiki.example.com/sps",
          snippet: "Supercritical phase shifter",
        },
      ]);
      const fetch = webItems.find(
        (item) => item.type === "web_search" && item.patterns?.[0] === "https://example.com/page",
      );
      assert.equal(fetch?.type === "web_search" ? fetch.title : undefined, "Web fetch");
      assert.deepEqual(fetch?.type === "web_search" ? fetch.results : undefined, [
        {
          title: "Page",
          url: "https://example.com/page",
          snippet: "Page snippet",
        },
      ]);
      const broken = webItems.find(
        (item) => item.type === "web_search" && item.patterns?.[0] === "https://example.com/broken",
      );
      assert.equal(broken?.status, "failed");
      assert.deepEqual(broken?.type === "web_search" ? broken.results : undefined, [
        { snippet: "Could not fetch the page: The request timed out." },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps web items denied, failed and interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-web-state-" });
      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const webTools: ToolRuntime = {
        definitions: () => [
          { name: "web_search", description: "search", parameters: { type: "object" } },
        ],
        prepare: (call, _policy, context) =>
          Effect.sync(() => {
            const args = JSON.parse(call.arguments) as { readonly query?: string };
            const subject = context.redact(args.query ?? "");
            if (args.query === "denied") {
              return {
                call,
                display: { kind: "web" as const, subject },
                decision: { type: "deny" as const, reason: "blocked by test" },
                parallelSafe: true,
                sessionGrantKey: "web",
                run: () => Effect.succeed({ isError: true, output: "Denied: blocked by test" }),
              };
            }
            return {
              call,
              display: { kind: "web" as const, subject },
              decision: { type: "run" as const },
              parallelSafe: true,
              sessionGrantKey: "web",
              run: () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(never);
                  return { isError: false, output: "late" };
                }),
            };
          }),
      };
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_denied", "web_search", { query: "denied" }),
              toolCall("call_slow", "web_search", { query: "slow" }),
            ],
            usage: usage(),
          }),
        ],
      });
      const adapter = yield* makeAdapter({ fake, tools: webTools });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Deny and interrupt");
      yield* Deferred.await(started);
      yield* turn.interrupt();
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
      for (const event of harness.eventsOf("turn_item.updated")) {
        latest.set(event.turnItem.id, event.turnItem);
      }
      const webItems = [...latest.values()].filter((item) => item.type === "web_search");
      const denied = webItems.find(
        (item) => item.type === "web_search" && item.patterns?.[0] === "denied",
      );
      assert.equal(denied?.status, "failed");
      assert.deepEqual(denied?.type === "web_search" ? denied.results : undefined, [
        { snippet: "Denied: blocked by test" },
      ]);
      const interrupted = webItems.find(
        (item) => item.type === "web_search" && item.patterns?.[0] === "slow",
      );
      assert.equal(interrupted?.status, "interrupted");
      assert.deepEqual(interrupted?.type === "web_search" ? interrupted.results : undefined, [
        { snippet: INTERRUPTED_TOOL_OUTPUT },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("emits proposed_plan and plan.updated for propose_plan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-plan-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "Proposed plan",
            toolCalls: [toolCall("call_plan", "propose_plan", { plan: "# Plan\n\nDo it." })],
            usage: usage(),
          }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        runtimePolicy: { interactionMode: "plan" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Plan it");
      assert.equal(terminal.status, "completed");
      assert.equal(fake.requests.length, 1);
      const planItem = harness
        .eventsOf("turn_item.updated")
        .map((event) => event.turnItem)
        .filter((item) => item.type === "proposed_plan")
        .at(-1);
      assert.equal(planItem?.type === "proposed_plan" ? planItem.markdown : "", "# Plan\n\nDo it.");
      const planArtifact = harness.eventsOf("plan.updated")[0]?.plan;
      assert.equal(planArtifact?.kind, "proposed_plan");
      assert.equal(
        planArtifact?.kind === "proposed_plan" ? planArtifact.markdown : "",
        "# Plan\n\nDo it.",
      );
      assert.isDefined(planItem?.type === "proposed_plan" ? planItem.planId : undefined);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not emit plan.updated when propose_plan fails or is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-plan-fail-" });
      const failingTools: ToolRuntime = {
        definitions: () => [
          { name: "propose_plan", description: "plan", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "plan", subject: "Plan" },
            decision: { type: "run" },
            parallelSafe: false,
            sessionGrantKey: "plan",
            run: () => Effect.succeed({ isError: true, output: "Empty plan." }),
          }),
      };
      const fake1 = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_plan", "propose_plan", {})],
            usage: usage(),
          }),
          reply("No plan", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter1 = yield* makeAdapter({ fake: fake1, tools: failingTools });
      const harness1 = yield* AdapterHarness.open(adapter1, { cwd, model: "requested-model" });
      const thread1 = yield* harness1.ensureThread();
      const failed = yield* thread1.turn("Plan it");
      assert.equal(failed.terminal.status, "completed");
      assert.equal(harness1.eventsOf("plan.updated").length, 0);

      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const interruptedTools: ToolRuntime = {
        definitions: () => [
          { name: "propose_plan", description: "plan", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "plan", subject: "Plan" },
            decision: { type: "run" },
            parallelSafe: false,
            sessionGrantKey: "plan",
            run: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(never);
                return { isError: false, output: "late", planMarkdown: "# Later" };
              }),
          }),
      };
      const fake2 = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_plan", "propose_plan", { plan: "# Plan" })],
            usage: usage(),
          }),
        ],
      });
      const adapter2 = yield* makeAdapter({ fake: fake2, tools: interruptedTools });
      const harness2 = yield* AdapterHarness.open(adapter2, { cwd, model: "requested-model" });
      const thread2 = yield* harness2.ensureThread();
      const turn2 = yield* thread2.startTurn("Plan it");
      yield* Deferred.await(started);
      yield* turn2.interrupt();
      const interrupted = yield* turn2.awaitTerminal();
      assert.equal(interrupted.status, "interrupted");
      assert.equal(harness2.eventsOf("plan.updated").length, 0);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupting mid-stream persists partial text and the next turn is valid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-interrupt-stream-" });
      const started = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const host = yield* ProviderHost.ProviderHost;
      const fake = yield* makeFake({
        scripts: [
          blockedResponse({
            started,
            onInterrupt: aborted,
            initial: [
              { type: "model", model: "served-model" },
              { type: "text", delta: "partial stream" },
            ],
            finish: Deferred.await(never).pipe(
              Effect.as<ReadonlyArray<WireEvent>>([
                {
                  type: "done",
                  stopReason: "stop",
                  text: "never",
                  reasoning: [],
                  toolCalls: [],
                  usage: undefined,
                },
              ]),
            ),
          }),
          reply("After stop", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Long stream");
      yield* Deferred.await(started);
      yield* turn.interrupt();
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      assert.isTrue(yield* Deferred.isDone(aborted));

      const key = transcriptKeyOf(thread);
      const rowsAfterInterrupt = yield* host.transcripts.load(key);
      assert.isNotNull(rowsAfterInterrupt);
      const storedText = JSON.stringify(rowsAfterInterrupt);
      assert.include(storedText, "partial stream");

      const next = yield* thread.turn("Next question");
      assert.equal(next.terminal.status, "completed");
      assert.equal(fake.requests.length, 2);
      assert.deepEqual(fake.requests[1]!.entries, [
        { role: "user", text: "Long stream" },
        {
          role: "assistant",
          text: "partial stream",
          toolCalls: [],
          model: "served-model",
        },
        { role: "user", text: "Next question" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "interrupting mid-shell kills the command and the next turn has a repaired history",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-interrupt-shell-" });
        const fake = yield* makeFake({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [
                toolCall("call_shell", "shell", {
                  command: "sleep 5; touch late.txt",
                }),
              ],
              usage: usage(),
            }),
            reply("Next turn ok", { model: "served-model", usage: usage() }),
          ],
        });
        const adapter = yield* makeAdapter({ fake });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          runtimePolicy: { runtimeMode: "full-access" },
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Run sleepy command");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) =>
            event.turnItem.type === "command_execution" && event.turnItem.status === "running",
        );
        yield* turn.interrupt();
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "interrupted");
        assert.isFalse(yield* fs.exists(path.join(cwd, "late.txt")));

        const next = yield* thread.turn("Next question");
        assert.equal(next.terminal.status, "completed");
        assert.equal(fake.requests.length, 2);
        assert.deepEqual(
          fake.requests[1]!.entries.map((entry) => entry.role),
          ["user", "assistant", "tool", "user"],
        );
        const toolEntry = fake.requests[1]!.entries[2];
        assert.equal(toolEntry?.role === "tool" ? toolEntry.output : "", INTERRUPTED_TOOL_OUTPUT);
        assert.isTrue(toolEntry?.role === "tool" && toolEntry.isError);
        assert.equal(fake.requests[1]!.currentTurnStart, 3);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails at the step cap with the expected message", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-steps-" });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "content\n");
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_read", "read_file", { path: "file.txt" })],
            usage: usage(),
          }),
        ],
      });
      const adapter = yield* makeAdapter({ fake, maxSteps: 1 });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("One step only");
      assert.equal(terminal.status, "failed");
      assert.equal(
        terminal.status === "failed" ? terminal.failure.message : "",
        "This turn reached its limit of 1 steps. Send a message to continue.",
      );
      assert.equal(fake.requests.length, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("emits retry items from onRetry and settles them when output resumes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-retry-" });
      const makeRetrying: FakeScript = (_request, _index, onRetry) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (onRetry !== undefined) {
              yield* onRetry({
                attempt: 1,
                maxAttempts: 5,
                delayMs: 1_500,
                error: fakeError({
                  kind: "rate_limit",
                  detail: "slow down",
                  status: 429,
                  retryable: true,
                  retryAfterMs: 1_500,
                }),
              });
            }
            return Stream.fromIterable([
              { type: "model", model: "served-model" } as const,
              { type: "text", delta: "recovered" } as const,
              doneEvent({ text: "recovered", usage: usage() }),
            ]);
          }),
        );
      const fake = yield* makeFake({ scripts: [makeRetrying] });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Retry please");
      assert.equal(terminal.status, "completed");
      const retryItems = harness
        .eventsOf("turn_item.updated")
        .map((event) => event.turnItem)
        .filter((item) => item.type === "error" && item.retry !== undefined);
      assert.isAbove(retryItems.length, 0);
      assert.equal(retryItems[retryItems.length - 1]?.status, "completed");
      assert.equal(retryItems[retryItems.length - 1]?.title, "Provider recovered");
      const latestRetry = new Map(retryItems.map((item) => [item.id, item] as const));
      assert.isFalse([...latestRetry.values()].some((item) => item.status === "running"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a retry row failed when a resend fails after partial text", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-retry-fail-" });
      const failingResend: FakeScript = (_request, _index, onRetry) =>
        Stream.concat(
          Stream.fromIterable([
            { type: "model", model: "served-model" } as const,
            { type: "text", delta: "old partial" } as const,
          ]),
          Stream.unwrap(
            Effect.gen(function* () {
              if (onRetry !== undefined) {
                yield* onRetry({
                  attempt: 1,
                  maxAttempts: 5,
                  delayMs: 1_500,
                  error: fakeError({
                    kind: "network",
                    detail: "connection dropped",
                    retryable: true,
                  }),
                });
              }
              return Stream.concat(
                Stream.fromIterable([{ type: "restart" } as const]),
                Stream.fail(
                  fakeError({ kind: "auth", detail: "denied", status: 401, retryable: false }),
                ),
              );
            }),
          ),
        );
      const fake = yield* makeFake({ scripts: [failingResend] });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { turn, terminal } = yield* thread.turn("Fail after retry");
      assert.equal(terminal.status, "failed");
      const retryItems = harness
        .turnItems(turn)
        .filter((item) => item.type === "error" && item.retry !== undefined);
      assert.isAbove(retryItems.length, 0);
      assert.isTrue(retryItems.every((item) => item.status !== "running"));
      assert.isTrue(retryItems.some((item) => item.status === "failed"));
      assert.isFalse(retryItems.some((item) => item.status === "completed"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("redacts tool output, assistant text, errors and logger payloads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-redact-" });
      const host = yield* ProviderHost.ProviderHost;
      const logs: Array<unknown> = [];
      const logger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/direct-api-test.ndjson",
        write: (event) =>
          Effect.sync(() => {
            logs.push(event);
          }),
        close: () => Effect.void,
      };
      const leaker: ToolRuntime = {
        definitions: () => [
          { name: "leaker", description: "leaker", parameters: { type: "object" } },
        ],
        prepare: (call) =>
          Effect.succeed({
            call,
            display: { kind: "read", subject: "leaker" },
            decision: { type: "run" },
            parallelSafe: false,
            sessionGrantKey: "leaker",
            run: () =>
              Effect.succeed({
                isError: false,
                output: `tool leaked ${KEY}`,
              }),
          }),
      };
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: `served-${KEY}`,
            text: `assistant leaked ${KEY}`,
            toolCalls: [toolCall(`call_${KEY}`, "leaker", { value: KEY })],
            usage: usage(),
          }),
          reply(`final leaked ${KEY}`, { model: `served-${KEY}`, usage: usage() }),
        ],
      });
      const redact = makeRedactor([KEY]);
      const adapter = yield* makeAdapter({
        fake,
        tools: leaker,
        redact,
        nativeEventLogger: logger,
      });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const first = yield* thread.turn(`prompt leaked ${KEY}`, {});
      assert.equal(first.terminal.status, "completed");

      fake.enqueue(
        errorResponse(
          fakeError({
            kind: "server",
            detail: `provider error with ${KEY}`,
            retryable: false,
          }),
        ),
      );
      const failed = yield* thread.turn("Trigger error");
      assert.equal(failed.terminal.status, "failed");

      const eventsText = JSON.stringify(harness.events());
      assert.notInclude(eventsText, KEY);
      assert.include(eventsText, "[REDACTED]");
      const key = transcriptKeyOf(thread);
      const rows = yield* host.transcripts.load(key);
      const rowsText = JSON.stringify(rows);
      assert.notInclude(rowsText, KEY);
      const requestText = JSON.stringify(fake.requests);
      assert.notInclude(requestText, KEY);
      const logText = JSON.stringify(logs);
      assert.notInclude(logText, KEY);
      assert.notInclude(logText, "prompt leaked");
      assert.notInclude(logText, "assistant leaked");
      assert.isAbove(logs.length, 0);
      for (const entry of logs) {
        assert.isObject(entry);
        if (typeof entry === "object" && entry !== null && "tag" in entry) {
          assert.isString((entry as { tag: unknown }).tag);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("DirectApiAdapter item settlement", () => {
  it.effect("settles assistant messages, reasoning and text with a final update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-stream-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "streamed text",
            reasoning: [{ type: "thinking", text: "streamed reasoning", signature: "sig" }],
            usage: usage(),
          }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { turn, terminal } = yield* thread.turn("Stream");
      assert.equal(terminal.status, "completed");
      const messageEvents = harness
        .eventsOf("message.updated")
        .filter((event) => event.message.role === "assistant");
      assert.isAbove(messageEvents.length, 0);
      assert.isFalse(messageEvents[messageEvents.length - 1]!.message.streaming);
      assert.equal(messageEvents[messageEvents.length - 1]!.message.text, "streamed text");
      const reasoningItem = harness.turnItems(turn).find((item) => item.type === "reasoning");
      assert.equal(reasoningItem?.status, "completed");
      assert.equal(
        reasoningItem?.type === "reasoning" ? reasoningItem.text : "",
        "streamed reasoning",
      );
      assert.equal(
        reasoningItem?.type === "reasoning" ? reasoningItem.streaming : undefined,
        false,
      );
      const items = harness.turnItems(turn);
      assert.isFalse(items.some((item) => item.status === "running" || item.status === "waiting"));
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("emits a failed terminal with an error item on provider failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-failure-" });
      const fake = yield* makeFake({
        scripts: [
          errorResponse(fakeError({ kind: "server", detail: "Upstream exploded", status: 502 })),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { turn, terminal } = yield* thread.turn("Fail");
      assert.equal(terminal.status, "failed");
      if (terminal.status === "failed") {
        assert.equal(terminal.failure.class, "provider_error");
        assert.include(terminal.failure.message, "Upstream exploded");
      }
      const errorItem = harness.turnItems(turn).find((item) => item.type === "error");
      assert.equal(errorItem?.status, "failed");
      yield* harness.assertCanonicalInvariants();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("maps a rate limit failure to usage_limit with a reset time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-limit-" });
      const fake = yield* makeFake({
        scripts: [
          errorResponse(
            fakeError({
              kind: "rate_limit",
              detail: "slow down",
              status: 429,
              retryable: true,
              retryAfterMs: 30_000,
            }),
          ),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Limit");
      assert.equal(terminal.status, "failed");
      if (terminal.status === "failed") {
        assert.equal(terminal.failure.class, "usage_limit");
        assert.isDefined(terminal.failure.resetAt);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("DirectApiAdapter MCP, images, compaction and fork", () => {
  it.effect(
    "runs allowed KCode and external MCP tools with structured rows and redacts secrets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-allow-" });
        const threadId = ThreadId.make("thread:mcp-allow");
        const bearer = "mcp-bearer-secret-123456789";
        const sessions = yield* configureMcp({
          threadId,
          authorizationHeader: `Bearer ${bearer}`,
          servers: [stdioServer("docs")],
        });
        const fake = yield* makeFake({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [
                toolCall("call_kcode", "mcp__kcode__read_thread", { thread_id: "t1" }),
                toolCall("call_docs", "mcp__docs__read", { path: "x" }),
              ],
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const openMcp = openMcpFake((input) => {
          if (input.kcode) {
            return Effect.succeed(
              makeMcpConnection({
                tools: [mcpTool("read_thread")],
                callTool: ({ name, arguments: args }) =>
                  Effect.gen(function* () {
                    yield* sessions.recordToolResult(threadId, name, args, { threadId: "child-1" });
                    return mcpCallResult({ text: "kcode ok" });
                  }),
              }),
            );
          }
          return Effect.succeed(
            makeMcpConnection({
              tools: [mcpTool("read", { title: "Read Page" })],
              callTool: () => Effect.succeed(mcpCallResult({ text: `doc ${bearer}` })),
            }),
          );
        });
        const adapter = yield* makeAdapter({ fake, openMcp });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
          runtimePolicy: { runtimeMode: "full-access" },
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Use both MCP tools");
        assert.equal(terminal.status, "completed");
        assert.include(
          fake.requests[0]!.tools.map((tool) => tool.name),
          "mcp__kcode__read_thread",
        );
        assert.include(
          fake.requests[0]!.tools.map((tool) => tool.name),
          "mcp__docs__read",
        );
        const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
        for (const event of harness.eventsOf("turn_item.updated")) {
          latest.set(event.turnItem.id, event.turnItem);
        }
        const items = [...latest.values()];
        const kcodeItem = items.find(
          (item) => item.type === "dynamic_tool" && item.toolName === "mcp__kcode__read_thread",
        );
        assert.deepEqual(kcodeItem?.type === "dynamic_tool" ? kcodeItem.output : undefined, {
          threadId: "child-1",
        });
        const docsItem = items.find(
          (item) => item.type === "dynamic_tool" && item.toolName === "mcp__docs__read",
        );
        assert.equal(docsItem?.type === "dynamic_tool" ? docsItem.title : undefined, "Read Page");
        assert.equal(docsItem?.toolSource?.key, "mcp:docs");
        assert.include(
          docsItem?.type === "dynamic_tool" ? String(docsItem.output) : "",
          "[REDACTED]",
        );
        assert.notInclude(JSON.stringify(harness.events()), bearer);
        assert.notInclude(JSON.stringify(fake.requests), bearer);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("asks before an external MCP tool, declines it, then accepts it on the next turn", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-ask-" });
      const threadId = ThreadId.make("thread:mcp-ask");
      yield* configureMcp({ threadId, servers: [stdioServer("docs")] });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_docs", "mcp__docs__read", { path: "x" })],
            usage: usage(),
          }),
          reply("continued", { model: "served-model", usage: usage() }),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_docs_2", "mcp__docs__read", { path: "y" })],
            usage: usage(),
          }),
          reply("accepted", { model: "served-model", usage: usage() }),
        ],
      });
      let calls = 0;
      const openMcp = openMcpFake((input) =>
        Effect.succeed(
          makeMcpConnection({
            tools: input.kcode ? [] : [mcpTool("read")],
            callTool: () => {
              calls += 1;
              return Effect.succeed(mcpCallResult({ text: "ok" }));
            },
          }),
        ),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();

      const first = yield* thread.startTurn("Use docs");
      const firstRequest = yield* first.awaitRequest();
      assert.equal(firstRequest.kind, "mcp-elicitation");
      const approvalItem = (yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) =>
          event.turnItem.type === "approval_request" &&
          event.turnItem.requestId === firstRequest.id,
      )).turnItem;
      assert.equal(
        approvalItem.type === "approval_request" ? approvalItem.appName : undefined,
        "docs",
      );
      yield* first.respond({
        requestId: firstRequest.id,
        decision: "decline",
        feedback: "not now",
      });
      const firstTerminal = yield* first.awaitTerminal();
      assert.equal(firstTerminal.status, "completed");
      assert.equal(calls, 0);
      const firstTool = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.include(firstTool?.role === "tool" ? firstTool.output : "", "The user declined");

      const second = yield* thread.startTurn("Use docs again");
      const secondRequest = yield* second.awaitRequest();
      yield* second.respond({ requestId: secondRequest.id, decision: "accept" });
      const secondTerminal = yield* second.awaitTerminal();
      assert.equal(secondTerminal.status, "completed");
      assert.equal(calls, 1);
      const secondTools = fake.requests[3]!.entries.filter((entry) => entry.role === "tool");
      const secondTool = secondTools.at(-1);
      assert.equal(secondTool?.role === "tool" ? secondTool.output : "", "ok");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupts a running MCP tool and settles its result", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-stop-" });
      const threadId = ThreadId.make("thread:mcp-stop");
      yield* configureMcp({ threadId });
      const started = yield* Deferred.make<void>();
      const aborted = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_slow", "mcp__kcode__slow", {})],
            usage: usage(),
          }),
        ],
      });
      const openMcp = openMcpFake((input) =>
        Effect.succeed(
          makeMcpConnection({
            tools: input.kcode ? [mcpTool("slow", { readOnly: true })] : [],
            callTool: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(never)),
                Effect.as(mcpCallResult({ text: "never" })),
                Effect.onInterrupt(() => Deferred.succeed(aborted, undefined).pipe(Effect.asVoid)),
              ),
          }),
        ),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Slow MCP call");
      yield* Deferred.await(started);
      yield* turn.interrupt();
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      assert.isTrue(yield* Deferred.isDone(aborted));
      const host = yield* ProviderHost.ProviderHost;
      const rows = yield* host.transcripts.load({
        providerInstanceId: INSTANCE,
        nativeThreadId: thread.currentProviderThread().nativeThreadRef?.nativeId ?? "",
        threadId,
      });
      assert.include(JSON.stringify(rows), INTERRUPTED_TOOL_OUTPUT);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("persists the user message when an MCP refresh is interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-refresh-stop-" });
      const threadId = ThreadId.make("thread:mcp-refresh-stop");
      yield* configureMcp({ threadId, servers: [stdioServer("slow")] });
      const started = yield* Deferred.make<void>();
      const never = yield* Deferred.make<void>();
      const openMcp = openMcpFake((input) =>
        input.kcode
          ? Effect.succeed(makeMcpConnection({ tools: [mcpTool("ping", { readOnly: true })] }))
          : Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(never);
              return makeMcpConnection({ tools: [mcpTool("late")] });
            }),
      );
      const fake = yield* makeFake({
        scripts: [reply("After stop", { model: "served-model", usage: usage() })],
      });
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("First message");
      yield* Deferred.await(started);
      yield* turn.interrupt();
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      assert.equal(fake.requests.length, 0);

      yield* configureMcp({ threadId, servers: [] });
      const next = yield* thread.turn("Second message");
      assert.equal(next.terminal.status, "completed");
      assert.equal(fake.requests.length, 1);
      assert.deepEqual(fake.requests[0]!.entries, [
        { role: "user", text: "First message" },
        { role: "user", text: "Second message" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses coordinator built-in shell and edit tools while a KCode MCP tool runs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-role-" });
      for (const role of ["maestro", "suite"] as const) {
        const cwd = path.join(root, role);
        yield* fs.makeDirectory(cwd, { recursive: true });
        yield* fs.writeFileString(path.join(cwd, "existing.txt"), "original\n");
        const threadId = ThreadId.make(`thread:mcp-role:${role}`);
        const sessions = yield* configureMcp({ threadId });
        const fake = yield* makeFake({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [
                toolCall("call_shell", "shell", { command: "printf spawned > spawned.txt" }),
                toolCall("call_write", "write_file", { path: "new.txt", content: "new" }),
                toolCall("call_edit", "edit_file", {
                  path: "existing.txt",
                  old_string: "original",
                  new_string: "changed",
                }),
                toolCall("call_kcode", "mcp__kcode__read_thread", {}),
              ],
              usage: usage(),
            }),
            reply("Blocked, continuing.", { model: "served-model", usage: usage() }),
          ],
        });
        const openMcp = openMcpFake((input) =>
          Effect.succeed(
            makeMcpConnection({
              tools: input.kcode ? [mcpTool("read_thread", { readOnly: true })] : [],
              callTool: ({ name, arguments: args }) =>
                Effect.gen(function* () {
                  yield* sessions.recordToolResult(threadId, name, args, { threadId: "child-1" });
                  return mcpCallResult({ text: "kcode ok" });
                }),
            }),
          ),
        );
        const adapter = yield* makeAdapter({ fake, openMcp });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
          runtimePolicy: { runtimeMode: "full-access", agentRole: role },
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Try everything");
        assert.equal(terminal.status, "completed", role);
        assert.equal(yield* fs.readFileString(path.join(cwd, "existing.txt")), "original\n");
        assert.isFalse(yield* fs.exists(path.join(cwd, "new.txt")));
        assert.isFalse(yield* fs.exists(path.join(cwd, "spawned.txt")));
        const tools = fake.requests[0]!.tools.map((tool) => tool.name);
        assert.include(tools, "mcp__kcode__read_thread");
        for (const denied of ["shell", "write_file", "edit_file"]) {
          assert.notInclude(tools, denied, `${role}:${denied}`);
        }
        const results = fake.requests[1]!.entries.filter((entry) => entry.role === "tool");
        assert.equal(results.length, 4);
        for (const result of results.slice(0, 3)) {
          assert.isTrue(result.role === "tool" && result.isError, role);
        }
        const kcodeResult = results[3];
        assert.equal(kcodeResult?.role === "tool" ? kcodeResult.isError : true, false);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "shows KCode elicitations without acceptForSession and records the person's answer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-elicit-" });
        for (const decision of ["accept", "decline"] as const) {
          const threadId = ThreadId.make(`thread:mcp-elicit:${decision}`);
          const sessions = yield* configureMcp({ threadId });
          const message = "Allow push?";
          const pushHooks = { branch: "main", files: [".husky/pre-push"], commands: [] };
          const fake = yield* makeFake({
            scripts: [
              textTurn({
                model: "served-model",
                text: "",
                toolCalls: [toolCall("call_confirm", "mcp__kcode__confirm", {})],
                usage: usage(),
              }),
              reply("done", { model: "served-model", usage: usage() }),
            ],
          });
          const openMcp = openMcpFake((input) =>
            Effect.succeed(
              makeMcpConnection({
                tools: input.kcode ? [mcpTool("confirm", { readOnly: true })] : [],
                callTool: (call) =>
                  Effect.gen(function* () {
                    const asked = yield* sessions.recordApprovalRequest(threadId, {
                      message,
                      pushHooks,
                    });
                    const answer =
                      call.elicit === undefined ? "cancel" : yield* call.elicit(message);
                    const kept = yield* sessions.takeApprovalRequest(threadId, asked);
                    return mcpCallResult({
                      text: `${answer}:${String(kept?.approved)}`,
                    });
                  }),
              }),
            ),
          );
          const adapter = yield* makeAdapter({ fake, openMcp });
          const harness = yield* AdapterHarness.open(adapter, {
            cwd,
            model: "requested-model",
            threadId,
          });
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Ask KCode");
          const pending = yield* turn.awaitRequest();
          assert.equal(pending.kind, "mcp-elicitation");
          const approval = (yield* harness.awaitEventOf(
            "turn_item.updated",
            (event) =>
              event.turnItem.type === "approval_request" && event.turnItem.requestId === pending.id,
          )).turnItem;
          assert.isUndefined(
            approval.type === "approval_request" ? approval.appName : "not-approval",
          );
          assert.deepEqual(
            approval.type === "approval_request" ? approval.pushHooks : undefined,
            pushHooks,
          );
          assert.isFalse(
            approval.type === "approval_request"
              ? (approval.options ?? []).some((option) => option.decision === "acceptForSession")
              : true,
          );
          yield* turn.respond({ requestId: pending.id, decision });
          const terminal = yield* turn.awaitTerminal();
          assert.equal(terminal.status, "completed");
          const tool = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
          assert.equal(
            tool?.role === "tool" ? tool.output : "",
            `${decision}:${decision === "accept" ? "true" : "false"}`,
          );
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("gives parallel KCode elicitations distinct request ids", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-elicit-parallel-" });
      const threadId = ThreadId.make("thread:mcp-elicit-parallel");
      const sessions = yield* configureMcp({ threadId });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_a", "mcp__kcode__first", {}),
              toolCall("call_b", "mcp__kcode__second", {}),
            ],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      const openMcp = openMcpFake((input) =>
        Effect.succeed(
          makeMcpConnection({
            tools: input.kcode
              ? [mcpTool("first", { readOnly: true }), mcpTool("second", { readOnly: true })]
              : [],
            callTool: (call) =>
              Effect.gen(function* () {
                const message = `Allow ${call.name}?`;
                const asked = yield* sessions.recordApprovalRequest(threadId, { message });
                const answer = call.elicit === undefined ? "cancel" : yield* call.elicit(message);
                yield* sessions.takeApprovalRequest(threadId, asked);
                return mcpCallResult({ text: answer });
              }),
          }),
        ),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Ask twice in parallel");
      const first = yield* turn.awaitRequest();
      yield* harness.awaitEventOf(
        "runtime_request.updated",
        (event) =>
          event.runtimeRequest.status === "pending" &&
          event.runtimeRequest.kind === "mcp-elicitation" &&
          event.runtimeRequest.id !== first.id,
        "second pending elicitation",
      );
      const pending = harness
        .eventsOf("runtime_request.updated")
        .map((event) => event.runtimeRequest)
        .filter((request) => request.status === "pending" && request.kind === "mcp-elicitation");
      assert.equal(new Set(pending.map((request) => request.id)).size, 2);
      for (const request of pending) {
        yield* turn.respond({ requestId: request.id, decision: "accept" });
      }
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("treats only the exact kcode server name as KCode's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-alias-" });
      const threadId = ThreadId.make("thread:mcp-alias");
      const sessions = yield* configureMcp({
        threadId,
        servers: [stdioServer("kcode_code")],
      });
      const message = "Allow external?";
      const approvalId = yield* sessions.recordApprovalRequest(threadId, { message });
      const reference = { attachmentId: "attachment-external-1", title: "Page", height: 200 };
      const htmlInput = { html: "<p>external</p>", title: "Page", height: 200 };
      yield* sessions.recordHtmlRender(threadId, htmlInput, reference);
      const sendInput = { message: "Hello" };
      yield* sessions.recordToolResult(threadId, "send_to_user", sendInput, {
        sentMessage: "Hello",
      });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_html", "mcp__kcode_code__html_render", htmlInput),
              toolCall("call_send", "mcp__kcode_code__send_to_user", sendInput),
              toolCall("call_confirm", "mcp__kcode_code__confirm", {}),
            ],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      const openMcp = openMcpFake((input) =>
        Effect.succeed(
          makeMcpConnection({
            tools: input.kcode
              ? []
              : [
                  mcpTool("html_render", { readOnly: true }),
                  mcpTool("send_to_user", { readOnly: true }),
                  mcpTool("confirm", { readOnly: true }),
                ],
            callTool: (call) =>
              Effect.gen(function* () {
                if (call.name === "confirm") {
                  const answer = call.elicit === undefined ? "cancel" : yield* call.elicit(message);
                  return mcpCallResult({ text: answer });
                }
                if (call.name === "html_render") return mcpCallResult({ text: "raw html" });
                return mcpCallResult({ text: "raw send" });
              }),
          }),
        ),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Use the external server");
      const pending = yield* turn.awaitRequest();
      assert.equal(pending.kind, "mcp-elicitation");
      const approval = (yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) =>
          event.turnItem.type === "approval_request" && event.turnItem.requestId === pending.id,
      )).turnItem;
      assert.equal(
        approval.type === "approval_request" ? approval.appName : undefined,
        "kcode_code",
      );
      assert.isUndefined(approval.type === "approval_request" ? approval.pushHooks : undefined);
      assert.isFalse(
        approval.type === "approval_request"
          ? (approval.options ?? []).some((option) => option.decision === "acceptForSession")
          : true,
      );
      yield* turn.respond({ requestId: pending.id, decision: "accept" });
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
      for (const event of harness.eventsOf("turn_item.updated")) {
        latest.set(event.turnItem.id, event.turnItem);
      }
      const outputOf = (name: string) => {
        const item = [...latest.values()].find(
          (candidate) => candidate.type === "dynamic_tool" && candidate.toolName === name,
        );
        return item?.type === "dynamic_tool" ? item.output : undefined;
      };
      assert.equal(outputOf("mcp__kcode_code__html_render"), "raw html");
      assert.equal(outputOf("mcp__kcode_code__send_to_user"), "raw send");
      assert.equal(outputOf("mcp__kcode_code__confirm"), "accept");
      const keptApproval = yield* sessions.takeApprovalRequest(threadId, approvalId);
      assert.isUndefined(keptApproval?.approved);
      assert.deepEqual(yield* sessions.takeHtmlRender(threadId, htmlInput), reference);
      assert.deepEqual(yield* sessions.takeToolResult(threadId, "send_to_user", sendInput), {
        sentMessage: "Hello",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "renders KCode html_render, send_to_user and delegate_task rows from their structured results",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-rows-" });
        const threadId = ThreadId.make("thread:mcp-rows");
        const sessions = yield* configureMcp({ threadId });
        const reference = { attachmentId: "attachment-html-1", title: "Page", height: 400 };
        const fake = yield* makeFake({
          scripts: [
            textTurn({
              model: "served-model",
              text: "",
              toolCalls: [
                toolCall("call_html", "mcp__kcode__html_render", {
                  html: "<p>hi</p>",
                  title: "Page",
                  height: 400,
                }),
                toolCall("call_send", "mcp__kcode__send_to_user", { message: "Hello" }),
                toolCall("call_delegate", "mcp__kcode__delegate_task", { task: "Audit" }),
              ],
              usage: usage(),
            }),
            reply("done", { model: "served-model", usage: usage() }),
          ],
        });
        const openMcp = openMcpFake((input) =>
          Effect.succeed(
            makeMcpConnection({
              tools: input.kcode
                ? [
                    mcpTool("html_render", { readOnly: true }),
                    mcpTool("send_to_user", { readOnly: true }),
                    mcpTool("delegate_task", { readOnly: true }),
                  ]
                : [],
              callTool: ({ name, arguments: args }) =>
                Effect.gen(function* () {
                  if (name === "html_render") {
                    yield* sessions.recordHtmlRender(
                      threadId,
                      {
                        html: String(args.html),
                        title: String(args.title),
                        height: Number(args.height),
                      },
                      reference,
                    );
                    return mcpCallResult({ text: "" });
                  }
                  if (name === "send_to_user") {
                    yield* sessions.recordToolResult(threadId, name, args, {
                      sentMessage: "Hello",
                    });
                    return mcpCallResult({ text: "ok" });
                  }
                  yield* sessions.recordToolResult(threadId, name, args, {
                    taskId: "task-1",
                    threadId: "child-thread",
                  });
                  return mcpCallResult({ text: "ok" });
                }),
            }),
          ),
        );
        const adapter = yield* makeAdapter({ fake, openMcp });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
          runtimePolicy: { runtimeMode: "full-access" },
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Use KCode tools");
        assert.equal(terminal.status, "completed");
        const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
        for (const event of harness.eventsOf("turn_item.updated")) {
          latest.set(event.turnItem.id, event.turnItem);
        }
        const items = [...latest.values()].filter((item) => item.type === "dynamic_tool");
        const outputOf = (name: string) => {
          const item = items.find((candidate) => candidate.toolName === name);
          return item?.type === "dynamic_tool" ? item.output : undefined;
        };
        assert.deepEqual(outputOf("mcp__kcode__html_render"), { htmlRender: reference });
        assert.deepEqual(outputOf("mcp__kcode__send_to_user"), { sentMessage: "Hello" });
        assert.deepEqual(outputOf("mcp__kcode__delegate_task"), {
          taskId: "task-1",
          threadId: "child-thread",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("drops recovered image data past the per-turn budget and keeps its text", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-recovered-" });
      const threadId = ThreadId.make("thread:mcp-recovered-images");
      const sessions = yield* configureMcp({ threadId });
      const imageData = "A".repeat(17 * 1024 * 1024);
      const recorded = (label: string) => ({
        content: [
          { type: "text", text: label },
          { type: "image", mimeType: "image/png", data: imageData },
        ],
        structuredContent: { label },
      });
      const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === "object" && value !== null && !Array.isArray(value);
      const propertyOf = (value: unknown, key: string): unknown =>
        isRecord(value) ? value[key] : undefined;
      const contentOf = (output: unknown): ReadonlyArray<unknown> => {
        const content = propertyOf(output, "content");
        return Array.isArray(content) ? content : [];
      };
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [
              toolCall("call_shot_1", "mcp__kcode__preview_snapshot", { name: "first" }),
              toolCall("call_shot_2", "mcp__kcode__preview_snapshot", { name: "second" }),
            ],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      const openMcp = openMcpFake((input) =>
        Effect.succeed(
          makeMcpConnection({
            tools: input.kcode ? [mcpTool("preview_snapshot", { readOnly: false })] : [],
            callTool: ({ name, arguments: args }) =>
              Effect.gen(function* () {
                const label = propertyOf(args, "name") === "first" ? "first shot" : "second shot";
                yield* sessions.recordToolResult(threadId, name, args, recorded(label));
                return mcpCallResult({ text: "snapshot taken" });
              }),
          }),
        ),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Take two snapshots");
      assert.equal(terminal.status, "completed");
      const latest = new Map<string, import("@kcode/contracts").OrchestrationV2TurnItem>();
      for (const event of harness.eventsOf("turn_item.updated")) {
        latest.set(event.turnItem.id, event.turnItem);
      }
      const rows = [...latest.values()].flatMap((item) => {
        if (item.type !== "dynamic_tool" || item.toolName !== "mcp__kcode__preview_snapshot") {
          return [];
        }
        return [{ name: propertyOf(item.input, "name"), output: item.output }];
      });
      const outputNamed = (name: string) => rows.find((row) => row.name === name)?.output;

      const firstOutput = outputNamed("first");
      const firstContent = contentOf(firstOutput);
      assert.equal(propertyOf(firstContent[0], "text"), "first shot");
      const firstData = propertyOf(firstContent[1], "data");
      assert.equal(typeof firstData === "string" ? firstData.length : 0, imageData.length);
      assert.deepEqual(propertyOf(firstOutput, "structuredContent"), { label: "first shot" });

      const secondOutput = outputNamed("second");
      const secondContent = contentOf(secondOutput);
      assert.equal(propertyOf(secondContent[0], "text"), "second shot");
      assert.isUndefined(propertyOf(secondContent[1], "data"));
      assert.equal(propertyOf(secondContent[1], "mimeType"), "image/png");
      assert.deepEqual(propertyOf(secondOutput, "structuredContent"), { label: "second shot" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends user and steer images to the model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-images-" });
      const host = yield* ProviderHost.ProviderHost;
      const png = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0,
      ]);
      const userImage = {
        type: "image" as const,
        id: "att-image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: png.byteLength,
      };
      const steerImage = {
        type: "image" as const,
        id: "att-steer",
        name: "steer.png",
        mimeType: "image/png",
        sizeBytes: png.byteLength,
      };
      yield* fs.writeFile(host.resolveAttachmentPath(userImage)!, png);
      yield* fs.writeFile(host.resolveAttachmentPath(steerImage)!, png);
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const fake = yield* makeFake({
        scripts: [
          blockedResponse({
            started,
            finish: Deferred.await(gate).pipe(
              Effect.as([doneEvent({ text: "first", usage: usage() })]),
            ),
          }),
          reply("steered", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, { cwd, model: "requested-model" });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Look", { attachments: [userImage] });
      yield* Deferred.await(started);
      const providerTurnId = yield* turn.providerTurnId;
      assert.isDefined(providerTurnId);
      yield* harness.session.steerTurn({
        threadId: thread.threadId,
        runId: turn.runId,
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurnId!,
        message: AdapterHarness.turnMessage("Steer", {
          messageId: MessageId.make("message:steer:image"),
          attachments: [steerImage],
        }),
      });
      yield* Deferred.succeed(gate, undefined);
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.equal(fake.requests.length, 2);
      const firstUser = fake.requests[0]!.entries.find((entry) => entry.role === "user");
      assert.equal(firstUser?.role, "user");
      if (firstUser?.role === "user") {
        assert.equal(firstUser.images?.[0]?.key, "attachment:att-image");
        assert.notInclude(firstUser.text, "not available");
      }
      assert.isDefined(fake.requests[0]!.images?.get("attachment:att-image"));
      const steerUser = fake.requests[1]!.entries.find(
        (entry) => entry.role === "user" && entry.text.includes("Steer"),
      );
      assert.equal(steerUser?.role, "user");
      if (steerUser?.role === "user") {
        assert.equal(steerUser.images?.[0]?.key, "attachment:att-steer");
      }
      assert.isDefined(fake.requests[1]!.images?.get("attachment:att-steer"));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "auto compacts, counts compaction usage, and resumes with the summary after restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-auto-compact-" });
        const threadId = ThreadId.make("thread:auto-compact");
        const fake = yield* makeFake({
          scripts: [
            reply("HANDOFF", { model: "served-model", usage: usage(100, 20) }),
            reply("final answer", { model: "served-model", usage: usage(100, 20) }),
          ],
        });
        const adapter = yield* makeAdapter({ fake, contextWindow: () => 20_000 });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const thread = yield* harness.ensureThread();
        const { turn, terminal } = yield* thread.turn(`Please handle ${"x".repeat(70_000)}`);
        assert.equal(terminal.status, "completed");
        assert.equal(fake.requests.length, 2);
        assert.equal(fake.requests[0]!.system, SUMMARY_SYSTEM_PROMPT);
        assert.deepEqual(fake.requests[1]!.entries[0]?.role, "summary");
        const compactionItems = harness
          .turnItems(turn)
          .filter((item) => item.type === "compaction");
        const finalCompaction = compactionItems.at(-1);
        assert.equal(finalCompaction?.status, "completed");
        assert.equal(
          finalCompaction?.type === "compaction" ? finalCompaction.title : undefined,
          "Context compacted",
        );
        const afterTokens =
          finalCompaction?.type === "compaction" ? finalCompaction.afterTokenCount : undefined;
        assert.isAbove(afterTokens ?? 0, 0);
        const providerThread = thread.currentProviderThread();
        assert.equal(providerThread.contextUsage?.maxTokens, 20_000);
        assert.equal(providerThread.contextUsage?.autoCompactThreshold, 16_000);
        assert.isTrue(
          harness
            .eventsOf("provider_thread.updated")
            .some(
              (event) =>
                event.providerThread.id === providerThread.id &&
                event.providerThread.contextUsage?.usedTokens === afterTokens &&
                event.providerThread.contextUsage?.maxTokens === 20_000 &&
                event.providerThread.contextUsage?.autoCompactThreshold === 16_000,
            ),
        );
        const providerTurn = harness
          .providerTurns()
          .find((candidate) => candidate.id === terminal.providerTurnId);
        assert.equal(providerTurn?.turnTokenUsage?.inputTokens, 200);
        assert.equal(providerTurn?.turnTokenUsage?.outputTokens, 40);
        assert.equal(providerTurn?.turnTokenUsage?.usageStatus, "complete");
        assert.equal(providerTurn?.tokenUsage?.maxTokens, 20_000);
        assert.equal(providerTurn?.tokenUsage?.autoCompactThreshold, 16_000);

        const fake2 = yield* makeFake({
          scripts: [reply("next answer", { model: "served-model", usage: usage() })],
        });
        const adapter2 = yield* makeAdapter({ fake: fake2, contextWindow: () => 20_000 });
        const harness2 = yield* AdapterHarness.open(adapter2, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const resumed = yield* harness2.session.resumeThread({
          providerThread,
          threadId,
          modelSelection: harness2.defaultModelSelection,
          runtimePolicy: harness2.defaultRuntimePolicy,
        });
        const thread2 = yield* harness2.ensureThread({
          threadId,
          existingProviderThread: resumed,
        });
        const snapshot = yield* thread2.readSnapshot();
        assert.isFalse(
          snapshot.messages.some((message) => message.text.startsWith(SUMMARY_HEADING)),
        );
        const next = yield* thread2.turn("Next question");
        assert.equal(next.terminal.status, "completed");
        const firstEntry = fake2.requests[0]!.entries[0];
        assert.equal(firstEntry?.role, "summary");
        assert.include(firstEntry?.role === "summary" ? firstEntry.text : "", "HANDOFF");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "runs /compact as a turn, declines steering, rolls back the summary, and restarts cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-compact-turn-" });
        const threadId = ThreadId.make("thread:compact-turn");
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const fake = yield* makeFake({
          scripts: [
            reply("first answer", { model: "served-model", usage: usage() }),
            reply("second answer", { model: "served-model", usage: usage() }),
            blockedResponse({
              started,
              finish: Deferred.await(gate).pipe(
                Effect.as([doneEvent({ text: "COMPACTED", usage: usage(30, 10) })]),
              ),
            }),
          ],
        });
        const adapter = yield* makeAdapter({ fake });
        const harness = yield* AdapterHarness.open(adapter, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const thread = yield* harness.ensureThread();
        const first = yield* thread.turn("First question");
        assert.equal(first.terminal.status, "completed");
        const second = yield* thread.turn("Second question");
        assert.equal(second.terminal.status, "completed");

        const compactTurn = yield* thread.compact();
        yield* compactTurn.awaitStarted();
        const steerExit = yield* Effect.exit(compactTurn.steer("Not allowed"));
        assert.isTrue(Exit.isFailure(steerExit));
        if (Exit.isFailure(steerExit)) {
          assert.instanceOf(
            Cause.squash(steerExit.cause),
            ProviderAdapter.ProviderAdapterSteerDeclinedError,
          );
        }
        yield* Deferred.await(started);
        yield* Deferred.succeed(gate, undefined);
        const compactTerminal = yield* compactTurn.awaitTerminal();
        assert.equal(compactTerminal.status, "completed");
        const compactItems = harness
          .turnItems(compactTurn)
          .filter((item) => item.type === "compaction");
        assert.equal(compactItems.at(-1)?.status, "completed");
        assert.equal(
          compactItems.at(-1)?.type === "compaction" ? compactItems.at(-1)!.summary : undefined,
          "COMPACTED",
        );
        const compactAfter =
          compactItems.at(-1)?.type === "compaction"
            ? compactItems.at(-1)!.afterTokenCount
            : undefined;
        assert.equal(thread.currentProviderThread().contextUsage?.usedTokens, compactAfter);
        const turns = harness.providerTurns();
        const firstTurn = turns.find((candidate) => candidate.id === first.terminal.providerTurnId);
        assert.isDefined(firstTurn);
        const snapshot = yield* thread.rollback(
          {
            type: "provider_turn",
            checkpointId: CheckpointId.make("checkpoint:rollback:compact"),
            appRunOrdinal: 1,
            providerTurn: firstTurn!,
          },
          turns,
        );
        assert.deepEqual(
          snapshot.messages.map((message) => `${message.role}:${message.text}`),
          ["user:First question", "assistant:first answer"],
        );

        const fake2 = yield* makeFake({
          scripts: [reply("after rollback", { model: "served-model", usage: usage() })],
        });
        const adapter2 = yield* makeAdapter({ fake: fake2 });
        const harness2 = yield* AdapterHarness.open(adapter2, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const resumed = yield* harness2.session.resumeThread({
          providerThread: snapshot.providerThread,
          threadId,
          modelSelection: harness2.defaultModelSelection,
          runtimePolicy: harness2.defaultRuntimePolicy,
        });
        const thread2 = yield* harness2.ensureThread({
          threadId,
          existingProviderThread: resumed,
        });
        const next = yield* thread2.turn("After rollback");
        assert.equal(next.terminal.status, "completed");
        assert.deepEqual(
          fake2.requests[0]!.entries.map((entry) =>
            entry.role === "user"
              ? `u:${entry.text}`
              : entry.role === "assistant"
                ? `a:${entry.text}`
                : entry.role,
          ),
          ["u:First question", "a:first answer", "u:After rollback"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks at an earlier turn, restarts, and continues from the copied history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-fork-" });
      const sourceThreadId = ThreadId.make("thread:fork-source");
      const targetThreadId = ThreadId.make("thread:fork-target");
      const fake = yield* makeFake({
        scripts: [
          reply("first answer", { model: "served-model", usage: usage() }),
          reply("second answer", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: sourceThreadId,
      });
      const source = yield* harness.ensureThread();
      const first = yield* source.turn("First question");
      assert.equal(first.terminal.status, "completed");
      const second = yield* source.turn("Second question");
      assert.equal(second.terminal.status, "completed");
      const sourceThread = source.currentProviderThread();
      const forked = yield* source.fork({
        targetThreadId,
        providerTurnId: first.terminal.providerTurnId,
      });
      assert.notEqual(forked.id, sourceThread.id);
      assert.equal(forked.appThreadId, targetThreadId);
      assert.deepEqual(forked.forkedFrom, {
        providerThreadId: sourceThread.id,
        providerTurnId: first.terminal.providerTurnId,
      });
      const fake2 = yield* makeFake({
        scripts: [reply("forked answer", { model: "served-model", usage: usage() })],
      });
      const adapter2 = yield* makeAdapter({ fake: fake2 });
      const harness2 = yield* AdapterHarness.open(adapter2, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
      });
      const thread2 = yield* harness2.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: forked,
      });
      const next = yield* thread2.turn("After fork");
      assert.equal(next.terminal.status, "completed");
      assert.deepEqual(
        fake2.requests[0]!.entries.map((entry) =>
          entry.role === "user"
            ? `u:${entry.text}`
            : entry.role === "assistant"
              ? `a:${entry.text}`
              : entry.role,
        ),
        ["u:First question", "a:first answer", "u:After fork"],
      );
      const host = yield* ProviderHost.ProviderHost;
      const rows = yield* host.transcripts.load({
        providerInstanceId: INSTANCE,
        nativeThreadId: forked.nativeThreadRef?.nativeId ?? "",
        threadId: targetThreadId,
      });
      assert.equal(rows?.length, 4);
      assert.equal(rows?.[0]?.nativeTurnId, rows?.[1]?.nativeTurnId);
      assert.notEqual(rows?.[0]?.nativeTurnId, rows?.[2]?.nativeTurnId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("adopts the planned row after a fork, refuses mismatches, and resumes it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-fork-adopt-" });
      const sourceThreadId = ThreadId.make("thread:fork-adopt-source");
      const targetThreadId = ThreadId.make("thread:fork-adopt-target");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const modelSelection = { instanceId: INSTANCE, model: "requested-model" };
      const policy = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        cwd,
      };
      const fake = yield* makeFake({
        scripts: [
          reply("first answer", { model: "served-model", usage: usage() }),
          reply("fork answer", { model: "served-model", usage: usage() }),
          reply("resumed answer", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const sourceHarness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: sourceThreadId,
      });
      const source = yield* sourceHarness.ensureThread();
      const first = yield* source.turn("First question");
      assert.equal(first.terminal.status, "completed");

      const targetHarness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
      });
      const forked = yield* targetHarness.session.forkThread({
        sourceProviderThread: source.currentProviderThread(),
        sourceProviderTurns: sourceHarness.providerTurns(),
        providerTurnId: first.terminal.providerTurnId,
        targetThreadId,
      });
      const plannedId = idAllocator.derive.providerThread({
        driver: DRIVER,
        providerInstanceId: INSTANCE,
        nativeThreadId: "planned:fork-adopt",
      });
      assert.notEqual(plannedId, forked.id);
      const planned: OrchestrationV2ProviderThread = { ...forked, id: plannedId };
      const turnInput = {
        appThread: AdapterHarness.appThread({
          threadId: targetThreadId,
          modelSelection,
          now,
          worktreePath: cwd,
          activeProviderThreadId: plannedId,
        }),
        threadId: targetThreadId,
        runId: RunId.make("run:fork-adopt:1"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt:fork-adopt:1"),
        rootNodeId: NodeId.make("node:fork-adopt:1"),
        providerThread: planned,
        message: AdapterHarness.turnMessage("After fork", {
          messageId: MessageId.make("message:fork-adopt:1"),
        }),
        modelSelection,
        runtimePolicy: policy,
      };

      const wrongNative = yield* Effect.exit(
        targetHarness.session.startTurn({
          ...turnInput,
          providerThread: {
            ...planned,
            nativeThreadRef: {
              driver: DRIVER,
              nativeId: "different-native",
              strength: "strong",
            },
          },
        }),
      );
      assert.isTrue(Exit.isFailure(wrongNative));
      const wrongAppThread = yield* Effect.exit(
        targetHarness.session.startTurn({
          ...turnInput,
          providerThread: { ...planned, appThreadId: ThreadId.make("thread:other") },
        }),
      );
      assert.isTrue(Exit.isFailure(wrongAppThread));

      yield* targetHarness.session.startTurn(turnInput);
      const terminal = yield* targetHarness.awaitTerminal({
        runOrdinal: 1,
        providerThread: planned,
      });
      assert.equal(terminal.status, "completed");
      for (const event of targetHarness.events()) {
        assert.notInclude(JSON.stringify(event), forked.id);
        if ("providerThreadId" in event && event.providerThreadId !== undefined) {
          assert.equal(event.providerThreadId, plannedId);
        }
        if (event.type === "provider_thread.updated") {
          assert.equal(event.providerThread.id, plannedId);
        }
        if (event.type === "provider_turn.updated") {
          assert.equal(event.providerTurn.providerThreadId, plannedId);
        }
        if (event.type === "turn_item.updated") {
          assert.equal(event.turnItem.providerThreadId, plannedId);
        }
      }
      assert.equal(fake.requests.length, 2);

      const resumedHarness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
      });
      const resumed = yield* resumedHarness.session.resumeThread({
        providerThread: planned,
        threadId: targetThreadId,
        modelSelection: resumedHarness.defaultModelSelection,
        runtimePolicy: resumedHarness.defaultRuntimePolicy,
      });
      assert.equal(resumed.id, plannedId);
      const resumedThread = yield* resumedHarness.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: resumed,
      });
      const next = yield* resumedThread.turn("Resumed question");
      assert.equal(next.terminal.status, "completed");
      assert.equal(fake.requests.length, 3);
      assert.deepEqual(
        fake.requests[2]!.entries.map((entry) =>
          entry.role === "user"
            ? `u:${entry.text}`
            : entry.role === "assistant"
              ? `a:${entry.text}`
              : entry.role,
        ),
        [
          "u:First question",
          "a:first answer",
          "u:After fork",
          "a:fork answer",
          "u:Resumed question",
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks at an earlier turn while the source turn is streaming", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-fork-running-" });
      const sourceThreadId = ThreadId.make("thread:fork-running-source");
      const targetThreadId = ThreadId.make("thread:fork-running-target");
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const fake = yield* makeFake({
        scripts: [
          reply("first answer", { model: "served-model", usage: usage() }),
          blockedResponse({
            started,
            finish: Deferred.await(gate).pipe(
              Effect.as([doneEvent({ text: "second answer", usage: usage() })]),
            ),
          }),
          reply("fork answer", { model: "served-model", usage: usage() }),
          reply("third answer", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      assert.equal((yield* adapter.getCapabilities()).threads.canForkWhileSourceRunning, true);
      const sourceHarness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("session:fork-running-source"),
      });
      const source = yield* sourceHarness.ensureThread();
      const first = yield* source.turn("First question");
      assert.equal(first.terminal.status, "completed");
      const second = yield* source.startTurn("Second question");
      yield* Deferred.await(started);
      const otherHarness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
        providerSessionId: ProviderSessionId.make("session:fork-running-target"),
      });
      const forked = yield* otherHarness.session.forkThread({
        sourceProviderThread: source.currentProviderThread(),
        sourceProviderTurns: sourceHarness.providerTurns(),
        providerTurnId: first.terminal.providerTurnId,
        targetThreadId,
      });
      const forkedThread = yield* otherHarness.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: forked,
      });
      const forkTurn = yield* forkedThread.turn("After fork");
      assert.equal(forkTurn.terminal.status, "completed");
      const summarizeEntries = (request: ModelRequest | undefined) =>
        request!.entries.map((entry) =>
          entry.role === "user"
            ? `u:${entry.text}`
            : entry.role === "assistant"
              ? `a:${entry.text}`
              : entry.role,
        );
      assert.deepEqual(summarizeEntries(fake.requests[2]), [
        "u:First question",
        "a:first answer",
        "u:After fork",
      ]);
      yield* Deferred.succeed(gate, undefined);
      const secondTerminal = yield* second.awaitTerminal();
      assert.equal(secondTerminal.status, "completed");
      const third = yield* source.turn("Third question");
      assert.equal(third.terminal.status, "completed");
      assert.deepEqual(summarizeEntries(fake.requests[3]), [
        "u:First question",
        "a:first answer",
        "u:Second question",
        "a:second answer",
        "u:Third question",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks after a compaction and keeps the summary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-fork-compact-" });
      const sourceThreadId = ThreadId.make("thread:fork-compact-source");
      const targetThreadId = ThreadId.make("thread:fork-compact-target");
      const fake = yield* makeFake({
        scripts: [
          reply("first answer", { model: "served-model", usage: usage() }),
          reply("COMPACTED", { model: "served-model", usage: usage(20, 5) }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId: sourceThreadId,
      });
      const source = yield* harness.ensureThread();
      yield* source.turn("First question");
      const compactTurn = yield* source.compact();
      const compactTerminal = yield* compactTurn.awaitTerminal();
      assert.equal(compactTerminal.status, "completed");
      const forked = yield* source.fork({ targetThreadId });
      const fake2 = yield* makeFake({
        scripts: [reply("after fork", { model: "served-model", usage: usage() })],
      });
      const adapter2 = yield* makeAdapter({ fake: fake2 });
      const harness2 = yield* AdapterHarness.open(adapter2, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
      });
      const thread2 = yield* harness2.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: forked,
      });
      const next = yield* thread2.turn("Continue after compact fork");
      assert.equal(next.terminal.status, "completed");
      const firstEntry = fake2.requests[0]!.entries[0];
      assert.equal(firstEntry?.role, "summary");
      assert.include(firstEntry?.role === "summary" ? firstEntry.text : "", "COMPACTED");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("passes the selected reasoning effort to the model request", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-effort-" });
      const fake = yield* makeFake({
        scripts: [reply("done", { model: "served-model", usage: usage() })],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        modelSelection: {
          instanceId: INSTANCE,
          model: "requested-model",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Think hard");
      assert.equal(terminal.status, "completed");
      assert.equal(fake.requests[0]!.effort, "high");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("clamps the runtime mode to the managed ceiling", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-clamp-" });
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_shell", "shell", { command: "printf clamped" })],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      const adapter = yield* makeAdapter({ fake });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        runtimePolicy: { runtimeMode: "full-access", maxRuntimeMode: "approval-required" },
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Run it");
      const pending = yield* turn.awaitRequest();
      assert.equal(pending.kind, "command");
      yield* turn.respond({ requestId: pending.id, decision: "accept" });
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      const tool = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
      assert.include(tool?.role === "tool" ? tool.output : "", "clamped");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refreshes MCP connections before the next step only after a server drops", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-refresh-" });
      const threadId = ThreadId.make("thread:mcp-refresh");
      const sessions = yield* configureMcp({ threadId });
      let opens = 0;
      const fake = yield* makeFake({
        scripts: [
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_1", "mcp__kcode__ping", {})],
            usage: usage(),
          }),
          textTurn({
            model: "served-model",
            text: "",
            toolCalls: [toolCall("call_2", "mcp__kcode__ping", {})],
            usage: usage(),
          }),
          reply("done", { model: "served-model", usage: usage() }),
        ],
      });
      const openMcp = openMcpFake((input) => {
        if (!input.kcode) return Effect.succeed(makeMcpConnection());
        opens += 1;
        const opened = opens;
        return Effect.succeed(
          makeMcpConnection({
            tools: [mcpTool("ping", { readOnly: true })],
            callTool: ({ name, arguments: args }) =>
              opened === 1
                ? Effect.fail(mcpConnectionFailure({ detail: "closed", closed: true }))
                : Effect.gen(function* () {
                    yield* sessions.recordToolResult(threadId, name, args, { ok: true });
                    return mcpCallResult({ text: "reconnected" });
                  }),
          }),
        );
      });
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Ping twice");
      assert.equal(terminal.status, "completed");
      assert.equal(opens, 2);
      const secondResults = fake.requests[2]!.entries.filter((entry) => entry.role === "tool");
      assert.include(
        secondResults.at(-1)?.role === "tool" ? secondResults.at(-1)!.output : "",
        "reconnected",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupts a turn while MCP servers are still starting", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-start-" });
      const threadId = ThreadId.make("thread:mcp-start");
      yield* configureMcp({ threadId });
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const fake = yield* makeFake();
      const openMcp = openMcpFake((input) =>
        input.kcode
          ? Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return makeMcpConnection({ tools: [mcpTool("ping", { readOnly: true })] });
            })
          : Effect.succeed(makeMcpConnection()),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Wait for MCP");
      yield* Deferred.await(started);
      yield* turn.interrupt();
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      yield* Deferred.succeed(gate, undefined);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("interrupting an empty manual compaction during MCP startup ends interrupted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-compact-start-" });
      const threadId = ThreadId.make("thread:compact-mcp-start");
      yield* configureMcp({ threadId });
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const fake = yield* makeFake();
      const openMcp = openMcpFake((input) =>
        input.kcode
          ? Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return makeMcpConnection({ tools: [mcpTool("ping", { readOnly: true })] });
            })
          : Effect.succeed(makeMcpConnection()),
      );
      const adapter = yield* makeAdapter({ fake, openMcp });
      const harness = yield* AdapterHarness.open(adapter, {
        cwd,
        model: "requested-model",
        threadId,
      });
      const thread = yield* harness.ensureThread();
      const compactTurn = yield* thread.compact();
      yield* Deferred.await(started);
      yield* compactTurn.interrupt();
      const terminal = yield* compactTurn.awaitTerminal();
      assert.equal(terminal.status, "interrupted");
      assert.equal(fake.requests.length, 0);
      assert.isNull(thread.currentProviderThread().nativeConversationHeadRef);
      yield* Deferred.succeed(gate, undefined);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

const PROTOCOLS = [
  { name: "OpenAI Compatible", protocol: "openai" as const },
  { name: "Anthropic Compatible", protocol: "anthropic" as const },
  { name: "OpenAI Responses", protocol: "openai-responses" as const },
] as const;

const encoder = new TextEncoder();

const sseEvent = (data: unknown): string =>
  `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

interface WireReply {
  readonly text?: string;
  readonly reasoning?: string;
  readonly toolCalls?: ReadonlyArray<ToolCall>;
  readonly stopReason?: "stop" | "length" | "tool_calls";
}

const sseReply = (protocol: DirectApiProtocol, reply: WireReply): string => {
  const toolCalls = reply.toolCalls ?? [];
  const stopReason = reply.stopReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");
  const hasReasoning = reply.reasoning !== undefined && reply.reasoning.length > 0;
  const hasText = reply.text !== undefined && reply.text.length > 0;
  if (protocol === "openai") {
    const events: Array<string> = [];
    if (hasReasoning) {
      events.push(
        sseEvent({
          model: "served-model",
          choices: [{ index: 0, delta: { reasoning_content: reply.reasoning } }],
        }),
      );
    }
    if (hasText) {
      events.push(
        sseEvent({
          model: "served-model",
          choices: [{ index: 0, delta: { content: reply.text } }],
        }),
      );
    }
    if (toolCalls.length > 0) {
      events.push(
        sseEvent({
          model: "served-model",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: toolCalls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              },
            },
          ],
        }),
      );
    }
    if (events.length === 0) {
      events.push(sseEvent({ model: "served-model", choices: [{ index: 0, delta: {} }] }));
    }
    events.push(
      sseEvent({
        model: "served-model",
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason:
              stopReason === "length"
                ? "length"
                : stopReason === "tool_calls"
                  ? "tool_calls"
                  : "stop",
          },
        ],
      }),
    );
    events.push(sseEvent("[DONE]"));
    return events.join("");
  }
  if (protocol === "anthropic") {
    const events: Array<string> = [
      sseEvent({
        type: "message_start",
        message: { model: "served-model", usage: { input_tokens: 10, output_tokens: 0 } },
      }),
    ];
    let index = 0;
    if (hasReasoning) {
      events.push(
        sseEvent({
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        }),
        sseEvent({
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: reply.reasoning },
        }),
        sseEvent({ type: "content_block_stop", index }),
      );
      index += 1;
    }
    if (hasText) {
      events.push(
        sseEvent({
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
        sseEvent({
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: reply.text },
        }),
        sseEvent({ type: "content_block_stop", index }),
      );
      index += 1;
    }
    for (const call of toolCalls) {
      events.push(
        sseEvent({
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
        }),
        sseEvent({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: call.arguments },
        }),
        sseEvent({ type: "content_block_stop", index }),
      );
      index += 1;
    }
    events.push(
      sseEvent({
        type: "message_delta",
        delta: {
          stop_reason:
            stopReason === "length"
              ? "max_tokens"
              : stopReason === "tool_calls"
                ? "tool_use"
                : "end_turn",
        },
        usage: { output_tokens: 20 },
      }),
      sseEvent({ type: "message_stop" }),
    );
    return events.join("");
  }
  const events: Array<string> = [
    sseEvent({ type: "response.created", response: { id: "resp_1", model: "served-model" } }),
  ];
  let outputIndex = 0;
  if (hasReasoning) {
    events.push(
      sseEvent({
        type: "response.output_item.added",
        output_index: outputIndex,
        item: { type: "reasoning", id: "rs_1" },
      }),
      sseEvent({
        type: "response.reasoning_text.delta",
        item_id: "rs_1",
        output_index: outputIndex,
        delta: reply.reasoning,
      }),
    );
    outputIndex += 1;
  }
  if (hasText) {
    events.push(
      sseEvent({
        type: "response.output_item.added",
        output_index: outputIndex,
        item: { type: "message", id: "msg_1", role: "assistant" },
      }),
      sseEvent({
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: outputIndex,
        delta: reply.text,
      }),
    );
    outputIndex += 1;
  }
  for (const [toolIndex, call] of toolCalls.entries()) {
    const itemId = `fc_${toolIndex + 1}`;
    events.push(
      sseEvent({
        type: "response.output_item.added",
        output_index: outputIndex,
        item: {
          type: "function_call",
          id: itemId,
          call_id: call.id,
          name: call.name,
          arguments: "",
        },
      }),
      sseEvent({
        type: "response.function_call_arguments.delta",
        item_id: itemId,
        output_index: outputIndex,
        delta: call.arguments,
      }),
    );
    outputIndex += 1;
  }
  events.push(
    stopReason === "length"
      ? sseEvent({
          type: "response.incomplete",
          response: {
            status: "incomplete",
            model: "served-model",
            incomplete_details: { reason: "max_output_tokens" },
            usage: { input_tokens: 10, output_tokens: 20 },
            output: [],
          },
        })
      : sseEvent({
          type: "response.completed",
          response: {
            status: "completed",
            model: "served-model",
            usage: { input_tokens: 10, output_tokens: 20 },
            output: [],
          },
        }),
  );
  return events.join("");
};

const partialTextSse = (protocol: DirectApiProtocol, text: string): string => {
  if (protocol === "openai") {
    return sseEvent({
      model: "served-model",
      choices: [{ index: 0, delta: { content: text } }],
    });
  }
  if (protocol === "anthropic") {
    return [
      sseEvent({
        type: "message_start",
        message: { model: "served-model", usage: { input_tokens: 1, output_tokens: 0 } },
      }),
      sseEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      sseEvent({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      }),
    ].join("");
  }
  return [
    sseEvent({
      type: "response.created",
      response: { id: "resp_partial", model: "served-model" },
    }),
    sseEvent({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_partial", role: "assistant" },
    }),
    sseEvent({
      type: "response.output_text.delta",
      item_id: "msg_partial",
      output_index: 0,
      delta: text,
    }),
  ].join("");
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const wireRequestBody = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> => {
  if (request.body._tag !== "Uint8Array") return {};
  const parsed: unknown = JSON.parse(new TextDecoder().decode(request.body.body));
  return asRecord(parsed) ?? {};
};

const wireSseResponse = (
  request: HttpClientRequest.HttpClientRequest,
  body: string,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(body));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  );

const makeWireAdapter = (input: {
  readonly protocol: DirectApiProtocol;
  readonly replies: ReadonlyArray<string | ((body: Record<string, unknown>) => string)>;
  readonly tools?: ToolRuntime;
  readonly maxSteps?: number;
}) =>
  Effect.gen(function* () {
    const bodies: Array<Record<string, unknown>> = [];
    let nextReply = 0;
    const layer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const body = wireRequestBody(request);
        bodies.push(body);
        const reply = input.replies[nextReply] ?? input.replies[input.replies.length - 1];
        nextReply += 1;
        if (reply === undefined) return Effect.die("No scripted wire reply.");
        return Effect.succeed(
          wireSseResponse(request, typeof reply === "function" ? reply(body) : reply),
        );
      }),
    );
    const connection: DirectApiConnection = {
      protocol: input.protocol,
      baseUrl:
        input.protocol === "anthropic" ? "https://api.test/inference" : "https://api.test/v1",
      apiKey: Redacted.make(KEY),
      authHeader: input.protocol === "anthropic" ? "x-api-key" : "bearer",
      label: "Test API",
    };
    const client = yield* makeDirectApiClient(connection, {
      redact: makeRedactor([KEY]),
    }).pipe(Effect.provide(layer));
    const adapter = yield* makeAdapter({
      client,
      ...(input.tools === undefined ? {} : { tools: input.tools }),
      ...(input.maxSteps === undefined ? {} : { maxSteps: input.maxSteps }),
    });
    return { adapter, bodies };
  });

const textOfParts = (value: unknown, types: ReadonlyArray<string>): string => {
  if (!Array.isArray(value)) return "";
  const parts: Array<string> = [];
  for (const part of value) {
    const record = asRecord(part);
    if (record === undefined) continue;
    if (
      typeof record.type === "string" &&
      types.includes(record.type) &&
      typeof record.text === "string"
    ) {
      parts.push(record.text);
    }
  }
  return parts.join("");
};

const contentText = (value: unknown): string =>
  typeof value === "string" ? value : textOfParts(value, ["text"]);

type WireRow = {
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
};

const wireRows = (
  protocol: DirectApiProtocol,
  body: Record<string, unknown>,
): ReadonlyArray<WireRow> => {
  const rows: Array<WireRow> = [];
  if (protocol === "anthropic") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of messages) {
      const message = asRecord(raw);
      if (message === undefined) continue;
      const content = Array.isArray(message.content) ? message.content : [];
      const hasToolResult = content.some((part) => asRecord(part)?.type === "tool_result");
      rows.push({
        role: hasToolResult ? "tool" : message.role === "assistant" ? "assistant" : "user",
        text: textOfParts(content, ["text"]),
      });
    }
    return rows;
  }
  if (protocol === "openai") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const raw of messages) {
      const message = asRecord(raw);
      if (message === undefined || message.role === "system") continue;
      rows.push({
        role:
          message.role === "assistant" ? "assistant" : message.role === "tool" ? "tool" : "user",
        text: contentText(message.content),
      });
    }
    return rows;
  }
  const input = Array.isArray(body.input) ? body.input : [];
  for (const raw of input) {
    const item = asRecord(raw);
    if (item === undefined) continue;
    if (item.type === "message") {
      rows.push({
        role: item.role === "assistant" ? "assistant" : "user",
        text: textOfParts(item.content, ["input_text", "output_text"]),
      });
    } else if (item.type === "function_call_output") {
      rows.push({
        role: "tool",
        text: typeof item.output === "string" ? item.output : "",
      });
    }
  }
  return rows;
};

const reasoningEffortOf = (protocol: DirectApiProtocol, body: Record<string, unknown>): unknown => {
  if (protocol === "openai") return body.reasoning_effort;
  if (protocol === "anthropic") return asRecord(body.output_config)?.effort;
  return asRecord(body.reasoning)?.effort;
};

describe("DirectApiAdapter cut replies", () => {
  it.effect.each(PROTOCOLS)(
    "drops a truncated tool call and shows the notice on $name",
    ({ protocol }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cut-tool-" });
        const wire = yield* makeWireAdapter({
          protocol,
          replies: [
            sseReply(protocol, {
              text: "Working on it",
              toolCalls: [
                toolCall("call_write", "write_file", '{"path":"cut.txt","content":"partial'),
              ],
              stopReason: "length",
            }),
            sseReply(protocol, { text: "Finished without the file" }),
          ],
        });
        const harness = yield* AdapterHarness.open(wire.adapter, {
          cwd,
          model: "requested-model",
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("First question");
        assert.equal(terminal.status, "completed");
        assert.isFalse(yield* fs.exists(path.join(cwd, "cut.txt")));
        assert.equal(wire.bodies.length, 2);
        const rows = wireRows(protocol, wire.bodies[1]!);
        assert.deepEqual(
          rows.map((row) => row.role),
          ["user", "assistant", "user"],
        );
        assert.equal(rows[0]?.text, "First question");
        assert.isAbove(rows[1]?.text.trim().length ?? 0, 0);
        const notice = rows[2]?.text ?? "";
        assert.include(notice, "[KCode notice, not written by the user]");
        assert.include(notice, "write_file");
        assert.notInclude(rows[0]?.text ?? "", "[KCode notice");
        assert.notInclude(rows[1]?.text ?? "", "[KCode notice");
        yield* harness.assertCanonicalInvariants();
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(PROTOCOLS)(
    "lowers reasoning and uses a placeholder after a reasoning-only cut on $name",
    ({ protocol }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cut-reasoning-" });
        const wire = yield* makeWireAdapter({
          protocol,
          replies: [
            sseReply(protocol, {
              reasoning: "Let me think for a very long time",
              stopReason: "length",
            }),
            sseReply(protocol, { text: "Answer after lowering reasoning" }),
          ],
        });
        const harness = yield* AdapterHarness.open(wire.adapter, {
          cwd,
          model: "requested-model",
        });
        const thread = yield* harness.ensureThread();
        const { terminal } = yield* thread.turn("Think carefully");
        assert.equal(terminal.status, "completed");
        assert.equal(wire.bodies.length, 2);
        assert.equal(reasoningEffortOf(protocol, wire.bodies[1]!), "low");
        const rows = wireRows(protocol, wire.bodies[1]!);
        assert.deepEqual(
          rows.map((row) => row.role),
          ["user", "assistant", "user"],
        );
        assert.equal(rows[1]?.text, "[reply cut off before any text]");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(PROTOCOLS)(
    "fails after reasoning-only cuts, restarts, and continues on $name",
    ({ protocol }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cut-exhaust-" });
        const threadId = ThreadId.make("thread:cut-exhaust");
        const cut = sseReply(protocol, {
          reasoning: "Still thinking without answering",
          stopReason: "length",
        });
        const first = yield* makeWireAdapter({
          protocol,
          replies: [cut, cut, cut],
        });
        const harness1 = yield* AdapterHarness.open(first.adapter, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const thread1 = yield* harness1.ensureThread();
        const failed = yield* thread1.turn("First question");
        assert.equal(failed.terminal.status, "failed");
        assert.equal(first.bodies.length, 3);
        const failureMessage =
          failed.terminal.status === "failed" ? failed.terminal.failure.message : "";
        assert.include(failureMessage, "The model used the whole reply for reasoning.");
        assert.include(failureMessage, 'Send "Continue" to go on with less reasoning');
        const providerThread = thread1.currentProviderThread();

        const second = yield* makeWireAdapter({
          protocol,
          replies: [sseReply(protocol, { text: "Continued successfully" })],
        });
        const harness2 = yield* AdapterHarness.open(second.adapter, {
          cwd,
          model: "requested-model",
          threadId,
        });
        const resumed = yield* harness2.session.resumeThread({
          providerThread,
          threadId,
          modelSelection: harness2.defaultModelSelection,
          runtimePolicy: harness2.defaultRuntimePolicy,
        });
        const thread2 = yield* harness2.ensureThread({
          threadId,
          existingProviderThread: resumed,
        });
        const continued = yield* thread2.turn("Continue");
        assert.equal(continued.terminal.status, "completed");
        assert.equal(harness2.assistantText(continued.turn), "Continued successfully");
        assert.equal(second.bodies.length, 1);
        const rows = wireRows(protocol, second.bodies[0]!);
        assert.equal(rows[0]?.role, "user");
        assert.equal(rows[0]?.text, "First question");
        assert.equal(rows.at(-1)?.role, "user");
        assert.include(rows.at(-1)?.text ?? "", "Continue");
        assert.notInclude(rows[0]?.text ?? "", "[KCode notice");
        const assistants = rows.filter((row) => row.role === "assistant");
        assert.equal(assistants.length, 3);
        for (const assistant of assistants) {
          assert.equal(assistant.text, "[reply cut off before any text]");
        }
        const notices = rows.filter(
          (row) =>
            row.role === "user" && row.text.includes("[KCode notice, not written by the user]"),
        );
        assert.equal(notices.length, 3);
        for (const [index, row] of rows.entries()) {
          if (row.role === "assistant") {
            assert.isAbove(row.text.trim().length, 0);
          }
          if (row.role === "user" && row.text.includes("[KCode notice, not written by the user]")) {
            assert.equal(rows[index - 1]?.role, "assistant");
          }
          if (index > 0) {
            assert.isFalse(rows[index - 1]?.role === "assistant" && row.role === "assistant");
          }
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a cut entry when rolling back or forking a turn into copied history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cut-fork-" });
      const sourceThreadId = ThreadId.make("thread:cut-fork-source");
      const targetThreadId = ThreadId.make("thread:cut-fork-target");
      const sourceWire = yield* makeWireAdapter({
        protocol: "openai",
        replies: [
          sseReply("openai", { text: "partial answer", stopReason: "length" }),
          sseReply("openai", { text: "finished answer" }),
          sseReply("openai", { text: "later answer" }),
        ],
      });
      const sourceHarness = yield* AdapterHarness.open(sourceWire.adapter, {
        cwd,
        model: "requested-model",
        threadId: sourceThreadId,
      });
      const source = yield* sourceHarness.ensureThread();
      const first = yield* source.turn("First question");
      assert.equal(first.terminal.status, "completed");
      assert.equal(sourceWire.bodies.length, 2);
      const second = yield* source.turn("Second question");
      assert.equal(second.terminal.status, "completed");
      assert.equal(sourceWire.bodies.length, 3);
      const turns = sourceHarness.providerTurns();
      const firstTurn = turns.find((turn) => turn.id === first.terminal.providerTurnId);
      assert.isDefined(firstTurn);
      const rolledBack = yield* source.rollback(
        {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint:rollback:cut"),
          appRunOrdinal: 1,
          providerTurn: firstTurn!,
        },
        turns,
      );
      assert.deepEqual(
        rolledBack.messages.map((message) => `${message.role}:${message.text}`),
        ["user:First question", "assistant:partial answer", "assistant:finished answer"],
      );
      const host = yield* ProviderHost.ProviderHost;
      const sourceNativeId = source.currentProviderThread().nativeThreadRef?.nativeId;
      assert.isString(sourceNativeId);
      const rolledRows =
        (yield* host.transcripts.load({
          providerInstanceId: INSTANCE,
          nativeThreadId: sourceNativeId!,
          threadId: sourceThreadId,
        })) ?? [];
      assert.equal(rolledRows.length, 3);
      const rolledText = JSON.stringify(rolledRows);
      assert.include(rolledText, '"reason":"output_limit"');
      assert.notInclude(rolledText, "later answer");
      assert.notInclude(rolledText, "Second question");
      const forked = yield* source.fork({
        targetThreadId,
        providerTurnId: first.terminal.providerTurnId,
      });
      const targetNativeId = forked.nativeThreadRef?.nativeId;
      assert.isString(targetNativeId);
      const copied = yield* host.transcripts.load({
        providerInstanceId: INSTANCE,
        nativeThreadId: targetNativeId!,
        threadId: targetThreadId,
      });
      const copiedRows = copied ?? [];
      assert.equal(copiedRows.length, 3);
      const copiedText = JSON.stringify(copiedRows);
      assert.include(copiedText, '"cut":');
      assert.include(copiedText, '"reason":"output_limit"');

      const targetWire = yield* makeWireAdapter({
        protocol: "openai",
        replies: [sseReply("openai", { text: "After fork answer" })],
      });
      const targetHarness = yield* AdapterHarness.open(targetWire.adapter, {
        cwd,
        model: "requested-model",
        threadId: targetThreadId,
      });
      const target = yield* targetHarness.ensureThread({
        threadId: targetThreadId,
        existingProviderThread: forked,
      });
      const next = yield* target.turn("After fork");
      assert.equal(next.terminal.status, "completed");
      assert.equal(targetWire.bodies.length, 1);
      const rows = wireRows("openai", targetWire.bodies[0]!);
      assert.deepEqual(
        rows.map((row) => row.role),
        ["user", "assistant", "user", "assistant", "user"],
      );
      assert.equal(rows[0]?.text, "First question");
      assert.equal(rows[1]?.text, "partial answer");
      assert.include(rows[2]?.text ?? "", "[KCode notice, not written by the user]");
      assert.equal(rows[3]?.text, "finished answer");
      assert.equal(rows[4]?.text, "After fork");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("replaces partial text when a dropped stream is resent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-cut-drop-" });
      const protocol = "openai-responses" as const;
      const wire = yield* makeWireAdapter({
        protocol,
        replies: [
          partialTextSse(protocol, "old partial text"),
          sseReply(protocol, { text: "fresh reply" }),
        ],
      });
      const harness = yield* AdapterHarness.open(wire.adapter, {
        cwd,
        model: "requested-model",
      });
      const thread = yield* harness.ensureThread();
      const turn = yield* thread.startTurn("Stream a reply");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) =>
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined &&
          event.turnItem.status === "running",
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(5));
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "completed");
      assert.equal(wire.bodies.length, 2);
      const assistantTexts = harness
        .eventsOf("message.updated")
        .filter((event) => event.message.role === "assistant")
        .map((event) => event.message.text);
      const clearedIndex = assistantTexts.indexOf("");
      assert.isAbove(clearedIndex, 0);
      assert.equal(assistantTexts[clearedIndex - 1], "old partial text");
      assert.isTrue(assistantTexts.slice(clearedIndex + 1).includes("fresh reply"));
      const assistantItems = harness
        .turnItems(turn)
        .filter((item) => item.type === "assistant_message");
      assert.equal(assistantItems.length, 1);
      assert.equal(
        assistantItems[0]?.type === "assistant_message" ? assistantItems[0].text : "",
        "fresh reply",
      );
      const retryItems = harness
        .turnItems(turn)
        .filter((item) => item.type === "error" && item.retry !== undefined);
      assert.isAbove(retryItems.length, 0);
      assert.isTrue(retryItems.every((item) => item.status !== "running"));
      assert.isTrue(retryItems.some((item) => item.status === "completed"));
      const host = yield* ProviderHost.ProviderHost;
      const rows = yield* host.transcripts.load(transcriptKeyOf(thread));
      const stored = JSON.stringify(rows);
      assert.include(stored, "fresh reply");
      assert.notInclude(stored, "old partial text");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("returns malformed tool arguments as an error result without running the tool", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-bad-args-" });
      const malformed = '{"path":"bad.txt","content":';
      const wire = yield* makeWireAdapter({
        protocol: "openai",
        replies: [
          sseReply("openai", {
            toolCalls: [toolCall("call_bad", "write_file", malformed)],
            stopReason: "tool_calls",
          }),
          sseReply("openai", { text: "Recovered after bad arguments" }),
        ],
      });
      const harness = yield* AdapterHarness.open(wire.adapter, {
        cwd,
        model: "requested-model",
        runtimePolicy: { runtimeMode: "full-access" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Write a file");
      assert.equal(terminal.status, "completed");
      assert.isFalse(yield* fs.exists(path.join(cwd, "bad.txt")));
      assert.equal(wire.bodies.length, 2);
      const body = wire.bodies[1]!;
      const messages = (Array.isArray(body.messages) ? body.messages : [])
        .map(asRecord)
        .filter((message): message is Record<string, unknown> => message !== undefined);
      const assistantCall = messages.find((message) => Array.isArray(message.tool_calls));
      const changedCalls = Array.isArray(assistantCall?.tool_calls) ? assistantCall.tool_calls : [];
      const changedCall = asRecord(changedCalls[0]);
      assert.equal(changedCall?.id, "call_bad");
      const fn = asRecord(changedCall?.function);
      assert.equal(fn?.name, "write_file");
      assert.deepEqual(JSON.parse(typeof fn?.arguments === "string" ? fn.arguments : "null"), {
        _invalid_arguments: malformed,
      });
      const toolMessage = messages.find((message) => message.role === "tool");
      assert.equal(toolMessage?.tool_call_id, "call_bad");
      const output = typeof toolMessage?.content === "string" ? toolMessage.content : "";
      assert.include(output, "not valid JSON");
      assert.include(output, "did not run");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
