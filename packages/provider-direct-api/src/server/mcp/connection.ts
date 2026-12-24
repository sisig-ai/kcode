import { MCP_TOOL_EXPOSURE_HEADER } from "@kcode/provider-core/server/mcpSession";
import { resolveSpawnCommand } from "@kcode/shared/shell";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { ImageData, Redact, ToolElicitationAnswer } from "../types.ts";

export type McpEndpoint =
  | { kind: "http"; url: string; headers: Readonly<Record<string, string>> }
  | {
      kind: "stdio";
      command: string;
      args: ReadonlyArray<string>;
      env: Readonly<Record<string, string>>;
    };

export interface McpRemoteTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
  images: ReadonlyArray<ImageData>;
}

export class McpConnectionError extends Schema.TaggedError<McpConnectionError>()(
  "McpConnectionError",
  {
    detail: Schema.String,
    unauthorized: Schema.Boolean,
    closed: Schema.Boolean,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface McpConnection {
  readonly listTools: Effect.Effect<ReadonlyArray<McpRemoteTool>, McpConnectionError>;
  readonly callTool: (input: {
    name: string;
    arguments: Record<string, unknown>;
    timeoutMs: number;
    elicit?: (message: string) => Effect.Effect<ToolElicitationAnswer>;
  }) => Effect.Effect<McpCallResult, McpConnectionError>;
}

interface OpenMcpConnectionInput {
  readonly endpoint: McpEndpoint;
  readonly kcode: boolean;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly redact: Redact;
}

const CLIENT_INFO = { name: "kcode", version: "1.0.0" } as const;
const CONNECT_TIMEOUT = Duration.seconds(60);
const MAX_ELICITATION_ROUNDS = 8;
const MAX_OUTPUT_CHARACTERS = 60_000;
const OUTPUT_CUT_NOTE = "[Output cut at 60,000 characters.]";
const MAX_DETAIL_CHARACTERS = 300;
const KCODE_PROTOCOLS: ReadonlyArray<McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>> = [
  McpProtocol.v2026_07_28,
];
const EXTERNAL_PROTOCOLS: ReadonlyArray<McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>> = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
];
const STDIO_CLOSED_PATTERN = /(?:process exited|closed stdout|stdin failed|stdout failed)/iu;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/giu;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]+/gu;
const WHITESPACE = /\s+/gu;
const TRAILING_URL_PUNCTUATION = /[)\],.;:!?]+$/u;
const ACCEPT_OPTION =
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/iu;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripUrlSecrets = (raw: string): string => {
  const trailing = TRAILING_URL_PUNCTUATION.exec(raw)?.[0] ?? "";
  const core = trailing === "" ? raw : raw.slice(0, -trailing.length);
  try {
    const url = new URL(core);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return `[URL]${trailing}`;
  }
};

const cleanDetail = (text: string, redact: Redact): string => {
  const stripped = text.replace(URL_PATTERN, (match) => stripUrlSecrets(match));
  const cleaned = redact(stripped).replace(CONTROL_CHARACTERS, " ").replace(WHITESPACE, " ").trim();
  if (cleaned.length === 0) return "The MCP server did not answer.";
  const characters = Array.from(cleaned);
  return characters.length <= MAX_DETAIL_CHARACTERS
    ? cleaned
    : `${characters.slice(0, MAX_DETAIL_CHARACTERS - 3).join("")}...`;
};

const mapClientError = (
  error: McpClientError.McpClientError,
  endpoint: McpEndpoint,
  redact: Redact,
): McpConnectionError => {
  const reason = error.reason;
  const unauthorized = reason._tag === "HttpError" && reason.status === 401;
  const closed =
    reason._tag === "ClosedError" ||
    (endpoint.kind === "stdio" &&
      reason._tag === "TransportError" &&
      reason.description !== undefined &&
      STDIO_CLOSED_PATTERN.test(reason.description));
  return new McpConnectionError({
    detail: cleanDetail(reason.message, redact),
    unauthorized,
    closed,
  });
};

