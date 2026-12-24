// oxlint-disable kcode/no-raw-mcp-registration -- Local test MCP servers register fixture tools directly, not the production /mcp endpoint.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- serves real MCP endpoints over a local Node HTTP server in tests.
import * as NodeHttp from "node:http";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@kcode/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type { ServeError } from "effect/http/HttpServerError";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import type { ToolElicitationAnswer } from "../types.ts";
import { makeRedactor } from "../wire/redact.ts";
import { openMcpConnection, type McpConnection, type McpEndpoint } from "./connection.ts";

const FAKE_TOKEN = "fw_TESTKEY000000000000000000";
const REDACT = makeRedactor([FAKE_TOKEN]);
const FIXTURE_PATH = `${import.meta.dirname}/fakeMcpServer.testkit.mjs`;
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const PNG_BYTES = Uint8Array.from(Buffer.from(PNG_BASE64, "base64"));
const OUTPUT_CUT_NOTE = "[Output cut at 60,000 characters.]";

const TEST_ENVIRONMENT: NodeJS.ProcessEnv = (() => {
  const environment = HostProcess.Environment.defaultValue();
  return {
    PATH: environment.PATH ?? "",
    HOME: environment.HOME ?? "",
    ...(environment.SystemRoot === undefined ? {} : { SystemRoot: environment.SystemRoot }),
  };
})();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toolInput = (payload: unknown): Record<string, unknown> => (isRecord(payload) ? payload : {});

type ServerRegistration = (server: McpServer.McpServer["Service"]) => Effect.Effect<void>;

const serveMcp = <
  const Protocols extends readonly [
    McpProtocol.ProtocolAdapter,
    ...Array<McpProtocol.ProtocolAdapter>,
  ],
>(
  protocols: Protocols,
  register: ServerRegistration,
) =>
  Layer.effectDiscard(McpServer.McpServer.use(register)).pipe(
    Layer.provideMerge(
      McpServer.layerHttp({ name: "test-mcp", version: "1.0.0", path: "/mcp", protocols }),
    ),
  );

const nodeLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);

const withHttpServer = <A, E, LE, O>(
  appLayer: Layer.Layer<O, LE, HttpRouter.HttpRouter>,
  run: (
    url: string,
  ) => Effect.Effect<
    A,
    E,
    Scope.Scope | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner
  >,
): Effect.Effect<A, E | LE | ServeError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.mergeAll(
          HttpRouter.serve(appLayer, { disableLogger: true, disableListenLog: true }).pipe(
            Layer.provideMerge(
              NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" }),
            ),
          ),
          FetchHttpClient.layer,
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const url = `${NetAddress.formatUrlUnsafe(server.address)}/mcp`;
      return yield* run(url).pipe(Effect.scoped, Effect.provide(context));
    }),
  );

const httpEndpoint = (
  url: string,
  headers: Readonly<Record<string, string>> = {},
): McpEndpoint => ({ kind: "http", url, headers });

const callTool = (
  connection: McpConnection,
  name: string,
  args: Record<string, unknown> = {},
  elicit?: (message: string) => Effect.Effect<ToolElicitationAnswer>,
) =>
  connection.callTool({
    name,
    arguments: args,
    timeoutMs: 5_000,
    ...(elicit === undefined ? {} : { elicit }),
  });

const mainTools: ServerRegistration = (server) =>
  Effect.gen(function* () {
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "multi",
        description: "Multiple texts",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
        annotations: { title: "Annotated Title", readOnlyHint: true },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: "one" },
              { type: "text", text: "two" },
            ],
            structuredContent: { ignored: true },
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "structured",
        description: "Structured only",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [],
            structuredContent: { answer: 42 },
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "mixed",
        description: "Mixed blocks",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [
              { type: "text", text: "line" },
              { type: "resource", resource: { uri: "file:///embedded.txt", text: "embedded" } },
              {
                type: "resource",
                resource: { uri: "file:///blob.bin", blob: new Uint8Array([1, 2, 3]) },
              },
              { type: "resource_link", uri: "file:///link", name: "link" },
              { type: "audio", mimeType: "audio/wav", data: new Uint8Array([4, 5, 6]) },
            ],
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "image",
        title: "Top Title",
        description: "An image",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "image", mimeType: "image/png", data: PNG_BYTES }],
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "error",
        description: "An error result",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "text", text: "boom" }],
            isError: true,
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "token",
        description: "Returns a secret",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "text", text: `secret ${FAKE_TOKEN}` }],
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "long",
        description: "Returns a long text",
        inputSchema: { type: "object" },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "text", text: "x".repeat(60_005) }],
          }),
        ),
    });
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "echo",
        description: "Echoes text",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      }),
      annotations: Context.empty(),
      handle: (payload) => {
        const input = toolInput(payload);
        const text = typeof input.text === "string" ? input.text : "";
        return Effect.succeed(
          new McpSchema.CallToolResult({ content: [{ type: "text", text: `echo:${text}` }] }),
        );
      },
    });
  });

