import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  ContextHandoffId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@kcode/contracts";
import type * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@kcode/provider-testing/adapterHarness";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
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
import { makeToolRuntime } from "./tools/runtime.ts";
import type { ModelRequest, ToolRuntime, TranscriptEntry, WireEvent } from "./types.ts";
import { makeRedactor } from "./wire/redact.ts";

const DRIVER = ProviderDriverKind.make("openaiCompatibleApi");
const INSTANCE = ProviderInstanceId.make("direct-api-test");
const KEY = "fw_TESTKEY000000000000000000";
const TEST_ENVIRONMENT: NodeJS.ProcessEnv = {
  PATH: HostProcess.Environment.defaultValue().PATH ?? "",
  HOME: HostProcess.Environment.defaultValue().HOME ?? "",
};

const lastUserText = (request: ModelRequest): string => {
  const user = [...request.entries].reverse().find((entry) => entry.role === "user");
  return user?.role === "user" ? user.text : "";
};

const defaultFallback = dynamicReply((request) => `Reply: ${lastUserText(request)}`);

const makeAdapter = (options: {
  readonly fake: FakeDirectApi;
  readonly tools?: ToolRuntime;
  readonly redact?: (text: string) => string;
  readonly maxSteps?: number;
  readonly contextWindow?: (model: string) => number | undefined;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
}) =>
  Effect.gen(function* () {
    const tools = options.tools ?? (yield* makeToolRuntime);
    return yield* makeDirectApiAdapter({
      driver: DRIVER,
      instanceId: INSTANCE,
      providerLabel: "Test API",
      client: options.fake.client,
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
    });
  });

const makeFake = (options: FakeDirectApiOptions = {}) =>
  makeFakeDirectApi({ fallback: defaultFallback, ...options });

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
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
        "KCode's tools for threads, memory and Suites are not available with this provider yet. You can read files and answer; you cannot run commands, change files, or start threads.",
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
          assert.include(
            userEntry.text,
            "[Image attachment shot.png cannot be viewed with this provider yet.]",
          );
        }
        const result = fake.requests[1]!.entries.find((entry) => entry.role === "tool");
        assert.equal(result?.role, "tool");
        if (result?.role === "tool") {
          assert.isFalse(result.isError);
          assert.include(result.output, "hello");
        }
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
      });
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
        const freshTurn = yield* fresh.turn("Fresh start");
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
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
      }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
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
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
  );
});