const isUnsupportedProtocolError = (
  error: McpClientError.McpClientError,
  version: string,
): boolean => {
  const reason = error.reason;
  if (reason._tag === "UnsupportedError") {
    return reason.description.includes("does not support the explicitly selected protocol version");
  }
  if (reason._tag !== "HttpError" && reason._tag !== "ProtocolError") return false;
  if (reason.code !== McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE) return false;
  if (!isRecord(reason.data)) return true;
  return reason.data.requested === undefined || reason.data.requested === version;
};

const makeStdioCommand = Effect.fnUntraced(function* (
  endpoint: Extract<McpEndpoint, { kind: "stdio" }>,
  cwd: string,
  environment: NodeJS.ProcessEnv,
) {
  const env: NodeJS.ProcessEnv = { ...environment, ...endpoint.env };
  const resolved = yield* resolveSpawnCommand(endpoint.command, endpoint.args, {
    env,
    extendEnv: false,
  });
  return ChildProcess.make(resolved.command, resolved.args, {
    cwd,
    env,
    extendEnv: false,
    shell: resolved.shell,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
});

const buildClient = Effect.fn("mcp.buildClient")(function* (
  protocol: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>,
  input: OpenMcpConnectionInput,
): Effect.fn.Return<
  McpClient.McpClient,
  McpClientError.McpClientError,
  Scope.Scope | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner
> {
  const transport =
    input.endpoint.kind === "http"
      ? yield* McpClient.http({
          url: input.endpoint.url,
          protocol,
          headers: {
            ...input.endpoint.headers,
            ...(input.kcode ? { [MCP_TOOL_EXPOSURE_HEADER]: "deferred" } : {}),
          },
        })
      : yield* McpClient.stdio({
          command: yield* makeStdioCommand(input.endpoint, input.cwd, input.environment),
          protocol,
        });
  return yield* McpClient.make({
    ...CLIENT_INFO,
    timeout: CONNECT_TIMEOUT,
    ...(input.kcode ? { capabilities: { elicitation: { form: {} } } } : {}),
  }).pipe(Effect.provideService(McpClient.Transport, transport));
});

const minimalTool = (name: string): McpSchema.Tool =>
  new McpSchema.Tool({ name, inputSchema: { type: "object" } });

const toRemoteTool = (tool: McpSchema.Tool): McpRemoteTool => {
  const title = tool.title ?? tool.annotations?.title;
  return {
    name: tool.name,
    ...(title === undefined ? {} : { title }),
    description: tool.description ?? "",
    inputSchema: { ...tool.inputSchema },
    readOnly: tool.annotations?.readOnlyHint === true,
  };
};

const persistenceDecision = (value: string): "session" | "always" | undefined => {
  const normalized = value.toLowerCase();
  if (normalized.includes("session")) return "session";
  if (
    normalized.includes("always") ||
    normalized.includes("permanent") ||
    normalized.includes("forever") ||
    normalized.includes("persistent")
  ) {
    return "always";
  }
  return undefined;
};

const fieldString = (field: Record<string, unknown>, key: string): string | undefined => {
  const value = field[key];
  return typeof value === "string" ? value : undefined;
};

const fieldOptions = (field: Record<string, unknown>): ReadonlyArray<string> => {
  if (Array.isArray(field.oneOf)) {
    return field.oneOf.flatMap((option) =>
      isRecord(option) && typeof option.const === "string" ? [option.const] : [],
    );
  }
  if (Array.isArray(field.enum)) {
    return field.enum.filter((value): value is string => typeof value === "string");
  }
  return [];
};

const isPersistenceField = (key: string, field: Record<string, unknown>): boolean => {
  const title = fieldString(field, "title") ?? "";
  const description = fieldString(field, "description") ?? "";
  return (
    persistenceDecision(key) !== undefined ||
    key.toLowerCase() === "persist" ||
    persistenceDecision(title) !== undefined ||
    persistenceDecision(description) !== undefined
  );
};

const isAcceptOption = (value: string): boolean =>
  ACCEPT_OPTION.test(value.trim()) && persistenceDecision(value) === undefined;

const buildAcceptanceContent = (requestedSchema: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(requestedSchema)) return undefined;
  const properties = requestedSchema.properties;
  if (properties !== undefined && !isRecord(properties)) return undefined;
  const required = requestedSchema.required;
  if (
    required !== undefined &&
    required !== null &&
    !(Array.isArray(required) && required.every((key) => typeof key === "string"))
  ) {
    return undefined;
  }
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(properties ?? {})) {
    if (!isRecord(field)) return undefined;
    const chosen = fieldOptions(field).find(isAcceptOption);
    if (chosen !== undefined) {
      content[key] = chosen;
      continue;
    }
    if (field.type === "boolean" && isPersistenceField(key, field)) {
      content[key] = false;
    }
  }
  if (
    Array.isArray(required) &&
    required.some((key) => typeof key === "string" && !Object.hasOwn(content, key))
  ) {
    return undefined;
  }
  return content;
};

