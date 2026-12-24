import { expect, it } from "@effect/vitest";
import {
  MAESTRO_PROJECT_ID,
  ProjectId,
  type ResolvedMcpServer,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import { OpenAICompatibleDriver } from "@kcode/provider-direct-api/server/driver";
import * as AdapterHarness from "@kcode/provider-testing/adapterHarness";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as MaestroMemory from "../maestro/MaestroMemory.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import {
  DIRECT_API_INSTANCE,
  FAKE_API_KEY,
  MODEL_NAME,
  type FakeModelServer,
  type ModelRequestRecord,
  httpServerConfig,
  makeThreadShell,
  processIsAlive,
  seedProject,
  seedSuite,
  seedSuiteMember,
  seedThread,
  startFakeModelServer,
  stdioFixturePath,
  stdioServerConfig,
  withDirectApiApp,
  withMockHttpMcp,
} from "./DirectApiMcp.testkit.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toolNamesOf = (record: ModelRequestRecord): ReadonlyArray<string> => {
  const tools = record.body.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool) => {
    if (!isRecord(tool) || !isRecord(tool.function)) return [];
    return typeof tool.function.name === "string" ? [tool.function.name] : [];
  });
};

const messagesOf = (record: ModelRequestRecord): ReadonlyArray<Record<string, unknown>> => {
  const messages = record.body.messages;
  if (!Array.isArray(messages)) return [];
  return messages.filter(isRecord);
};

const toolResultsOf = (record: ModelRequestRecord): ReadonlyArray<string> =>
  messagesOf(record).flatMap((message) =>
    message.role === "tool" && typeof message.content === "string" ? [message.content] : [],
  );

const systemTextOf = (record: ModelRequestRecord): string => {
  const system = messagesOf(record).find((message) => message.role === "system");
  return system !== undefined && typeof system.content === "string" ? system.content : "";
};

const createInstance = (modelServer: FakeModelServer) =>
  OpenAICompatibleDriver.create({
    instanceId: DIRECT_API_INSTANCE,
    displayName: "Fake Endpoint",
    accentColor: undefined,
    environment: [],
    enabled: true,
    config: {
      ...OpenAICompatibleDriver.defaultConfig(),
      baseUrl: modelServer.url,
      apiKey: FAKE_API_KEY,
    },
  });

const configureThreadSession = (input: {
  readonly threadId: ThreadId;
  readonly servers?: ReadonlyArray<ResolvedMcpServer>;
}) =>
  Effect.gen(function* () {
    const registry = yield* McpSessionRegistry.McpSessionRegistry;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const issued = yield* registry.issue({
      threadId: input.threadId,
      providerInstanceId: DIRECT_API_INSTANCE,
      browserToolsAvailable: false,
    });
    yield* sessions.set({
      ...issued.config,
      ...(input.servers === undefined
        ? {}
        : {
            tools: {
              servers: input.servers,
              disabledSkills: [],
              fingerprint: "direct-api-mcp-test-servers",
            },
          }),
    });
    return issued.config;
  });

const openHarness = (input: {
  readonly modelServer: FakeModelServer;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly scope?: Scope.Scope;
}) =>
  Effect.gen(function* () {
    const instance = yield* createInstance(input.modelServer);
    yield* configureThreadSession({ threadId: input.threadId });
    const open = AdapterHarness.open(instance.orchestrationAdapter, {
      cwd: input.cwd,
      model: MODEL_NAME,
      modelSelection: { instanceId: DIRECT_API_INSTANCE, model: MODEL_NAME },
      threadId: input.threadId,
      ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
    });
    const harness =
      input.scope === undefined
        ? yield* open
        : yield* open.pipe(Effect.provideService(Scope.Scope, input.scope));
    return { instance, harness, thread: yield* harness.ensureThread() };
  });

