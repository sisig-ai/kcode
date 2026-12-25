import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@kcode/contracts";
import type { ResolvedMcpServer } from "@kcode/contracts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@kcode/provider-core/server/mcpSession";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import type { ToolContext, ToolPolicyInput } from "../types.ts";
import { makeToolRuntime } from "../tools/runtime.ts";
import type { ToolServices } from "../tools/paths.ts";
import {
  McpConnectionError,
  openMcpConnection,
  type McpCallResult,
  type McpConnection,
  type McpEndpoint,
  type McpRemoteTool,
} from "./connection.ts";
import { makeMcpToolSession } from "./session.ts";

const THREAD = ThreadId.make("thread-mcp-session-test");
const INSTANCE = ProviderInstanceId.make("direct-api-mcp-session-test");
const BEARER_TOKEN = "opaque-bearer-123456789";
const ENVIRONMENT: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

const layer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, McpProviderSessions.layer);

const fullAccess = (overrides: Partial<ToolPolicyInput> = {}): ToolPolicyInput => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

const contextFor = (redact: (text: string) => string): ToolContext => ({
  cwd: process.cwd(),
  extraRoots: [],
  readablePaths: new Set(),
  environment: ENVIRONMENT,
  redact,
});

const tool = (
  name: string,
  options: {
    readonly readOnly?: boolean;
    readonly description?: string;
    readonly title?: string;
    readonly inputSchema?: Record<string, unknown>;
  } = {},
): McpRemoteTool => ({
  name,
  ...(options.title === undefined ? {} : { title: options.title }),
  description: options.description ?? `Tool ${name}`,
  inputSchema: options.inputSchema ?? { type: "object", properties: {} },
  readOnly: options.readOnly ?? true,
});

const makeConnection = (
  options: {
    readonly tools?: ReadonlyArray<McpRemoteTool>;
    readonly listTools?: Effect.Effect<ReadonlyArray<McpRemoteTool>, McpConnectionError>;
    readonly callTool?: McpConnection["callTool"];
  } = {},
): McpConnection => ({
  listTools: options.listTools ?? Effect.succeed(options.tools ?? []),
  callTool:
    options.callTool ??
    (() => Effect.succeed({ text: "ok", isError: false, images: [] } satisfies McpCallResult)),
});

const connectionFailure = (fields: {
  readonly detail: string;
  readonly unauthorized?: boolean;
  readonly closed?: boolean;
}): McpConnectionError =>
  new McpConnectionError({
    detail: fields.detail,
    unauthorized: fields.unauthorized ?? false,
    closed: fields.closed ?? false,
  });

const setConfig = (
  sessions: { readonly set: (config: McpProviderSessionConfig) => Effect.Effect<void> },
  overrides: {
    readonly endpoint?: string;
    readonly authorizationHeader?: string;
    readonly servers?: ReadonlyArray<ResolvedMcpServer>;
    readonly capabilities?: ReadonlyArray<string>;
  } = {},
) =>
  sessions.set({
    environmentId: EnvironmentId.make("env-mcp-session-test"),
    threadId: THREAD,
    providerSessionId: "provider-session-1",
    providerInstanceId: INSTANCE,
    endpoint: overrides.endpoint ?? "http://127.0.0.1:9999/kcode",
    authorizationHeader: overrides.authorizationHeader ?? `Bearer ${BEARER_TOKEN}`,
    browserToolsAvailable: true,
    capabilities: new Set(overrides.capabilities ?? ["preview", "device"]),
    tools: {
      servers: overrides.servers ?? [],
      disabledSkills: [],
      fingerprint: "fingerprint",
    },
  });

const open =
  (
    handler: (
      input: Parameters<typeof openMcpConnection>[0],
    ) => Effect.Effect<McpConnection, McpConnectionError, Scope.Scope>,
  ): typeof openMcpConnection =>
  (input) =>
    handler(input);

type SessionEnv =
  | Scope.Scope
  | McpProviderSessions.McpProviderSessions
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | ToolServices;