const answerInputRequest = Effect.fn("mcp.answerInputRequest")(function* (
  request: McpSchema.McpInputRequest,
  elicit: ((message: string) => Effect.Effect<ToolElicitationAnswer>) | undefined,
): Effect.fn.Return<McpSchema.McpInputResponse> {
  if (request.method !== "elicitation/create") return { action: "cancel" };
  const params = request.params;
  if (
    !isRecord(params) ||
    params.mode === "url" ||
    elicit === undefined ||
    typeof params.message !== "string"
  ) {
    return { action: "cancel" };
  }
  const answer = yield* elicit(params.message);
  if (answer === "decline") return { action: "decline" };
  if (answer === "cancel") return { action: "cancel" };
  const content = buildAcceptanceContent(params.requestedSchema);
  if (content === undefined) return { action: "cancel" };
  return { action: "accept", content };
});

const formatCallResult = (result: McpSchema.CallToolResult, redact: Redact): McpCallResult => {
  const texts: Array<string> = [];
  const images: Array<ImageData> = [];
  for (const block of result.content) {
    switch (block.type) {
      case "text":
        texts.push(block.text);
        break;
      case "image":
        images.push({ mimeType: block.mimeType, base64: Base64.encode(block.data) });
        break;
      case "audio":
        texts.push(`[audio ${block.mimeType}]`);
        break;
      case "resource": {
        const resource = block.resource;
        texts.push("text" in resource ? resource.text : `[resource ${resource.uri}]`);
        break;
      }
      case "resource_link":
        texts.push(`[resource ${block.uri}]`);
        break;
    }
  }
  const baseText =
    texts.length > 0
      ? texts.join("\n\n")
      : result.structuredContent === undefined
        ? ""
        : JSON.stringify(result.structuredContent);
  const redacted = redact(baseText);
  const characters = Array.from(redacted);
  const text =
    characters.length > MAX_OUTPUT_CHARACTERS
      ? `${characters.slice(0, MAX_OUTPUT_CHARACTERS).join("")}\n${OUTPUT_CUT_NOTE}`
      : redacted;
  return { text, isError: result.isError === true, images };
};

const callToolWithInput = Effect.fnUntraced(function* (input: {
  readonly client: McpClient.McpClient;
  readonly tool: McpSchema.Tool;
  readonly call: Parameters<McpConnection["callTool"]>[0];
  readonly mapError: (error: McpClientError.McpClientError) => McpConnectionError;
}): Effect.fn.Return<McpSchema.CallToolResult, McpConnectionError> {
  const { client, tool, call, mapError } = input;
  let inputResponses: Readonly<Record<string, McpSchema.McpInputResponse>> | undefined;
  let requestState: string | undefined;
  for (let round = 0; round <= MAX_ELICITATION_ROUNDS; round++) {
    const outcome = yield* Effect.result(
      client.callTool(
        {
          tool,
          arguments: call.arguments,
          ...(inputResponses === undefined ? {} : { inputResponses }),
          ...(requestState === undefined ? {} : { requestState }),
        },
        { timeout: Duration.millis(call.timeoutMs) },
      ),
    );
    if (outcome._tag === "Success") return outcome.success;
    const error = outcome.failure;
    if (error.reason._tag !== "InputRequiredError") return yield* mapError(error);
    if (round === MAX_ELICITATION_ROUNDS) {
      return yield* new McpConnectionError({
        detail: `The MCP tool asked for input more than ${MAX_ELICITATION_ROUNDS} times.`,
        unauthorized: false,
        closed: false,
      });
    }
    const required = error.reason.result;
    const responses: Record<string, McpSchema.McpInputResponse> = {};
    for (const [key, request] of Object.entries(required.inputRequests ?? {})) {
      responses[key] = yield* answerInputRequest(request, call.elicit);
    }
    inputResponses = responses;
    requestState = required.requestState;
  }
  return yield* new McpConnectionError({
    detail: "The MCP tool did not finish.",
    unauthorized: false,
    closed: false,
  });
});