it.effect("project thread runs built-ins and project memory over the real KCode MCP server", () =>
  withDirectApiApp(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-project-" });
      const notePath = path.join(cwd, "note.txt");
      yield* fs.writeFileString(notePath, "original line\n");
      const projectId = ProjectId.make("project:direct-mcp-project");
      const threadId = ThreadId.make("thread:direct-mcp-project");
      yield* seedProject({ projectId, title: "Direct MCP Project", workspaceRoot: cwd });
      yield* seedThread(makeThreadShell({ threadId, projectId }));
      const modelServer = yield* startFakeModelServer([
        {
          toolCalls: [
            { id: "call_read", name: "read_file", arguments: { path: "note.txt" } },
            {
              id: "call_edit",
              name: "edit_file",
              arguments: {
                path: "note.txt",
                old_string: "original line",
                new_string: "edited line",
              },
            },
            {
              id: "call_search_tools",
              name: "mcp__kcode__tool_search",
              arguments: {
                query: "project_memory_write project_memory_search project_memory_read",
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_write",
              name: "mcp__kcode__project_memory_write",
              arguments: { key: "direct-mcp-fact", text: "Direct MCP fact." },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_search_memory",
              name: "mcp__kcode__project_memory_search",
              arguments: { query: "direct-mcp-fact" },
            },
            {
              id: "call_read_memory",
              name: "mcp__kcode__project_memory_read",
              arguments: { all: true },
            },
          ],
        },
        { text: "Project turn complete." },
      ]);
      const { harness, thread } = yield* openHarness({
        modelServer,
        threadId,
        cwd,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          projectKnowledge: true,
        },
      });
      const { terminal } = yield* thread.turn("Read, edit and remember a project fact.");
      expect(terminal.status).toBe("completed");
      expect(yield* fs.readFileString(notePath)).toBe("edited line\n");

      const projectTools = [
        "mcp__kcode__project_memory_write",
        "mcp__kcode__project_memory_search",
        "mcp__kcode__project_memory_read",
      ];
      const firstTools = toolNamesOf(modelServer.requests[0]!);
      expect(firstTools).toEqual(
        expect.arrayContaining(["read_file", "edit_file", "mcp__kcode__tool_search"]),
      );
      const afterSearchTools = toolNamesOf(modelServer.requests[1]!);
      const initialProjectTools = projectTools.filter((name) => firstTools.includes(name));
      const afterSearchProjectTools = projectTools.filter((name) =>
        afterSearchTools.includes(name),
      );
      expect(initialProjectTools).toEqual([]);
      expect(afterSearchProjectTools).toEqual(projectTools);
      for (const request of modelServer.requests) {
        const names = toolNamesOf(request);
        expect(names.some((name) => name.includes("suite_") || name.includes("maestro_"))).toBe(
          false,
        );
      }
      expect(toolResultsOf(modelServer.requests[3]!).join("\n")).toContain("Direct MCP fact.");

      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const entries = yield* knowledge.readMemories({ projectId });
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "direct-mcp-fact", text: "Direct MCP fact." }),
        ]),
      );
      expect(harness.events().some((event) => event.type === "turn.terminal")).toBe(true);
    }),
  ),
);

