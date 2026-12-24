import type {
  ProviderInstanceId,
  ProviderThreadId,
  ResolvedMcpServer,
  ThreadId,
} from "@kcode/contracts";
import { mcpServerVariableRecord } from "@kcode/contracts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import type {
  PreparedToolCall,
  Redact,
  ToolCall,
  ToolContext,
  ToolDecision,
  ToolDefinition,
  ToolDisplay,
  ToolPolicyInput,
  ToolResult,
  ToolRuntime,
} from "../types.ts";
import { makeRedactor } from "../wire/redact.ts";
import { makeDeniedToolCall, parseToolArguments } from "../tools/paths.ts";
import {
  openMcpConnection,
  type McpConnection,
  type McpConnectionError,
  type McpEndpoint,
  type McpRemoteTool,
} from "./connection.ts";
import { mcpToolName } from "./names.ts";
import { decideMcpTool, type McpToolPolicyInput } from "./policy.ts";
import { normalizeToolSchema } from "./schema.ts";

export interface McpToolStatus {
  readonly kcode: boolean;
  readonly browser: boolean;
  readonly device: boolean;
  readonly failedServers: ReadonlyArray<string>;
}

export interface McpToolSession {
  readonly refresh: (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly providerThreadId?: ProviderThreadId;
  }) => Effect.Effect<McpToolStatus>;
  readonly runtime: ToolRuntime;
  readonly redact: Redact;
  readonly needsRefresh: Effect.Effect<boolean>;
}

const KCODE_SERVER_NAME = "kcode";
const CONNECT_TIMEOUT = Duration.seconds(60);
const REFRESH_WAIT_TIMEOUT = Duration.seconds(10);
const KCODE_CALL_TIMEOUT_MS = 65 * 60 * 1000;
const OTHER_CALL_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SECRET_LENGTH = 8;
const SENSITIVE_VARIABLE_NAME = /auth|token|key|secret|password|cookie/i;
const BEARER_PREFIX = /^Bearer\s+/i;
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

interface RefreshInput {
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly providerThreadId?: ProviderThreadId;
}

interface RefreshContext extends RefreshInput {
  readonly gatewaySignInRequired?: ((server: string) => Effect.Effect<boolean>) | undefined;
}

interface TargetServer {
  readonly name: string;
  readonly kcode: boolean;
  readonly configKey: string;
  readonly endpoint: McpEndpoint;
}

interface ToolEntry {
  readonly modelName: string;
  readonly server: string;
  readonly tool: string;
  readonly title?: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly kcode: boolean;
}

interface ActiveConnection {
  readonly name: string;
  readonly kcode: boolean;
  readonly configKey: string;
  readonly connection: McpConnection;
  readonly scope: Scope.Closeable;
  readonly tools: ReadonlyArray<McpRemoteTool>;
}

interface PendingConnection {
  readonly name: string;
  readonly configKey: string;
  readonly token: object;
  readonly done: Deferred.Deferred<void>;
  readonly fiber: Fiber.Fiber<void, never>;
  readonly wait: boolean;
}

interface ServerFailure {
  readonly configKey: string;
  readonly detail: string;
  readonly unauthorized: boolean;
  readonly closed: boolean;
}