const confirmTools: ServerRegistration = (server) =>
  server.addTool({
    tool: new McpSchema.Tool({
      name: "confirm",
      description: "Asks for approval",
      inputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () =>
      Effect.gen(function* () {
        const context = yield* McpSchema.McpRequestContext;
        const answer = context.inputResponses?.ask;
        if (answer === undefined) {
          return new McpSchema.InputRequired({
            inputRequests: {
              ask: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Allow this call?",
                  requestedSchema: { type: "object", properties: {} },
                },
              },
            },
            requestState: "state-1",
          });
        }
        const action = typeof answer.action === "string" ? answer.action : "unknown";
        const content = isRecord(answer.content) ? JSON.stringify(answer.content) : "";
        return new McpSchema.CallToolResult({
          content: [{ type: "text", text: `${action}:${context.requestState ?? ""}:${content}` }],
        });
      }),
  });

const interruptTools =
  (started: Deferred.Deferred<void>, cancelled: Deferred.Deferred<void>): ServerRegistration =>
  (server) =>
    Effect.gen(function* () {
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: "echo",
          description: "Echoes text",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        }),
        annotations: Context.empty(),
        handle: (payload) => {
          const input = toolInput(payload);
          const text = typeof input.text === "string" ? input.text : "";
          return Effect.succeed(
            new McpSchema.CallToolResult({ content: [{ type: "text", text: `echo:${text}` }] }),
          );
        },
      });
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: "slow",
          description: "Waits for interruption",
          inputSchema: { type: "object" },
        }),
        annotations: Context.empty(),
        handle: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.asVoid,
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid)),
          ),
      });
    });

const processIsAlive = (pid: number): boolean =>
  Result.isSuccess(Result.try(() => (process.kill(pid, 0), true)));