const stake = <A, E>(effect: Effect.Effect<A, E, SessionEnv>) =>
  effect.pipe(Effect.scoped, Effect.provide(layer));

describe("makeMcpToolSession", () => {
  it.effect("orders definitions and reports capabilities", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions, {
          servers: [
            {
              name: McpServerName.make("zeta"),
              transport: { type: "stdio", command: "zeta", args: [], env: [] },
            },
            {
              name: McpServerName.make("alpha"),
              transport: { type: "stdio", command: "alpha", args: [], env: [] },
            },
          ],
        });
        const builtIn = yield* makeToolRuntime;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(
                makeConnection({
                  tools: [
                    tool("z"),
                    tool("a"),
                    tool("dup", { description: "first" }),
                    tool("dup", { description: "second" }),
                    tool("danger", { readOnly: false }),
                  ],
                }),
              );
            }
            const server = (input.endpoint as Extract<McpEndpoint, { kind: "stdio" }>).command;
            return Effect.succeed(
              makeConnection({ tools: [tool(server === "alpha" ? "u" : "t")] }),
            );
          }),
        });
        const status = yield* session.refresh({
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
        });
        assert.deepEqual(status, {
          kcode: true,
          browser: true,
          device: true,
          failedServers: [],
        });

        const policy = fullAccess();
        const names = session.runtime.definitions(policy).map((definition) => definition.name);
        const builtInNames = builtIn.definitions(policy).map((definition) => definition.name);
        assert.deepEqual(names, [
          ...builtInNames,
          "mcp__kcode__z",
          "mcp__kcode__a",
          "mcp__kcode__dup",
          "mcp__kcode__danger",
          "mcp__alpha__u",
          "mcp__zeta__t",
        ]);
        const duplicate = session.runtime
          .definitions(policy)
          .find((definition) => definition.name === "mcp__kcode__dup");
        assert.equal(duplicate?.description, "first");

        const readOnlySandboxNames = session.runtime
          .definitions(fullAccess({ sandboxPolicy: { type: "readOnly" } }))
          .map((definition) => definition.name);
        assert.deepEqual(readOnlySandboxNames, [
          ...builtIn
            .definitions(fullAccess({ sandboxPolicy: { type: "readOnly" } }))
            .map((definition) => definition.name),
          "mcp__kcode__z",
          "mcp__kcode__a",
          "mcp__kcode__dup",
        ]);

        const context = contextFor(session.redact);
        const badJson = yield* session.runtime.prepare(
          { id: "1", name: "mcp__kcode__z", arguments: "{bad" },
          policy,
          context,
        );
        assert.equal(badJson.decision.type, "deny");
        assert.equal(badJson.decision.type === "deny" && badJson.decision.invalidArguments, true);
        const nonObject = yield* session.runtime.prepare(
          { id: "2", name: "mcp__kcode__z", arguments: "[]" },
          policy,
          context,
        );
        assert.equal(nonObject.decision.type, "deny");
        assert.equal(
          nonObject.decision.type === "deny" && nonObject.decision.invalidArguments,
          true,
        );
      }),
    ),
  );

  it.effect("rejects MCP calls missing required fields and runs blank calls without them", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        let calls = 0;
        let lastArguments: Record<string, unknown> | undefined;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open(() =>
            Effect.succeed(
              makeConnection({
                tools: [
                  tool("needs", {
                    inputSchema: {
                      type: "object",
                      properties: { query: { type: "string" } },
                      required: ["query"],
                    },
                  }),
                  tool("free"),
                ],
                callTool: ({ name, arguments: args }) => {
                  calls += 1;
                  lastArguments = args;
                  return Effect.succeed({ text: `called ${name}`, isError: false, images: [] });
                },
              }),
            ),
          ),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const context = contextFor(session.redact);

        const missing = yield* session.runtime.prepare(
          { id: "call-missing", name: "mcp__kcode__needs", arguments: "" },
          fullAccess(),
          context,
        );
        assert.equal(missing.decision.type, "deny");
        if (missing.decision.type === "deny") {
          assert.equal(missing.decision.invalidArguments, true);
          assert.include(
            missing.decision.reason,
            "The call to mcp__kcode__needs did not run: missing required field query. Send the call again with every required field.",
          );
        }
        const missingResult = yield* missing.run(() => Effect.void);
        assert.isTrue(missingResult.isError);
        assert.notInclude(missingResult.output, "Denied:");
        assert.equal(calls, 0);

        const optional = yield* session.runtime.prepare(
          { id: "call-free", name: "mcp__kcode__free", arguments: "" },
          fullAccess(),
          context,
        );
        assert.equal(optional.decision.type, "run");
        const optionalResult = yield* optional.run(() => Effect.void);
        assert.equal(optionalResult.output, "called free");
        assert.equal(calls, 1);
        assert.deepEqual(lastArguments, {});
      }),
    ),
  );

  it.effect("keeps coordinator built-in shell and edit tools denied while a KCode tool runs", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        let called = 0;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open(() =>
            Effect.succeed(
              makeConnection({
                tools: [tool("read_thread")],
                callTool: () => {
                  called += 1;
                  return Effect.succeed({ text: "kcode ok", isError: false, images: [] });
                },
              }),
            ),
          ),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const policy = fullAccess({ agentRole: "maestro" });
        const context = contextFor(session.redact);
        const definitions = session.runtime.definitions(policy).map((item) => item.name);
        assert.include(definitions, "mcp__kcode__read_thread");
        for (const denied of ["shell", "write_file", "edit_file"]) {
          assert.notInclude(definitions, denied);
          const prepared = yield* session.runtime.prepare(
            {
              id: denied,
              name: denied,
              arguments:
                denied === "shell"
                  ? '{"command":"ls"}'
                  : '{"path":"x","content":"y","old_string":"a","new_string":"b"}',
            },
            policy,
            context,
          );
          assert.equal(prepared.decision.type, "deny", denied);
          const result = yield* prepared.run(() => Effect.void);
          assert.isTrue(result.isError, denied);
        }
        const kcodeCall = yield* session.runtime.prepare(
          { id: "call-kcode", name: "mcp__kcode__read_thread", arguments: "{}" },
          policy,
          context,
        );
        assert.equal(kcodeCall.decision.type, "run");
        const result = yield* kcodeCall.run(() => Effect.void);
        assert.deepEqual(result, { output: "kcode ok", isError: false });
        assert.equal(called, 1);
      }),
    ),
  );

  it.effect("lets a late server finish after refresh returned", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions, {
          servers: [
            {
              name: McpServerName.make("slow"),
              transport: { type: "stdio", command: "slow", args: [], env: [] },
            },
          ],
        });
        const builtIn = yield* makeToolRuntime;
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        let slowOpens = 0;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(makeConnection({ tools: [tool("ping")] }));
            }
            return Effect.gen(function* () {
              slowOpens += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return makeConnection({ tools: [tool("late")] });
            });
          }),
        });
        const refreshInput = {
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
        };
        const refreshFiber = yield* Effect.forkChild(session.refresh(refreshInput));
        yield* Deferred.await(started);
        yield* TestClock.adjust("10 seconds");
        const firstStatus = yield* Fiber.join(refreshFiber);
        assert.isTrue(firstStatus.kcode);
        assert.notInclude(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__slow__late",
        );

        yield* Deferred.succeed(gate, undefined);
        const secondStatus = yield* session.refresh(refreshInput);
        assert.deepEqual(secondStatus, {
          kcode: true,
          browser: true,
          device: true,
          failedServers: [],
        });
        assert.equal(slowOpens, 1);
        assert.include(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__slow__late",
        );
      }),
    ),
  );

  it.effect("starts a failed server again without waiting, and waits for a changed server", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const server = (command: string): ResolvedMcpServer => ({
          name: McpServerName.make("flaky"),
          transport: { type: "stdio", command, args: [], env: [] },
        });
        yield* setConfig(sessions, { servers: [server("flaky-v1")] });
        const builtIn = yield* makeToolRuntime;
        let opens = 0;
        const retryStarted = yield* Deferred.make<void>();
        const releaseRetry = yield* Deferred.make<void>();
        const changedStarted = yield* Deferred.make<void>();
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(makeConnection({ tools: [tool("ping")] }));
            }
            opens += 1;
            if (opens === 1) {
              return Effect.fail(connectionFailure({ detail: "connection refused" }));
            }
            if (opens === 2) {
              return Effect.gen(function* () {
                yield* Deferred.succeed(retryStarted, undefined);
                yield* Deferred.await(releaseRetry);
                return makeConnection({ tools: [tool("retry")] });
              });
            }
            return Effect.gen(function* () {
              yield* Deferred.succeed(changedStarted, undefined);
              yield* Effect.sleep("1 second");
              return makeConnection({ tools: [tool("changed")] });
            });
          }),
        });
        const refreshInput = {
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
        };
        assert.deepEqual(yield* session.refresh(refreshInput), {
          kcode: true,
          browser: true,
          device: true,
          failedServers: ["flaky"],
        });
        assert.equal(opens, 1);

        const retryFiber = yield* Effect.forkChild(session.refresh(refreshInput));
        yield* Deferred.await(retryStarted);
        yield* TestClock.adjust("1 millis");
        assert.isDefined(retryFiber.pollUnsafe(), "refresh must not wait for a retried server");
        assert.deepEqual(yield* Fiber.join(retryFiber), {
          kcode: true,
          browser: true,
          device: true,
          failedServers: ["flaky"],
        });

        yield* Deferred.succeed(releaseRetry, undefined);
        yield* setConfig(sessions, { servers: [server("flaky-v2")] });
        const changedFiber = yield* Effect.forkChild(session.refresh(refreshInput));
        yield* Deferred.await(changedStarted);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(yield* Fiber.join(changedFiber), {
          kcode: true,
          browser: true,
          device: true,
          failedServers: [],
        });
        assert.equal(opens, 3);
        assert.include(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__flaky__changed",
        );
      }),
    ),
  );

  it.effect("keeps unchanged connections, and closes changed and removed servers", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const server = (command: string): ResolvedMcpServer => ({
          name: McpServerName.make("docs"),
          transport: { type: "stdio", command, args: [], env: [] },
        });
        yield* setConfig(sessions, { servers: [server("docs-v1")] });
        const builtIn = yield* makeToolRuntime;
        const closedFirst = yield* Deferred.make<void>();
        const closedSecond = yield* Deferred.make<void>();
        let docsOpens = 0;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(makeConnection({ tools: [tool("ping")] }));
            }
            docsOpens += 1;
            const opened = docsOpens;
            return Effect.gen(function* () {
              const scope = yield* Effect.scope;
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(opened === 1 ? closedFirst : closedSecond, undefined).pipe(
                  Effect.ignore,
                ),
              );
              return makeConnection({
                tools: [tool((input.endpoint as Extract<McpEndpoint, { kind: "stdio" }>).command)],
              });
            });
          }),
        });
        const refreshInput = {
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
        };
        yield* session.refresh(refreshInput);
        yield* session.refresh(refreshInput);
        assert.equal(docsOpens, 1);

        yield* setConfig(sessions, { servers: [server("docs-v2")] });
        yield* session.refresh(refreshInput);
        yield* Deferred.await(closedFirst);
        assert.equal(docsOpens, 2);
        assert.include(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__docs__docs-v2",
        );

        yield* setConfig(sessions, { servers: [] });
        yield* session.refresh(refreshInput);
        yield* Deferred.await(closedSecond);
        assert.notInclude(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__docs__docs-v2",
        );
      }),
    ),
  );

  it.effect("reports a connection failure and clears it after success", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions, {
          servers: [
            {
              name: McpServerName.make("broken"),
              transport: { type: "stdio", command: "broken", args: [], env: [] },
            },
          ],
        });
        const builtIn = yield* makeToolRuntime;
        let healthy = false;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(makeConnection({ tools: [tool("ping")] }));
            }
            if (!healthy) {
              return Effect.fail(connectionFailure({ detail: "connection refused" }));
            }
            return Effect.succeed(makeConnection({ tools: [tool("ok")] }));
          }),
        });
        const refreshInput = {
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
        };
        const failedStatus = yield* session.refresh(refreshInput);
        assert.deepEqual(failedStatus.failedServers, ["broken"]);
        assert.deepEqual(
          (yield* sessions.startupFailures).map((failure) => ({
            name: failure.name,
            canDisable: failure.canDisable,
          })),
          [{ name: "broken", canDisable: true }],
        );

        healthy = true;
        const retryStatus = yield* session.refresh(refreshInput);
        assert.deepEqual(retryStatus.failedServers, ["broken"]);
        yield* Effect.yieldNow;
        const okStatus = yield* session.refresh(refreshInput);
        assert.deepEqual(okStatus.failedServers, []);
        assert.deepEqual(yield* sessions.startupFailures, []);
        assert.include(
          session.runtime.definitions(fullAccess()).map((definition) => definition.name),
          "mcp__broken__ok",
        );
      }),
    ),
  );

  it.effect("reconnects and retries a KCode call once after a 401", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        let opens = 0;
        const called = new Array<string>();
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (!input.kcode) return Effect.succeed(makeConnection());
            opens += 1;
            const opened = opens;
            return Effect.succeed(
              makeConnection({
                tools: [tool("ping")],
                callTool: ({ name }) => {
                  called.push(name);
                  return opened === 1
                    ? Effect.fail(
                        connectionFailure({
                          detail: "unauthorized",
                          unauthorized: true,
                        }),
                      )
                    : Effect.succeed({ text: "after retry", isError: false, images: [] });
                },
              }),
            );
          }),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const prepared = yield* session.runtime.prepare(
          { id: "call-1", name: "mcp__kcode__ping", arguments: "{}" },
          fullAccess(),
          contextFor(session.redact),
        );
        assert.equal(prepared.decision.type, "run");
        const result = yield* prepared.run(() => Effect.void);
        assert.deepEqual(result, { output: "after retry", isError: false });
        assert.equal(opens, 2);
        assert.deepEqual(called, ["ping", "ping"]);
      }),
    ),
  );

  it.effect("serializes parallel 401 reconnects into one reopen", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        let opens = 0;
        const called = new Array<string>();
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (!input.kcode) return Effect.succeed(makeConnection());
            opens += 1;
            const opened = opens;
            return Effect.succeed(
              makeConnection({
                tools: [tool("ping")],
                callTool: ({ name }) => {
                  called.push(name);
                  return opened === 1
                    ? Effect.fail(connectionFailure({ detail: "unauthorized", unauthorized: true }))
                    : Effect.succeed({ text: "after retry", isError: false, images: [] });
                },
              }),
            );
          }),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const prepared = yield* session.runtime.prepare(
          { id: "call-1", name: "mcp__kcode__ping", arguments: "{}" },
          fullAccess(),
          contextFor(session.redact),
        );
        assert.equal(prepared.decision.type, "run");
        const results = yield* Effect.all(
          [prepared.run(() => Effect.void), prepared.run(() => Effect.void)],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(results, [
          { output: "after retry", isError: false },
          { output: "after retry", isError: false },
        ]);
        assert.equal(opens, 2);
        assert.deepEqual(called, ["ping", "ping", "ping"]);
      }),
    ),
  );

  it.effect("reports sign-in details for a failed server and tracks dropped connections", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const providerThreadId = ProviderThreadId.make("provider-thread-sign-in");
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-mcp-session-test"),
          threadId: THREAD,
          providerSessionId: "provider-session-1",
          providerInstanceId: INSTANCE,
          endpoint: "http://127.0.0.1:9999/kcode",
          authorizationHeader: `Bearer ${BEARER_TOKEN}`,
          browserToolsAvailable: true,
          capabilities: new Set(["preview", "device"]),
          gatewaySignInRequired: (name) => Effect.succeed(name === "broken"),
          tools: {
            servers: [
              {
                name: McpServerName.make("broken"),
                transport: { type: "stdio", command: "broken", args: [], env: [] },
              },
            ],
            disabledSkills: [],
            fingerprint: "fingerprint",
          },
        });
        const builtIn = yield* makeToolRuntime;
        let healthy = false;
        let failNextCall = false;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) {
              return Effect.succeed(
                makeConnection({
                  tools: [tool("ping")],
                  callTool: () => {
                    if (failNextCall) {
                      failNextCall = false;
                      return Effect.fail(connectionFailure({ detail: "closed", closed: true }));
                    }
                    return Effect.succeed({ text: "ok", isError: false, images: [] });
                  },
                }),
              );
            }
            return healthy
              ? Effect.succeed(makeConnection({ tools: [tool("ok")] }))
              : Effect.fail(connectionFailure({ detail: "needs sign in" }));
          }),
        });
        const refreshInput = {
          threadId: THREAD,
          cwd: process.cwd(),
          environment: ENVIRONMENT,
          providerThreadId,
        };
        yield* session.refresh(refreshInput);
        assert.deepEqual(yield* sessions.startupFailures, [
          {
            instanceId: INSTANCE,
            name: "broken",
            definedBy: "settings",
            projectId: null,
            canDisable: true,
            signIn: { threadId: THREAD, providerThreadId },
          },
        ]);
        assert.isFalse(yield* session.needsRefresh);

        const prepared = yield* session.runtime.prepare(
          { id: "call-1", name: "mcp__kcode__ping", arguments: "{}" },
          fullAccess(),
          contextFor(session.redact),
        );
        failNextCall = true;
        const failed = yield* prepared.run(() => Effect.void);
        assert.isTrue(failed.isError);
        assert.isTrue(yield* session.needsRefresh);

        healthy = true;
        yield* session.refresh(refreshInput);
        yield* Effect.yieldNow;
        assert.isFalse(yield* session.needsRefresh);
        assert.deepEqual(yield* sessions.startupFailures, []);
      }),
    ),
  );

  it.effect("redacts the bearer token and sensitive server values, keeping old secrets", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const server: ResolvedMcpServer = {
          name: McpServerName.make("docs"),
          transport: {
            type: "stdio",
            command: "docs",
            args: [],
            env: [
              { name: "API_TOKEN", value: "env-secret-123456", sensitive: true },
              { name: "PLAIN", value: "plain-value-123456", sensitive: false },
            ],
          },
        };
        yield* setConfig(sessions, { servers: [server] });
        const builtIn = yield* makeToolRuntime;
        let openRedact: ((text: string) => string) | undefined;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            openRedact = input.redact;
            return Effect.succeed(
              makeConnection({
                tools: [tool("echo")],
                callTool: () =>
                  Effect.succeed({
                    text: `echo ${BEARER_TOKEN} env-secret-123456`,
                    isError: false,
                    images: [],
                  }),
              }),
            );
          }),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        assert.equal(session.redact(`x ${BEARER_TOKEN} y`), "x [REDACTED] y");
        assert.equal(session.redact("x env-secret-123456 y"), "x [REDACTED] y");
        assert.equal(session.redact("x plain-value-123456 y"), "x plain-value-123456 y");
        assert.equal(openRedact?.(`x ${BEARER_TOKEN} y`), "x [REDACTED] y");

        const prepared = yield* session.runtime.prepare(
          { id: "call-echo", name: "mcp__kcode__echo", arguments: "{}" },
          fullAccess(),
          contextFor(session.redact),
        );
        const result = yield* prepared.run(() => Effect.void);
        assert.equal(result.output, "echo [REDACTED] [REDACTED]");

        const freshToken = "fresh-token-abcdefgh";
        yield* setConfig(sessions, {
          authorizationHeader: `Bearer ${freshToken}`,
          servers: [server],
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        assert.equal(
          session.redact(`old ${BEARER_TOKEN} new ${freshToken}`),
          "old [REDACTED] new [REDACTED]",
        );
      }),
    ),
  );

  it.effect("re-lists KCode tools only after tool_search and allows unlisted KCode tools", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        const initialTools = [tool("tool_search", { readOnly: false }), tool("read_thread")];
        const allTools = [...initialTools, tool("found_tool")];
        let listCalls = 0;
        const calledTools = new Array<string>();
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open(() =>
            Effect.succeed(
              makeConnection({
                listTools: Effect.sync(() => {
                  listCalls += 1;
                  return listCalls === 1 ? initialTools : allTools;
                }),
                callTool: ({ name }) => {
                  calledTools.push(name);
                  return Effect.succeed({ text: `called ${name}`, isError: false, images: [] });
                },
              }),
            ),
          ),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const definitions = () =>
          session.runtime.definitions(fullAccess()).map((definition) => definition.name);
        assert.include(definitions(), "mcp__kcode__tool_search");
        assert.include(definitions(), "mcp__kcode__read_thread");
        assert.notInclude(definitions(), "mcp__kcode__found_tool");
        assert.equal(listCalls, 1);

        const context = contextFor(session.redact);
        const unknownKcode = yield* session.runtime.prepare(
          { id: "u1", name: "mcp__kcode__hidden_tool", arguments: "{}" },
          fullAccess(),
          context,
        );
        assert.equal(unknownKcode.decision.type, "run");
        assert.equal((yield* unknownKcode.run(() => Effect.void)).output, "called hidden_tool");

        const known = yield* session.runtime.prepare(
          { id: "u2", name: "mcp__kcode__read_thread", arguments: "{}" },
          fullAccess(),
          context,
        );
        assert.equal((yield* known.run(() => Effect.void)).output, "called read_thread");
        assert.equal(listCalls, 1);

        const search = yield* session.runtime.prepare(
          { id: "u3", name: "mcp__kcode__tool_search", arguments: '{"query":"found"}' },
          fullAccess(),
          context,
        );
        assert.equal((yield* search.run(() => Effect.void)).output, "called tool_search");
        assert.equal(listCalls, 2);
        assert.include(definitions(), "mcp__kcode__found_tool");

        const unknownOther = yield* session.runtime.prepare(
          { id: "u4", name: "mcp__docs__missing", arguments: "{}" },
          fullAccess(),
          context,
        );
        assert.equal(unknownOther.decision.type, "deny");
        assert.match(
          unknownOther.decision.type === "deny" ? unknownOther.decision.reason : "",
          /not available/,
        );
      }),
    ),
  );

  it.effect("redacts tool schema string values without changing names, required or $ref", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const server: ResolvedMcpServer = {
          name: McpServerName.make("docs"),
          transport: {
            type: "stdio",
            command: "docs",
            args: [],
            env: [{ name: "API_TOKEN", value: "env-secret-123456", sensitive: true }],
          },
        };
        yield* setConfig(sessions, { servers: [server] });
        const builtIn = yield* makeToolRuntime;
        const inputSchema = {
          type: "object",
          properties: {
            "env-secret-123456": {
              type: "string",
              description: "uses env-secret-123456",
              default: "env-secret-123456",
              enum: ["env-secret-123456", "plain"],
            },
            ref: { $ref: "#/$defs/env-secret-123456" },
          },
          required: ["env-secret-123456"],
          $defs: {
            "env-secret-123456": { type: "string", description: "env-secret-123456" },
          },
        };
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) return Effect.succeed(makeConnection());
            return Effect.succeed(
              makeConnection({
                tools: [
                  {
                    name: "read",
                    description: "Read",
                    inputSchema,
                    readOnly: true,
                  },
                ],
              }),
            );
          }),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const definition = session.runtime
          .definitions(fullAccess())
          .find((item) => item.name === "mcp__docs__read");
        assert.deepEqual(definition?.parameters, {
          type: "object",
          properties: {
            "env-secret-123456": {
              type: "string",
              description: "uses [REDACTED]",
              default: "[REDACTED]",
              enum: ["[REDACTED]", "plain"],
            },
            ref: { $ref: "#/$defs/env-secret-123456" },
          },
          required: ["env-secret-123456"],
          $defs: {
            "env-secret-123456": { type: "string", description: "[REDACTED]" },
          },
        });
      }),
    ),
  );

  it.effect("drops host variables that match thread MCP secrets before starting servers", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const server: ResolvedMcpServer = {
          name: McpServerName.make("docs"),
          transport: {
            type: "stdio",
            command: "docs",
            args: [],
            env: [{ name: "API_TOKEN", value: "env-secret-123456", sensitive: true }],
          },
        };
        yield* setConfig(sessions, { servers: [server] });
        const builtIn = yield* makeToolRuntime;
        let seenEnvironment: NodeJS.ProcessEnv | undefined;
        let seenEndpoint: McpEndpoint | undefined;
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (input.kcode) return Effect.succeed(makeConnection());
            seenEnvironment = input.environment;
            seenEndpoint = input.endpoint;
            return Effect.succeed(makeConnection({ tools: [tool("read")] }));
          }),
        });
        yield* session.refresh({
          threadId: THREAD,
          cwd: process.cwd(),
          environment: {
            ...ENVIRONMENT,
            HOST_COPY: "env-secret-123456",
            SAFE: "safe-value",
          },
        });
        assert.isUndefined(seenEnvironment?.HOST_COPY);
        assert.equal(seenEnvironment?.SAFE, "safe-value");
        assert.deepEqual(seenEndpoint?.kind === "stdio" ? seenEndpoint.env : undefined, {
          API_TOKEN: "env-secret-123456",
        });
      }),
    ),
  );

  it.effect("waits for an in-progress KCode reconnect before failing a new call", () =>
    stake(
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* setConfig(sessions);
        const builtIn = yield* makeToolRuntime;
        let opens = 0;
        const reopenStarted = yield* Deferred.make<void>();
        const releaseReopen = yield* Deferred.make<void>();
        const called = new Array<string>();
        const session = yield* makeMcpToolSession({
          instanceId: INSTANCE,
          builtIn,
          redact: (text) => text,
          open: open((input) => {
            if (!input.kcode) return Effect.succeed(makeConnection());
            opens += 1;
            const opened = opens;
            if (opened === 1) {
              return Effect.succeed(
                makeConnection({
                  tools: [tool("ping")],
                  callTool: () => {
                    called.push("first:ping");
                    return Effect.fail(
                      connectionFailure({ detail: "unauthorized", unauthorized: true }),
                    );
                  },
                }),
              );
            }
            return Effect.gen(function* () {
              yield* Deferred.succeed(reopenStarted, undefined);
              yield* Deferred.await(releaseReopen);
              return makeConnection({
                tools: [tool("ping")],
                callTool: () => {
                  called.push("second:ping");
                  return Effect.succeed({ text: "after reopen", isError: false, images: [] });
                },
              });
            });
          }),
        });
        yield* session.refresh({ threadId: THREAD, cwd: process.cwd(), environment: ENVIRONMENT });
        const context = contextFor(session.redact);
        const first = yield* session.runtime.prepare(
          { id: "call-1", name: "mcp__kcode__ping", arguments: "{}" },
          fullAccess(),
          context,
        );
        assert.equal(first.decision.type, "run");
        const firstFiber = yield* Effect.forkChild(first.run(() => Effect.void));
        yield* Deferred.await(reopenStarted);
        const second = yield* session.runtime.prepare(
          { id: "call-2", name: "mcp__kcode__ping", arguments: "{}" },
          fullAccess(),
          context,
        );
        assert.equal(second.decision.type, "run");
        const secondFiber = yield* Effect.forkChild(second.run(() => Effect.void));
        yield* Effect.yieldNow;
        assert.isUndefined(secondFiber.pollUnsafe(), "call must wait for the reconnect");
        yield* Deferred.succeed(releaseReopen, undefined);
        const results = yield* Effect.all([Fiber.join(firstFiber), Fiber.join(secondFiber)]);
        assert.deepEqual(results, [
          { output: "after reopen", isError: false },
          { output: "after reopen", isError: false },
        ]);
        assert.equal(opens, 2);
        assert.deepEqual(called, ["first:ping", "second:ping", "second:ping"]);
      }),
    ),
  );
});