interface SessionState {
  readonly active: ReadonlyMap<string, ActiveConnection>;
  readonly pending: ReadonlyMap<string, PendingConnection>;
  readonly failures: ReadonlyMap<string, ServerFailure>;
  readonly entries: ReadonlyArray<ToolEntry>;
  readonly byName: ReadonlyMap<string, ToolEntry>;
  readonly capabilities: ReadonlySet<string>;
  readonly lastRefresh: RefreshInput | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sortedRecordKey = (record: Readonly<Record<string, string>>): string =>
  JSON.stringify(
    Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );

const endpointKey = (endpoint: McpEndpoint): string =>
  endpoint.kind === "http"
    ? JSON.stringify(["http", endpoint.url, sortedRecordKey(endpoint.headers)])
    : JSON.stringify(["stdio", endpoint.command, endpoint.args, sortedRecordKey(endpoint.env)]);

const kcodeEndpoint = (input: {
  readonly endpoint: string;
  readonly authorizationHeader: string;
}): McpEndpoint => ({
  kind: "http",
  url: input.endpoint,
  headers: {
    Authorization: input.authorizationHeader,
  },
});

const endpointForServer = (server: ResolvedMcpServer): McpEndpoint =>
  server.transport.type === "stdio"
    ? {
        kind: "stdio",
        command: server.transport.command,
        args: [...server.transport.args],
        env: mcpServerVariableRecord(server.transport.env),
      }
    : {
        kind: "http",
        url: server.transport.url,
        headers: mcpServerVariableRecord(server.transport.headers),
      };

const buildTargets = (
  config:
    | {
        readonly endpoint: string;
        readonly authorizationHeader: string;
        readonly tools?: { readonly servers: ReadonlyArray<ResolvedMcpServer> };
      }
    | undefined,
): ReadonlyMap<string, TargetServer> => {
  const targets = new Map<string, TargetServer>();
  if (config === undefined) return targets;
  const endpoint = kcodeEndpoint(config);
  targets.set(KCODE_SERVER_NAME, {
    name: KCODE_SERVER_NAME,
    kcode: true,
    configKey: endpointKey(endpoint),
    endpoint,
  });
  const servers = [...(config.tools?.servers ?? [])].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const server of servers) {
    const serverEndpoint = endpointForServer(server);
    targets.set(server.name, {
      name: server.name,
      kcode: false,
      configKey: endpointKey(serverEndpoint),
      endpoint: serverEndpoint,
    });
  }
  return targets;
};

const collectSecrets = (config: {
  readonly authorizationHeader: string;
  readonly tools?: { readonly servers: ReadonlyArray<ResolvedMcpServer> };
}): ReadonlyArray<string> => {
  const secrets: Array<string> = [config.authorizationHeader];
  if (BEARER_PREFIX.test(config.authorizationHeader)) {
    secrets.push(config.authorizationHeader.replace(BEARER_PREFIX, ""));
  }
  for (const server of config.tools?.servers ?? []) {
    const variables =
      server.transport.type === "stdio" ? server.transport.env : server.transport.headers;
    for (const variable of variables) {
      if (variable.valueRedacted === true && variable.value.length === 0) continue;
      if (variable.sensitive || SENSITIVE_VARIABLE_NAME.test(variable.name)) {
        secrets.push(variable.value);
      }
    }
  }
  return secrets;
};

const SCHEMA_NAME_MAP_KEYS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

const redactSchemaValue = (value: unknown, redact: Redact): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactSchemaValue(item, redact));
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "$ref") {
      result[key] = item;
      continue;
    }
    if (key === "required" && Array.isArray(item)) {
      result[key] = item;
      continue;
    }
    if (SCHEMA_NAME_MAP_KEYS.has(key) && isRecord(item)) {
      const map: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries(item)) {
        map[name] =
          key === "dependencies" && Array.isArray(entry) ? entry : redactSchemaValue(entry, redact);
      }
      result[key] = map;
      continue;
    }
    result[key] = redactSchemaValue(item, redact);
  }
  return result;
};

const redactSchema = (schema: Record<string, unknown>, redact: Redact): Record<string, unknown> => {
  const redacted = redactSchemaValue(schema, redact);
  return isRecord(redacted) ? redacted : schema;
};