it.effect("coordinator threads use their own tools and refuse built-in shell and edits", () =>
  withDirectApiApp(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-coordinator-" });
      for (const role of ["suite", "maestro"] as const) {
        const cwd = path.join(root, role);
        yield* fs.makeDirectory(cwd, { recursive: true });
        yield* fs.writeFileString(path.join(cwd, "existing.txt"), "original\n");
        const threadId = ThreadId.make(`thread:direct-mcp-${role}`);
        const launchProjectId = ProjectId.make(`project:direct-mcp-launch-${role}`);
        yield* seedProject({
          projectId: launchProjectId,
          title: `Launch Target ${role}`,
          workspaceRoot: cwd,
        });
        yield* seedThread(
          makeThreadShell({
            threadId,
            projectId: role === "suite" ? SUITES_PROJECT_ID : MAESTRO_PROJECT_ID,
          }),
        );
        if (role === "suite") {
          yield* seedSuite({
            suiteId: "suite:direct-mcp-coordinator",
            title: "Coordinator Suite",
            goal: "Coordinate the work.",
            coordinatorThreadId: threadId,
          });
        }
        const toolsToCall = [
          {
            id: "call_shell",
            name: "shell",
            arguments: { command: "printf spawned > spawned.txt" },
          },
          { id: "call_write", name: "write_file", arguments: { path: "new.txt", content: "new" } },
          {
            id: "call_edit",
            name: "edit_file",
            arguments: {
              path: "existing.txt",
              old_string: "original",
              new_string: "changed",
            },
          },
          role === "suite"
            ? {
                id: "call_memory",
                name: "mcp__kcode__suite_memory_write",
                arguments: { key: "coordinator-fact", text: "Suite fact." },
              }
            : {
                id: "call_memory",
                name: "mcp__kcode__maestro_memory_write",
                arguments: { key: "coordinator-fact", text: "Maestro fact." },
              },
          ...(role === "maestro"
            ? [
                {
                  id: "call_wiki",
                  name: "mcp__kcode__suite_wiki_search",
                  arguments: { query: "anything" },
                },
              ]
            : []),
          {
            id: "call_launch",
            name: "mcp__kcode__kcode_thread_launch",
            arguments: {
              title: `Launched from ${role}`,
              projectId: launchProjectId,
              modelSelection: { instanceId: DIRECT_API_INSTANCE, model: MODEL_NAME },
              clientRequestId: `launch-${role}-1`,
            },
          },
          {
            id: "call_batch",
            name: "mcp__kcode__tool_batch",
            arguments: { calls: [{ name: "kcode_project_list", arguments: {} }] },
          },
        ];
        const modelServer = yield* startFakeModelServer([
          { toolCalls: toolsToCall },
          { text: "Coordinator done." },
        ]);
        const { harness, thread, instance } = yield* openHarness({
          modelServer,
          threadId,
          cwd,
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            agentRole: role,
          },
        });
        const { terminal } = yield* thread.turn("Try every tool.");
        expect(terminal.status, role).toBe("completed");
        expect(yield* fs.readFileString(path.join(cwd, "existing.txt")), role).toBe("original\n");
        expect(yield* fs.exists(path.join(cwd, "new.txt")), role).toBe(false);
        expect(yield* fs.exists(path.join(cwd, "spawned.txt")), role).toBe(false);

        const firstTools = toolNamesOf(modelServer.requests[0]!);
        expect(firstTools, role).toEqual(
          expect.arrayContaining(["mcp__kcode__kcode_thread_launch", "mcp__kcode__tool_batch"]),
        );
        expect(firstTools, role).toContain(
          role === "suite" ? "mcp__kcode__suite_memory_write" : "mcp__kcode__maestro_memory_write",
        );
        if (role === "maestro") {
          expect(firstTools, role).toContain("mcp__kcode__suite_wiki_search");
        }
        for (const denied of ["shell", "write_file", "edit_file"]) {
          expect(firstTools, `${role}:${denied}`).not.toContain(denied);
        }

        const results = toolResultsOf(modelServer.requests[1]!);
        expect(results.length, role).toBe(toolsToCall.length);
        const deniedResults = results.filter((result) => result.startsWith("Denied:"));
        expect(deniedResults.length, role).toBe(3);
        const toolItems = new Map(
          harness
            .eventsOf("turn_item.updated")
            .map((event) => [event.turnItem.id, event.turnItem] as const),
        );
        const failedBuiltIns = [...toolItems.values()].filter(
          (item) =>
            (item.type === "command_execution" || item.type === "file_change") &&
            item.status === "failed",
        );
        expect(failedBuiltIns.length, role).toBe(3);

        const toolOutputs = new Map(
          [...toolItems.values()]
            .filter((item) => item.type === "dynamic_tool")
            .map((item) => [item.toolName ?? "", item.output] as const),
        );
        const toolStatuses = new Map(
          [...toolItems.values()]
            .filter((item) => item.type === "dynamic_tool")
            .map((item) => [item.toolName ?? "", item.status] as const),
        );
        const memoryToolName =
          role === "suite" ? "mcp__kcode__suite_memory_write" : "mcp__kcode__maestro_memory_write";
        const memoryOutput = toolOutputs.get(memoryToolName);
        expect(memoryOutput, role).toBeDefined();
        expect(toolStatuses.get(memoryToolName), role).toBe("completed");
        const launchOutput = toolOutputs.get("mcp__kcode__kcode_thread_launch");
        expect(launchOutput, role).toBeDefined();
        expect(toolStatuses.get("mcp__kcode__kcode_thread_launch"), role).toBe("completed");
        if (role === "maestro") {
          expect(toolStatuses.get("mcp__kcode__suite_wiki_search"), role).toBe("completed");
        }
        const launchText =
          typeof launchOutput === "string" ? launchOutput : JSON.stringify(launchOutput);
        const parsedLaunch: unknown =
          typeof launchOutput === "string" ? JSON.parse(launchOutput) : launchOutput;
        const launchedThreadId =
          isRecord(parsedLaunch) && typeof parsedLaunch.threadId === "string"
            ? ThreadId.make(parsedLaunch.threadId)
            : undefined;
        expect(launchedThreadId, role).toBeDefined();
        expect(launchText, role).toContain("threadId");
        if (launchedThreadId !== undefined) {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const launchedShell = yield* threads.getThreadShell(launchedThreadId);
          expect(launchedShell, role).not.toBeNull();
          if (role === "suite") {
            const service = yield* SuiteService.SuiteService;
            const launchedSuite = yield* service.suiteOfThread({ threadId: launchedThreadId });
            expect(launchedSuite._tag, role).toBe("Some");
          }
        }
        const batchOutput = toolOutputs.get("mcp__kcode__tool_batch");
        const batchText =
          typeof batchOutput === "string" ? batchOutput : JSON.stringify(batchOutput);
        expect(toolStatuses.get("mcp__kcode__tool_batch"), role).toBe("completed");
        expect(batchText, role).toContain('"status":"ok"');

        if (role === "suite") {
          const service = yield* SuiteService.SuiteService;
          const suite = yield* service.suiteOfThread({ threadId });
          expect(suite._tag).toBe("Some");
          if (suite._tag === "Some") {
            const memories = yield* service.readMemories({ suiteId: suite.value.suite.id });
            expect(memories.length).toBeGreaterThan(0);
          }
        } else {
          const memory = yield* MaestroMemory.MaestroMemory;
          const entries = yield* memory.read({ query: "coordinator-fact" });
          expect(entries).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ key: "coordinator-fact", text: "Maestro fact." }),
            ]),
          );
        }
        expect(instance.instanceId).toBe(DIRECT_API_INSTANCE);
      }
    }),
  ),
);