describe("openMcpConnection", () => {
  it.effect("discovers and calls tools over http", () =>
    withHttpServer(serveMcp([McpProtocol.v2025_11_25], mainTools), (url) =>
      Effect.gen(function* () {
        const connection = yield* openMcpConnection({
          endpoint: httpEndpoint(url),
          kcode: false,
          cwd: process.cwd(),
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        });
        const tools = yield* connection.listTools;
        const byName = new Map(tools.map((tool) => [tool.name, tool] as const));
        expect(byName.get("multi")).toEqual({
          name: "multi",
          title: "Annotated Title",
          description: "Multiple texts",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          readOnly: true,
        });
        expect(byName.get("image")?.title).toBe("Top Title");
        expect(byName.get("error")?.readOnly).toBe(false);

        const multi = yield* callTool(connection, "multi");
        expect(multi).toEqual({ text: "one\n\ntwo", isError: false, images: [] });

        const structured = yield* callTool(connection, "structured");
        expect(structured).toEqual({ text: '{"answer":42}', isError: false, images: [] });

        const mixed = yield* callTool(connection, "mixed");
        expect(mixed.text).toBe(
          [
            "line",
            "embedded",
            "[resource file:///blob.bin]",
            "[resource file:///link]",
            "[audio audio/wav]",
          ].join("\n\n"),
        );

        const image = yield* callTool(connection, "image");
        expect(image).toEqual({
          text: "",
          isError: false,
          images: [{ mimeType: "image/png", base64: PNG_BASE64 }],
        });

        const failed = yield* callTool(connection, "error");
        expect(failed).toEqual({ text: "boom", isError: true, images: [] });

        const token = yield* callTool(connection, "token");
        expect(token.text).toBe("secret [REDACTED]");

        const long = yield* callTool(connection, "long");
        expect(long.text).toBe(`${"x".repeat(60_000)}\n${OUTPUT_CUT_NOTE}`);
      }),
    ),
  );

  it.effect("discovers and calls tools over stdio", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-mcp-stdio-" });
        const pidFile = path.join(cwd, "pids.txt");
        const connection = yield* openMcpConnection({
          endpoint: {
            kind: "stdio",
            command: process.execPath,
            args: [FIXTURE_PATH, pidFile],
            env: {},
          },
          kcode: false,
          cwd,
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        });
        const tools = yield* connection.listTools;
        expect(tools).toEqual([
          {
            name: "echo",
            title: "Echo Tool",
            description: "Echoes text back.",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
            readOnly: true,
          },
          {
            name: "fail",
            description: "Returns an error result.",
            inputSchema: { type: "object" },
            readOnly: false,
          },
          {
            name: "image",
            description: "Returns an image.",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ]);
        const echo = yield* callTool(connection, "echo", { text: "hi" });
        expect(echo).toEqual({ text: "stdio:hi", isError: false, images: [] });
        const failed = yield* callTool(connection, "fail");
        expect(failed).toEqual({ text: "stdio failure", isError: true, images: [] });
        const image = yield* callTool(connection, "image");
        expect(image.images).toEqual([{ mimeType: "image/png", base64: PNG_BASE64 }]);
      }),
    ).pipe(Effect.provide(nodeLayer)),
  );

  it.effect("ends the stdio child process when the connection scope closes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-mcp-close-" });
        const pidFile = path.join(cwd, "pids.txt");
        const connectionScope = yield* Scope.make();
        const connection = yield* openMcpConnection({
          endpoint: {
            kind: "stdio",
            command: process.execPath,
            args: [FIXTURE_PATH, pidFile],
            env: {},
          },
          kcode: false,
          cwd,
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        }).pipe(Effect.provideService(Scope.Scope, connectionScope));
        const tools = yield* connection.listTools;
        expect(tools.some((tool) => tool.name === "echo")).toBe(true);
        const pid = Number((yield* fs.readFileString(pidFile)).trim().split("\n")[0]);
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
        expect(processIsAlive(pid)).toBe(true);
        yield* Scope.close(connectionScope, Exit.void);
        expect(processIsAlive(pid)).toBe(false);
        const afterClose = yield* Effect.flip(
          connection.callTool({ name: "echo", arguments: {}, timeoutMs: 1_000 }),
        );
        expect(afterClose.closed).toBe(true);
      }),
    ).pipe(Effect.provide(nodeLayer)),
  );

  it.effect("falls back to an older protocol over stdio and closes the failed child", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-mcp-stdio-fallback-" });
        const pidFile = path.join(cwd, "pids.txt");
        const connectionScope = yield* Scope.make();
        const connection = yield* openMcpConnection({
          endpoint: {
            kind: "stdio",
            command: process.execPath,
            args: [FIXTURE_PATH, pidFile],
            env: { FAKE_MCP_PROTOCOL_VERSION: "2025-06-18" },
          },
          kcode: false,
          cwd,
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        }).pipe(Effect.provideService(Scope.Scope, connectionScope));
        const tools = yield* connection.listTools;
        expect(tools.some((tool) => tool.name === "echo")).toBe(true);
        const pids = (yield* fs.readFileString(pidFile))
          .trim()
          .split("\n")
          .map((line) => Number(line));
        expect(pids).toHaveLength(2);
        expect(processIsAlive(pids[0]!)).toBe(false);
        expect(processIsAlive(pids[1]!)).toBe(true);
        yield* Scope.close(connectionScope, Exit.void);
        expect(processIsAlive(pids[1]!)).toBe(false);
      }),
    ).pipe(Effect.provide(nodeLayer)),
  );

  it.effect("accepts and declines elicitation on 2026-07-28", () =>
    withHttpServer(serveMcp([McpProtocol.v2026_07_28], confirmTools), (url) =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<Array<string>>([]);
        const answer =
          (value: ToolElicitationAnswer) =>
          (message: string): Effect.Effect<ToolElicitationAnswer> =>
            Ref.update(asked, (current) => [...current, message]).pipe(Effect.as(value));
        const connection = yield* openMcpConnection({
          endpoint: httpEndpoint(url),
          kcode: true,
          cwd: process.cwd(),
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        });
        const tools = yield* connection.listTools;
        expect(tools.map((tool) => tool.name)).toEqual(["confirm"]);

        const accepted = yield* callTool(connection, "confirm", {}, answer("accept"));
        expect(accepted.text).toBe("accept:state-1:{}");
        const declined = yield* callTool(connection, "confirm", {}, answer("decline"));
        expect(declined.text).toBe("decline:state-1:");
        const cancelled = yield* callTool(connection, "confirm");
        expect(cancelled.text).toBe("cancel:state-1:");
        expect(yield* Ref.get(asked)).toEqual(["Allow this call?", "Allow this call?"]);
      }),
    ),
  );

  it.effect("caches KCode tool lists until a tool_search call", () =>
    Effect.gen(function* () {
      const serverReady = yield* Deferred.make<McpServer.McpServer["Service"]>();
      const register: ServerRegistration = (server) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(serverReady, server);
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "echo",
              description: "Echoes text",
              inputSchema: { type: "object" },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.succeed(
                new McpSchema.CallToolResult({ content: [{ type: "text", text: "echo" }] }),
              ),
          });
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "tool_search",
              description: "Finds tools",
              inputSchema: { type: "object" },
            }),
            annotations: Context.empty(),
            handle: () =>
              server
                .addTool({
                  tool: new McpSchema.Tool({
                    name: "found",
                    description: "Found tool",
                    inputSchema: { type: "object" },
                  }),
                  annotations: Context.empty(),
                  handle: () =>
                    Effect.succeed(
                      new McpSchema.CallToolResult({
                        content: [{ type: "text", text: "found result" }],
                      }),
                    ),
                })
                .pipe(
                  Effect.as(
                    new McpSchema.CallToolResult({
                      content: [{ type: "text", text: "searched" }],
                    }),
                  ),
                ),
          });
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "unroutable",
              description: "Invalid header annotation",
              inputSchema: {
                type: "object",
                properties: { region: { type: "string", "x-mcp-header": "bad header" } },
              },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.succeed(
                new McpSchema.CallToolResult({ content: [{ type: "text", text: "never" }] }),
              ),
          });
        });
      yield* withHttpServer(serveMcp([McpProtocol.v2026_07_28], register), (url) =>
        Effect.gen(function* () {
          const server = yield* Deferred.await(serverReady);
          const connection = yield* openMcpConnection({
            endpoint: httpEndpoint(url),
            kcode: true,
            cwd: process.cwd(),
            environment: TEST_ENVIRONMENT,
            redact: REDACT,
          });
          const before = yield* connection.listTools;
          expect(before.map((tool) => tool.name)).toEqual(["echo", "tool_search"]);
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "late",
              description: "Added later",
              inputSchema: { type: "object" },
            }),
            annotations: Context.empty(),
            handle: () =>
              Effect.succeed(
                new McpSchema.CallToolResult({ content: [{ type: "text", text: "late" }] }),
              ),
          });
          const cached = yield* connection.listTools;
          expect(cached.map((tool) => tool.name)).toEqual(["echo", "tool_search"]);
          const searched = yield* callTool(connection, "tool_search");
          expect(searched.text).toBe("searched");
          const after = yield* connection.listTools;
          expect(after.map((tool) => tool.name).sort()).toEqual([
            "echo",
            "found",
            "late",
            "tool_search",
          ]);
          const found = yield* callTool(connection, "found");
          expect(found.text).toBe("found result");
        }),
      );
    }),
  );

  it.effect("falls back to an older protocol version", () =>
    withHttpServer(serveMcp([McpProtocol.v2025_06_18], mainTools), (url) =>
      Effect.gen(function* () {
        const connection = yield* openMcpConnection({
          endpoint: httpEndpoint(url),
          kcode: false,
          cwd: process.cwd(),
          environment: TEST_ENVIRONMENT,
          redact: REDACT,
        });
        const tools = yield* connection.listTools;
        expect(tools.some((tool) => tool.name === "echo")).toBe(true);
        const result = yield* callTool(connection, "echo", { text: "fallback" });
        expect(result.text).toBe("echo:fallback");
      }),
    ),
  );

  it.effect("flags a 401 as unauthorized without trying another protocol", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const appLayer = HttpRouter.addAll([
        HttpRouter.route(
          "POST",
          "/mcp",
          Effect.gen(function* () {
            yield* Ref.update(attempts, (count) => count + 1);
            return HttpServerResponse.jsonUnsafe(
              {
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32001,
                  message: `Unauthorized http://user:pass@example.test/mcp?token=${FAKE_TOKEN}`,
                },
              },
              { status: 401 },
            );
          }),
        ),
      ]);
      yield* withHttpServer(appLayer, (url) =>
        Effect.gen(function* () {
          const error = yield* openMcpConnection({
            endpoint: httpEndpoint(url, { Authorization: `Bearer ${FAKE_TOKEN}` }),
            kcode: false,
            cwd: process.cwd(),
            environment: TEST_ENVIRONMENT,
            redact: REDACT,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("McpConnectionError");
          expect(error.unauthorized).toBe(true);
          expect(error.closed).toBe(false);
          expect(error.detail).toContain("http://example.test/mcp");
          expect(error.detail).not.toContain("user:pass");
          expect(error.detail).not.toContain("token=");
          expect(error.detail).not.toContain(FAKE_TOKEN);
          expect(yield* Ref.get(attempts)).toBe(1);
        }),
      );
    }),
  );

  it.effect("interrupts a slow call and keeps the connection usable", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      yield* withHttpServer(
        serveMcp([McpProtocol.v2025_11_25], interruptTools(started, cancelled)),
        (url) =>
          Effect.gen(function* () {
            const connection = yield* openMcpConnection({
              endpoint: httpEndpoint(url),
              kcode: false,
              cwd: process.cwd(),
              environment: TEST_ENVIRONMENT,
              redact: REDACT,
            });
            const tools = yield* connection.listTools;
            expect(tools.some((tool) => tool.name === "slow")).toBe(true);
            const fiber = yield* Effect.forkChild(
              connection.callTool({ name: "slow", arguments: {}, timeoutMs: 60_000 }),
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
            yield* Deferred.await(cancelled);
            const result = yield* callTool(connection, "echo", { text: "again" });
            expect(result.text).toBe("echo:again");
          }),
      );
    }),
  );
});