const buildEntries = (
  active: ReadonlyMap<string, ActiveConnection>,
  redact: Redact,
): {
  readonly entries: ReadonlyArray<ToolEntry>;
  readonly byName: ReadonlyMap<string, ToolEntry>;
} => {
  const ordered = [...active.values()].sort((left, right) => {
    if (left.kcode !== right.kcode) return left.kcode ? -1 : 1;
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  });
  const seen = new Set<string>();
  const entries: Array<ToolEntry> = [];
  for (const connection of ordered) {
    for (const tool of connection.tools) {
      const modelName = mcpToolName(connection.name, tool.name);
      if (seen.has(modelName)) continue;
      seen.add(modelName);
      entries.push({
        modelName,
        server: connection.name,
        tool: tool.name,
        ...(tool.title === undefined ? {} : { title: tool.title }),
        description: tool.description,
        parameters: redactSchema(normalizeToolSchema(tool.inputSchema), redact),
        readOnly: tool.readOnly,
        kcode: connection.kcode,
      });
    }
  }
  return { entries, byName: new Map(entries.map((entry) => [entry.modelName, entry])) };
};

const replaceActive = (
  state: SessionState,
  active: ReadonlyMap<string, ActiveConnection>,
  redact: Redact,
): SessionState => ({ ...state, active, ...buildEntries(active, redact) });

const policyInputFor = (entry: {
  readonly server: string;
  readonly tool: string;
  readonly readOnly: boolean;
  readonly kcode: boolean;
}): McpToolPolicyInput => ({
  server: entry.server,
  tool: entry.tool,
  readOnly: entry.readOnly,
  kcode: entry.kcode,
});

const displayFor = (entry: ToolEntry, context: ToolContext): ToolDisplay => ({
  kind: "mcp",
  subject: context.redact(`${entry.server}: ${entry.title ?? entry.tool}`),
  mcp: {
    serverName: entry.server,
    toolName: entry.tool,
    ...(entry.title === undefined ? {} : { title: context.redact(entry.title) }),
  },
});

const errorResult = (output: string): ToolResult => ({ output, isError: true });

const imageName = (index: number, mimeType: string): string =>
  `image-${index + 1}.${IMAGE_EXTENSIONS[mimeType] ?? "bin"}`;

const parseUnknownName = (name: string): { readonly server: string; readonly tool: string } => {
  const rest = name.startsWith("mcp__") ? name.slice("mcp__".length) : name;
  const separator = rest.indexOf("__");
  return separator < 0
    ? { server: rest, tool: "" }
    : { server: rest.slice(0, separator), tool: rest.slice(separator + 2) };
};