it.effect("suite member thread sees suite and project tools with Suite-first system guidance", () =>
  withDirectApiApp(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-member-" });
      const projectId = ProjectId.make("project:direct-mcp-member");
      const threadId = ThreadId.make("thread:direct-mcp-member");
      yield* seedProject({ projectId, title: "Member Project", workspaceRoot: cwd });
      yield* seedThread(makeThreadShell({ threadId, projectId }));
      yield* seedSuite({
        suiteId: "suite:direct-mcp-member",
        title: "Member Suite",
        goal: "Ship the member work.",
        coordinatorThreadId: ThreadId.make("thread:direct-mcp-member-suite-agent"),
      });
      yield* seedSuiteMember({
        suiteId: "suite:direct-mcp-member",
        threadId,
        title: "Member thread",
      });
      const modelServer = yield* startFakeModelServer([
        {
          toolCalls: [
            {
              id: "call_search_tools",
              name: "mcp__kcode__tool_search",
              arguments: { query: "suite_memory_write project_memory_write" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_suite_write",
              name: "mcp__kcode__suite_memory_write",
              arguments: { key: "member-suite-fact", text: "Suite fact from member." },
            },
            {
              id: "call_project_write",
              name: "mcp__kcode__project_memory_write",
              arguments: { key: "member-project-fact", text: "Project fact from member." },
            },
          ],
        },
        { text: "Member done." },
      ]);
      const { harness, thread } = yield* openHarness({
        modelServer,
        threadId,
        cwd,
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          projectKnowledge: true,
        },
      });
      const { terminal } = yield* thread.turn("Record both facts.");
      expect(terminal.status).toBe("completed");
      expect(systemTextOf(modelServer.requests[0]!)).toContain("the Suite comes first");

      const afterSearchTools = toolNamesOf(modelServer.requests[1]!);
      expect(afterSearchTools).toContain("mcp__kcode__suite_memory_write");
      expect(afterSearchTools).toContain("mcp__kcode__project_memory_write");
      expect(afterSearchTools.some((name) => name.startsWith("mcp__kcode__suite_"))).toBe(true);
      expect(afterSearchTools.some((name) => name.startsWith("mcp__kcode__project_"))).toBe(true);
      expect(toolResultsOf(modelServer.requests[2]!).join("\n")).toContain("member-suite-fact");

      const suites = yield* SuiteService.SuiteService;
      const suite = yield* suites.suiteOfThread({ threadId });
      expect(suite._tag).toBe("Some");
      if (suite._tag === "Some") {
        const suiteMemories = yield* suites.readMemories({ suiteId: suite.value.suite.id });
        expect(suiteMemories).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              key: "member-suite-fact",
              text: "Suite fact from member.",
            }),
          ]),
        );
      }
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const projectMemories = yield* knowledge.readMemories({ projectId });
      expect(projectMemories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: "member-project-fact",
            text: "Project fact from member.",
          }),
        ]),
      );
      expect(harness.events().some((event) => event.type === "turn.terminal")).toBe(true);
    }),
  ),
);