const makeConnection = Effect.fnUntraced(function* (
  client: McpClient.McpClient,
  input: OpenMcpConnectionInput,
): Effect.fn.Return<McpConnection> {
  interface CachedTools {
    readonly tools: ReadonlyArray<McpRemoteTool>;
    readonly raw: ReadonlyMap<string, McpSchema.Tool>;
  }
  const cache = yield* Ref.make<CachedTools | undefined>(undefined);
  const mapError = (error: McpClientError.McpClientError) =>
    mapClientError(error, input.endpoint, input.redact);

  const loadTools = Effect.gen(function* () {
    const listed = yield* client.listTools().pipe(Effect.mapError(mapError));
    const tools = listed.map(toRemoteTool);
    const raw = new Map<string, McpSchema.Tool>();
    for (const tool of listed) {
      if (!raw.has(tool.name)) raw.set(tool.name, tool);
    }
    yield* Ref.set(cache, { tools, raw });
    return tools;
  }).pipe(Effect.tapError(() => Ref.set(cache, undefined)));

  const listTools: McpConnection["listTools"] = Effect.gen(function* () {
    const cached = yield* Ref.get(cache);
    return cached !== undefined ? cached.tools : yield* loadTools;
  });

  const callTool: McpConnection["callTool"] = Effect.fnUntraced(function* (call) {
    const cached = yield* Ref.get(cache);
    const tool = cached?.raw.get(call.name) ?? minimalTool(call.name);
    const outcome = yield* Effect.result(callToolWithInput({ client, tool, call, mapError }));
    if (outcome._tag === "Failure") return yield* outcome.failure;
    if (input.kcode && call.name === "tool_search") {
      yield* loadTools.pipe(Effect.ignore);
    }
    return formatCallResult(outcome.success, input.redact);
  });

  return { listTools, callTool };
});

export const openMcpConnection = Effect.fn("mcp.openMcpConnection")(function* (
  input: OpenMcpConnectionInput,
): Effect.fn.Return<
  McpConnection,
  McpConnectionError,
  Scope.Scope | HttpClient.HttpClient | ChildProcessSpawner.ChildProcessSpawner
> {
  const parentScope = yield* Scope.Scope;
  const protocols = input.kcode ? KCODE_PROTOCOLS : EXTERNAL_PROTOCOLS;
  let lastError: McpClientError.McpClientError | undefined;
  for (const protocol of protocols) {
    const attemptScope = yield* Scope.fork(parentScope, "sequential");
    const attempt = buildClient(protocol, input).pipe(
      Effect.provideService(Scope.Scope, attemptScope),
    );
    const exit = yield* Effect.exit(attempt);
    if (Exit.isSuccess(exit)) {
      return yield* makeConnection(exit.value, input);
    }
    yield* Scope.close(attemptScope, Exit.void).pipe(Effect.ignore);
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    if (error === undefined) {
      return yield* Effect.failCause(
        Cause.map(exit.cause, (causeError) =>
          mapClientError(causeError, input.endpoint, input.redact),
        ),
      );
    }
    lastError = error;
    if (!isUnsupportedProtocolError(error, protocol.protocolVersion)) {
      return yield* mapClientError(error, input.endpoint, input.redact);
    }
  }
  return yield* lastError === undefined
    ? new McpConnectionError({
        detail: "The MCP server did not answer.",
        unauthorized: false,
        closed: false,
      })
    : mapClientError(lastError, input.endpoint, input.redact);
});