export const makeMcpToolSession = Effect.fn("mcp.makeMcpToolSession")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly builtIn: ToolRuntime;
  readonly redact: Redact;
  readonly open?: typeof openMcpConnection;
}): Effect.fn.Return<
  McpToolSession,
  never,
  | Scope.Scope
  | McpProviderSessions.McpProviderSessions
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
> {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const sessionScope = yield* Effect.scope;
  const httpClient = yield* HttpClient.HttpClient;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const openFn = input.open ?? openMcpConnection;

  const secretSet = new Set<string>();
  let secretRedactor: Redact = (text) => text;
  const redact: Redact = (text) => input.redact(secretRedactor(text));
  const addSecrets = (values: ReadonlyArray<string>): void => {
    let changed = false;
    for (const value of values) {
      if (value.length < MIN_SECRET_LENGTH || secretSet.has(value)) continue;
      secretSet.add(value);
      changed = true;
    }
    if (changed) secretRedactor = makeRedactor([...secretSet]);
  };

  const stateRef = yield* Ref.make<SessionState>({
    active: new Map(),
    pending: new Map(),
    failures: new Map(),
    entries: [],
    byName: new Map(),
    capabilities: new Set(),
    lastRefresh: undefined,
  });

  const refreshLock = yield* Semaphore.make(1);
  const reconnectLock = yield* Semaphore.make(1);
  const needsRefreshRef = yield* Ref.make(false);

  const statusOf = (state: SessionState): McpToolStatus => {
    const kcode = state.active.has(KCODE_SERVER_NAME);
    return {
      kcode,
      browser: kcode && state.capabilities.has("preview"),
      device: kcode && state.capabilities.has("device"),
      failedServers: [...state.failures.keys()].filter((name) => name !== KCODE_SERVER_NAME).sort(),
    };
  };

  const reportFailure = Effect.fn("mcp.reportFailure")(function* (
    refreshInput: RefreshContext,
    name: string,
    failure: ServerFailure,
  ): Effect.fn.Return<void> {
    yield* Effect.logWarning(`MCP server ${name} failed to start: ${failure.detail}`, {
      server: name,
      detail: failure.detail,
    });
    if (name === KCODE_SERVER_NAME) return;
    const signIn =
      refreshInput.gatewaySignInRequired === undefined
        ? false
        : yield* refreshInput.gatewaySignInRequired(name);
    const providerThreadId = refreshInput.providerThreadId;
    yield* mcpSessions.reportStartup(refreshInput.threadId, input.instanceId, name, {
      canDisable: true,
      ...(signIn && providerThreadId !== undefined
        ? { signIn: { threadId: refreshInput.threadId, providerThreadId } }
        : {}),
    });
  });

  const reportSuccess = (threadId: ThreadId, name: string): Effect.Effect<void> =>
    name === KCODE_SERVER_NAME
      ? Effect.void
      : mcpSessions.reportStartup(threadId, input.instanceId, name, null);

  const openAndList = Effect.fn("mcp.openAndList")(function* (
    scope: Scope.Closeable,
    endpoint: McpEndpoint,
    kcode: boolean,
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ): Effect.fn.Return<
    { readonly connection: McpConnection; readonly tools: ReadonlyArray<McpRemoteTool> },
    McpConnectionError
  > {
    const connection = yield* openFn({ endpoint, kcode, cwd, environment, redact }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      Effect.provideService(Scope.Scope, scope),
    );
    const tools = yield* connection.listTools;
    return { connection, tools };
  });

  const dropConnection = Effect.fn("mcp.dropConnection")(function* (
    name: string,
    expected?: McpConnection,
    markNeedsRefresh = true,
  ) {
    const removed = yield* Ref.modify(stateRef, (state) => {
      const current = state.active.get(name);
      if (current === undefined || (expected !== undefined && current.connection !== expected)) {
        return [undefined, state] as const;
      }
      const active = new Map(state.active);
      active.delete(name);
      return [current, replaceActive(state, active, redact)] as const;
    });
    if (removed !== undefined) {
      if (markNeedsRefresh) yield* Ref.set(needsRefreshRef, true);
      yield* Scope.close(removed.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const refreshKcodeTools = Effect.fn("mcp.refreshKcodeTools")(function* (
    active: ActiveConnection,
    connection: McpConnection,
  ) {
    const outcome = yield* Effect.result(
      Effect.timeoutOption(connection.listTools, CONNECT_TIMEOUT),
    );
    if (Result.isFailure(outcome)) {
      if (outcome.failure.closed || (active.kcode && outcome.failure.unauthorized)) {
        yield* dropConnection(active.name, connection);
      }
      return;
    }
    const tools = Option.getOrUndefined(outcome.success);
    if (tools === undefined) return;
    yield* Ref.modify(stateRef, (state) => {
      const current = state.active.get(active.name);
      if (current === undefined || current.connection !== connection) {
        return [undefined, state] as const;
      }
      const next = { ...current, tools };
      const activeMap = new Map(state.active).set(active.name, next);
      return [next, replaceActive(state, activeMap, redact)] as const;
    });
  });

  const connectTarget = Effect.fn("mcp.connectTarget")(function* (
    target: TargetServer,
    token: object,
    done: Deferred.Deferred<void>,
    refreshInput: RefreshContext,
  ) {
    const connScope = yield* Scope.fork(sessionScope, "parallel");
    let handedOff = false;
    const work = Effect.gen(function* () {
      const outcome = yield* Effect.result(
        Effect.timeoutOption(
          openAndList(
            connScope,
            target.endpoint,
            target.kcode,
            refreshInput.cwd,
            refreshInput.environment,
          ),
          CONNECT_TIMEOUT,
        ),
      );
      const opened = Result.isSuccess(outcome) ? Option.getOrUndefined(outcome.success) : undefined;
      if (opened !== undefined) {
        const entry: ActiveConnection = {
          name: target.name,
          kcode: target.kcode,
          configKey: target.configKey,
          connection: opened.connection,
          scope: connScope,
          tools: opened.tools,
        };
        const applied = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const changed = yield* Ref.modify(stateRef, (state) => {
              const pending = state.pending.get(target.name);
              if (pending?.token !== token) return [false, state] as const;
              const active = new Map(state.active).set(target.name, entry);
              const pendingMap = new Map(state.pending);
              pendingMap.delete(target.name);
              const failures = new Map(state.failures);
              failures.delete(target.name);
              return [
                true,
                { ...replaceActive(state, active, redact), pending: pendingMap, failures },
              ] as const;
            });
            if (changed) handedOff = true;
            return changed;
          }),
        );
        if (!applied) return;
        yield* reportSuccess(refreshInput.threadId, target.name);
        return;
      }
      const failure: ServerFailure = Result.isFailure(outcome)
        ? {
            configKey: target.configKey,
            detail: outcome.failure.detail,
            unauthorized: outcome.failure.unauthorized,
            closed: outcome.failure.closed,
          }
        : {
            configKey: target.configKey,
            detail: "The server did not answer in time.",
            unauthorized: false,
            closed: false,
          };
      const applied = yield* Ref.modify(stateRef, (state) => {
        const pending = state.pending.get(target.name);
        if (pending?.token !== token) return [false, state] as const;
        const pendingMap = new Map(state.pending);
        pendingMap.delete(target.name);
        const failures = new Map(state.failures).set(target.name, failure);
        return [true, { ...state, pending: pendingMap, failures }] as const;
      });
      if (!applied) return;
      yield* reportFailure(refreshInput, target.name, failure);
    });
    yield* Effect.ensuring(
      work,
      Effect.gen(function* () {
        if (!handedOff) yield* Scope.close(connScope, Exit.void).pipe(Effect.ignore);
        yield* Deferred.succeed(done, undefined).pipe(Effect.ignore);
      }),
    );
  });

  const startTarget = Effect.fn("mcp.startTarget")(function* (
    target: TargetServer,
    refreshInput: RefreshContext,
    wait: boolean,
  ) {
    const token = {};
    const done = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const worker = Effect.gen(function* () {
      yield* Deferred.await(gate);
      yield* connectTarget(target, token, done, refreshInput);
    });
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkIn(worker, sessionScope);
        const pending: PendingConnection = {
          name: target.name,
          configKey: target.configKey,
          token,
          done,
          fiber,
          wait,
        };
        yield* Ref.update(stateRef, (state) => {
          if (state.pending.has(target.name) || state.active.has(target.name)) return state;
          const pendingMap = new Map(state.pending).set(target.name, pending);
          return { ...state, pending: pendingMap };
        });
        yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore);
      }),
    );
  });

  const reconnectKcode = Effect.fn("mcp.reconnectKcode")(function* (
    previous: McpConnection,
  ): Effect.fn.Return<ActiveConnection | undefined, never> {
    return yield* reconnectLock.withPermits(1)(
      Effect.gen(function* () {
        const currentState = yield* Ref.get(stateRef);
        const live = currentState.active.get(KCODE_SERVER_NAME);
        if (live !== undefined && live.connection !== previous) return live;
        const last = currentState.lastRefresh;
        if (last === undefined) return undefined;
        const config = yield* mcpSessions.read(last.threadId);
        if (config === undefined) return undefined;
        addSecrets(collectSecrets(config));
        yield* dropConnection(KCODE_SERVER_NAME, previous, false);
        const endpoint = kcodeEndpoint(config);
        const connScope = yield* Scope.fork(sessionScope, "parallel");
        let handedOff = false;
        let stored: ActiveConnection | undefined;
        const work = Effect.gen(function* () {
          const outcome = yield* Effect.result(
            Effect.timeoutOption(
              openAndList(connScope, endpoint, true, last.cwd, last.environment),
              CONNECT_TIMEOUT,
            ),
          );
          const opened = Result.isSuccess(outcome)
            ? Option.getOrUndefined(outcome.success)
            : undefined;
          if (opened === undefined) return;
          const entry: ActiveConnection = {
            name: KCODE_SERVER_NAME,
            kcode: true,
            configKey: endpointKey(endpoint),
            connection: opened.connection,
            scope: connScope,
            tools: opened.tools,
          };
          const applied = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const changed = yield* Ref.modify(stateRef, (state) => {
                if (state.pending.has(KCODE_SERVER_NAME)) return [false, state] as const;
                const active = new Map(state.active).set(KCODE_SERVER_NAME, entry);
                const failures = new Map(state.failures);
                return [true, { ...replaceActive(state, active, redact), failures }] as const;
              });
              if (changed) {
                handedOff = true;
                stored = entry;
              }
              return changed;
            }),
          );
          if (!applied) return;
        });
        yield* Effect.ensuring(
          work,
          Effect.suspend(() =>
            handedOff ? Effect.void : Scope.close(connScope, Exit.void).pipe(Effect.ignore),
          ),
        );
        if (stored === undefined) yield* Ref.set(needsRefreshRef, true);
        return stored;
      }),
    );
  });

  const refreshInner = Effect.fn("mcp.refresh")(function* (
    refreshInput: RefreshInput,
  ): Effect.fn.Return<McpToolStatus, never> {
    const config = yield* mcpSessions.read(refreshInput.threadId);
    if (config !== undefined) addSecrets(collectSecrets(config));
    const safeEnvironment: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(refreshInput.environment)) {
      if (value === undefined) continue;
      if (value.length > 0 && redact(value) !== value) continue;
      safeEnvironment[name] = value;
    }
    const safeInput: RefreshInput = { ...refreshInput, environment: safeEnvironment };
    const targets = buildTargets(config);
    const refreshContext: RefreshContext = {
      ...safeInput,
      ...(config?.gatewaySignInRequired === undefined
        ? {}
        : { gatewaySignInRequired: config.gatewaySignInRequired }),
    };
    yield* Ref.set(needsRefreshRef, false);

    yield* Ref.update(stateRef, (state) => ({
      ...state,
      capabilities: new Set(config?.capabilities ?? []),
      lastRefresh: safeInput,
    }));

    const removedActive = yield* Ref.modify(stateRef, (state) => {
      const active = new Map(state.active);
      const removed: Array<ActiveConnection> = [];
      for (const [name, connection] of state.active) {
        const target = targets.get(name);
        if (target === undefined || target.configKey !== connection.configKey) {
          active.delete(name);
          removed.push(connection);
        }
      }
      if (removed.length === 0) return [removed, state] as const;
      return [removed, replaceActive(state, active, redact)] as const;
    });
    for (const connection of removedActive) {
      yield* Scope.close(connection.scope, Exit.void).pipe(Effect.ignore);
    }

    const removedPending = yield* Ref.modify(stateRef, (state) => {
      const pending = new Map(state.pending);
      const removed: Array<PendingConnection> = [];
      for (const [name, connection] of state.pending) {
        const target = targets.get(name);
        if (target === undefined || target.configKey !== connection.configKey) {
          pending.delete(name);
          removed.push(connection);
        }
      }
      if (removed.length === 0) return [removed, state] as const;
      return [removed, { ...state, pending }] as const;
    });
    for (const connection of removedPending) {
      yield* Fiber.interrupt(connection.fiber).pipe(Effect.ignore);
    }

    const current = yield* Ref.get(stateRef);
    const clearedFailures = [...current.failures.keys()].filter((name) => {
      const target = targets.get(name);
      return target === undefined || current.active.has(name);
    });
    if (clearedFailures.length > 0) {
      yield* Ref.update(stateRef, (state) => {
        const failures = new Map(state.failures);
        for (const name of clearedFailures) failures.delete(name);
        return { ...state, failures };
      });
      for (const name of clearedFailures) {
        yield* reportSuccess(refreshInput.threadId, name);
      }
    }

    const stateBeforeStart = yield* Ref.get(stateRef);
    for (const target of targets.values()) {
      if (stateBeforeStart.active.has(target.name) || stateBeforeStart.pending.has(target.name)) {
        continue;
      }
      const failed = stateBeforeStart.failures.get(target.name);
      const retryOfFailure =
        target.name !== KCODE_SERVER_NAME && failed?.configKey === target.configKey;
      yield* startTarget(target, refreshContext, !retryOfFailure);
    }

    const pendingDone = [...(yield* Ref.get(stateRef)).pending.values()]
      .filter((connection) => connection.wait)
      .map((connection) => connection.done);
    if (pendingDone.length > 0) {
      yield* Effect.timeoutOption(
        Effect.forEach(pendingDone, (done) => Deferred.await(done), {
          concurrency: "unbounded",
        }),
        REFRESH_WAIT_TIMEOUT,
      );
    }

    return statusOf(yield* Ref.get(stateRef));
  });

  const refresh = (refreshInput: RefreshInput): Effect.Effect<McpToolStatus> =>
    refreshLock.withPermits(1)(refreshInner(refreshInput));

  const prepareResolved = (
    entry: ToolEntry,
    call: ToolCall,
    policy: ToolPolicyInput,
    context: ToolContext,
  ): PreparedToolCall => {
    const display = displayFor(entry, context);
    const sessionGrantKey = `mcp\0${entry.server}\0${entry.tool}`;
    const parsed = parseToolArguments(call);
    if (!parsed.ok) {
      return makeDeniedToolCall({
        call,
        display,
        reason: context.redact("Arguments must be valid JSON."),
        sessionGrantKey,
      });
    }
    if (!isRecord(parsed.value)) {
      return makeDeniedToolCall({
        call,
        display,
        reason: context.redact("Tool arguments must be a JSON object."),
        sessionGrantKey,
      });
    }
    const argumentsObject = parsed.value;
    const decision = decideMcpTool(policyInputFor(entry), policy);
    if (decision.type === "deny") {
      return makeDeniedToolCall({
        call,
        display,
        reason: context.redact(decision.reason),
        sessionGrantKey,
      });
    }
    const safeDecision: ToolDecision =
      decision.type === "ask"
        ? {
            ...decision,
            prompt: context.redact(decision.prompt),
            ...(decision.appName === undefined
              ? {}
              : { appName: context.redact(decision.appName) }),
          }
        : decision;

    const execute = Effect.fn("mcp.executeTool")(function* (): Effect.fn.Return<ToolResult> {
      const decisionAgain = decideMcpTool(policyInputFor(entry), policy);
      if (
        decisionAgain.type === "deny" ||
        (decision.type === "run" && decisionAgain.type !== "run")
      ) {
        const reason =
          decisionAgain.type === "deny"
            ? decisionAgain.reason
            : "The tool is no longer allowed by the current policy.";
        return errorResult(context.redact(`Denied: ${reason}`));
      }

      const toolElicit = context.elicit;
      const elicit =
        toolElicit === undefined
          ? undefined
          : (message: string) => toolElicit({ serverName: entry.server, message });
      const timeoutMs = entry.kcode ? KCODE_CALL_TIMEOUT_MS : OTHER_CALL_TIMEOUT_MS;
      const invoke = (connection: McpConnection) =>
        connection.callTool({
          name: entry.tool,
          arguments: argumentsObject,
          timeoutMs,
          ...(elicit === undefined ? {} : { elicit }),
        });

      let active = (yield* Ref.get(stateRef)).active.get(entry.server);
      if (active === undefined && entry.kcode) {
        active = yield* reconnectLock.withPermits(1)(
          Ref.get(stateRef).pipe(Effect.map((state) => state.active.get(entry.server))),
        );
      }
      if (active === undefined) {
        return errorResult(
          context.redact(`${entry.server} did not answer: the server is not connected.`),
        );
      }
      let used = active;
      let result = yield* Effect.result(invoke(used.connection));
      if (Result.isFailure(result) && entry.kcode && result.failure.unauthorized) {
        const reconnected = yield* reconnectKcode(used.connection);
        if (reconnected !== undefined) {
          used = reconnected;
          result = yield* Effect.result(invoke(reconnected.connection));
        }
      }
      if (Result.isFailure(result)) {
        const error = result.failure;
        if (error.closed || (entry.kcode && error.unauthorized)) {
          yield* dropConnection(entry.server, used.connection);
        }
        return errorResult(context.redact(`${entry.server} did not answer: ${error.detail}`));
      }
      if (entry.kcode && entry.tool === "tool_search") {
        yield* refreshKcodeTools(used, used.connection);
      }
      const success = result.success;
      const images = success.images.flatMap((image, index) => {
        const saved = context.saveImage?.(image, imageName(index, image.mimeType));
        return saved === undefined ? [] : [saved];
      });
      return {
        output: context.redact(success.text),
        isError: success.isError,
        ...(images.length > 0 ? { images } : {}),
      };
    });

    return {
      call,
      display,
      decision: safeDecision,
      parallelSafe: entry.readOnly,
      sessionGrantKey,
      run: () => execute(),
    };
  };

  const prepareMcp = (
    call: ToolCall,
    policy: ToolPolicyInput,
    context: ToolContext,
  ): Effect.Effect<PreparedToolCall> => {
    const known = Ref.getUnsafe(stateRef).byName.get(call.name);
    if (known !== undefined) return Effect.succeed(prepareResolved(known, call, policy, context));
    if (!call.name.startsWith(`mcp__${KCODE_SERVER_NAME}__`)) {
      const parsed = parseUnknownName(call.name);
      return Effect.succeed(
        makeDeniedToolCall({
          call,
          display: {
            kind: "mcp",
            subject: context.redact(`${parsed.server}: ${parsed.tool}`),
            mcp: { serverName: parsed.server, toolName: parsed.tool },
          },
          reason: context.redact("The MCP server or tool is not available."),
          sessionGrantKey: `mcp\0${parsed.server}\0${parsed.tool}`,
        }),
      );
    }
    const tool = call.name.slice(`mcp__${KCODE_SERVER_NAME}__`.length);
    const unknownEntry: ToolEntry = {
      modelName: call.name,
      server: KCODE_SERVER_NAME,
      tool,
      description: "",
      parameters: { type: "object", properties: {} },
      readOnly: false,
      kcode: true,
    };
    return Effect.succeed(prepareResolved(unknownEntry, call, policy, context));
  };

  const runtime: ToolRuntime = {
    definitions: (policy) => {
      const builtIn = input.builtIn.definitions(policy);
      const entries = Ref.getUnsafe(stateRef).entries;
      if (entries.length === 0) return builtIn;
      const definitions: Array<ToolDefinition> = [...builtIn];
      for (const entry of entries) {
        const decision = decideMcpTool(policyInputFor(entry), policy);
        if (decision.type === "deny") continue;
        definitions.push({
          name: entry.modelName,
          description: redact(entry.description),
          parameters: entry.parameters,
        });
      }
      return definitions;
    },
    prepare: (call, policy, context) =>
      call.name.startsWith("mcp__")
        ? prepareMcp(call, policy, context)
        : input.builtIn.prepare(call, policy, context),
  };

  const needsRefresh: Effect.Effect<boolean> = Effect.gen(function* () {
    if (yield* Ref.get(needsRefreshRef)) return true;
    const state = yield* Ref.get(stateRef);
    if (state.active.size === 0 && state.pending.size === 0) return false;
    const last = state.lastRefresh;
    if (last === undefined) return false;
    return (yield* mcpSessions.read(last.threadId)) === undefined;
  });

  return { refresh, runtime, redact, needsRefresh };
});