it.effect(
  "external http and stdio MCP servers run in parallel, report errors, cancel on interrupt, and close",
  () =>
    withDirectApiApp(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-external-" });
          const pidFile = path.join(cwd, "pids.txt");
          const projectId = ProjectId.make("project:direct-mcp-external");
          const threadId = ThreadId.make("thread:direct-mcp-external");
          yield* seedProject({ projectId, title: "External MCP Project", workspaceRoot: cwd });
          yield* seedThread(makeThreadShell({ threadId, projectId }));

          yield* withMockHttpMcp((httpUrl, { started, cancelled }) =>
            Effect.gen(function* () {
              const modelServer = yield* startFakeModelServer([
                {
                  toolCalls: [
                    {
                      id: "call_hold_a",
                      name: "mcp__httpmock__hold",
                      arguments: { label: "a" },
                    },
                    {
                      id: "call_hold_b",
                      name: "mcp__httpmock__hold",
                      arguments: { label: "b" },
                    },
                    { id: "call_fail", name: "mcp__stdio__fail", arguments: {} },
                    {
                      id: "call_echo",
                      name: "mcp__stdio__echo",
                      arguments: { text: "hi" },
                    },
                  ],
                },
                { text: "External turn done." },
              ]);
              const instance = yield* createInstance(modelServer);
              const registry = yield* McpSessionRegistry.McpSessionRegistry;
              const sessions = yield* McpProviderSessions.McpProviderSessions;
              const issued = yield* registry.issue({
                threadId,
                providerInstanceId: DIRECT_API_INSTANCE,
                browserToolsAvailable: false,
              });
              yield* sessions.set({
                ...issued.config,
                tools: {
                  servers: [
                    httpServerConfig("httpmock", httpUrl),
                    stdioServerConfig({
                      name: "stdio",
                      command: process.execPath,
                      args: [stdioFixturePath(), pidFile],
                    }),
                  ],
                  disabledSkills: [],
                  fingerprint: "external-mcp-test",
                },
              });
              const harnessScope = yield* Scope.make();
              const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
                cwd,
                model: MODEL_NAME,
                modelSelection: { instanceId: DIRECT_API_INSTANCE, model: MODEL_NAME },
                threadId,
                runtimePolicy: { runtimeMode: "full-access", interactionMode: "default" },
              }).pipe(Effect.provideService(Scope.Scope, harnessScope));
              const thread = yield* harness.ensureThread();

              const { terminal } = yield* thread.turn("Use the external tools.");
              expect(terminal.status).toBe("completed");
              const firstTools = toolNamesOf(modelServer.requests[0]!);
              expect(
                firstTools.filter((name) => name.startsWith("mcp__httpmock__")).sort(),
              ).toEqual(["mcp__httpmock__hold", "mcp__httpmock__slow"]);
              expect(firstTools).toEqual(
                expect.arrayContaining(["mcp__stdio__echo", "mcp__stdio__fail"]),
              );
              expect(firstTools.some((name) => name.startsWith("mcp__kcode__"))).toBe(true);

              const results = toolResultsOf(modelServer.requests[1]!);
              expect(results).toEqual(
                expect.arrayContaining(["held:a", "held:b", "stdio:hi", "stdio failure"]),
              );
              const latestItems = new Map(
                harness
                  .eventsOf("turn_item.updated")
                  .map((event) => [event.turnItem.id, event.turnItem] as const),
              );
              const failedItem = [...latestItems.values()].find(
                (item) => item.type === "dynamic_tool" && item.toolName === "mcp__stdio__fail",
              );
              expect(failedItem?.status).toBe("failed");

              const host = yield* ProviderHost.ProviderHost;
              const nativeThreadId = thread.currentProviderThread().nativeThreadRef?.nativeId;
              expect(nativeThreadId).toBeDefined();
              const rows = yield* host.transcripts.load({
                providerInstanceId: DIRECT_API_INSTANCE,
                nativeThreadId: nativeThreadId ?? "",
                threadId,
              });
              expect(JSON.stringify(rows)).toContain('"isError":true');
              expect(JSON.stringify(rows)).toContain("stdio failure");

              const pid = Number((yield* fs.readFileString(pidFile)).trim().split("\n")[0]);
              expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
              expect(processIsAlive(pid)).toBe(true);

              modelServer.push({
                toolCalls: [{ id: "call_slow", name: "mcp__httpmock__slow", arguments: {} }],
              });
              const interruptTurn = yield* thread.startTurn("Call the slow tool.");
              yield* Deferred.await(started);
              yield* interruptTurn.interrupt();
              const interruptedTerminal = yield* interruptTurn.awaitTerminal();
              expect(interruptedTerminal.status).toBe("interrupted");
              yield* Deferred.await(cancelled);

              yield* Scope.close(harnessScope, Exit.void);
              expect(processIsAlive(pid)).toBe(false);
            }),
          );
        }),
      ),
    ),
);

it.effect("the thread bearer token is absent from events, transcript rows and model requests", () =>
  withDirectApiApp(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-mcp-token-" });
      const projectId = ProjectId.make("project:direct-mcp-token");
      const threadId = ThreadId.make("thread:direct-mcp-token");
      yield* seedProject({ projectId, title: "Token Project", workspaceRoot: cwd });
      yield* seedThread(makeThreadShell({ threadId, projectId }));
      const modelServer = yield* startFakeModelServer([
        {
          toolCalls: [
            {
              id: "call_search_tools",
              name: "mcp__kcode__tool_search",
              arguments: { query: "project_memory_write" },
            },
          ],
        },
        {
          toolCalls: [
            {
              id: "call_write",
              name: "mcp__kcode__project_memory_write",
              arguments: { key: "token-test-fact", text: "Token test fact." },
            },
          ],
        },
        { text: "Token turn done." },
      ]);
      const instance = yield* createInstance(modelServer);
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: DIRECT_API_INSTANCE,
        browserToolsAvailable: false,
      });
      const header = issued.config.authorizationHeader;
      expect(header.startsWith("Bearer ")).toBe(true);
      const token = header.slice("Bearer ".length);
      expect(token.length).toBeGreaterThan(8);
      yield* sessions.set(issued.config);
      const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
        cwd,
        model: MODEL_NAME,
        modelSelection: { instanceId: DIRECT_API_INSTANCE, model: MODEL_NAME },
        threadId,
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default" },
      });
      const thread = yield* harness.ensureThread();
      const { terminal } = yield* thread.turn("Record a fact.");
      expect(terminal.status).toBe("completed");
      const firstTools = toolNamesOf(modelServer.requests[0]!);
      expect(firstTools.some((name) => name.startsWith("mcp__kcode__"))).toBe(true);

      expect(JSON.stringify(harness.events())).not.toContain(token);
      for (const request of modelServer.requests) {
        expect(request.raw).not.toContain(token);
      }
      const host = yield* ProviderHost.ProviderHost;
      const nativeThreadId = thread.currentProviderThread().nativeThreadRef?.nativeId ?? "";
      const rows = yield* host.transcripts.load({
        providerInstanceId: DIRECT_API_INSTANCE,
        nativeThreadId,
        threadId,
      });
      expect(rows).not.toBeNull();
      expect(JSON.stringify(rows)).not.toContain(token);
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const entries = yield* knowledge.readMemories({ projectId });
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: "token-test-fact", text: "Token test fact." }),
        ]),
      );
    }),
  ),
);
