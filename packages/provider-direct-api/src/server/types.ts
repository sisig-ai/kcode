import type { ProviderAdapterRuntimePolicy } from "@kcode/provider-core/server/ProviderAdapter";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

export type DirectApiProtocol = "openai" | "openai-responses" | "anthropic";
export type DirectApiAuthHeader = "bearer" | "x-api-key";

/** An image named in history. The bytes are never stored in the transcript. */
export interface ImageRef {
  /** `attachment:<attachment id>`, or `sha256:<hex>` for an image a tool returned. */
  readonly key: string;
  readonly name: string;
  readonly mimeType: string; // image/png | image/jpeg | image/gif | image/webp
  readonly sizeBytes: number;
}

export interface ImageData {
  readonly mimeType: string;
  readonly base64: string;
}

/** A resolved endpoint. `apiKey` is Redacted so it cannot be printed by accident. */
export interface DirectApiConnection {
  readonly protocol: DirectApiProtocol;
  readonly baseUrl: string;
  readonly apiKey: Redacted.Redacted<string>; // "" when none is set
  readonly authHeader: DirectApiAuthHeader;
  /** Named in errors: the instance's display name or the host. */
  readonly label: string;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Raw JSON text as the model wrote it; "" means {}. */
  readonly arguments: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of an object. */
  readonly parameters: Record<string, unknown>;
}

/** Why a reply ended before it was usable. The model is told on the next request. */
export interface ReplyCut {
  readonly reason: "output_limit" | "empty_reply" | "connection";
  /** Names of tool calls the reply had started. None of them ran. */
  readonly droppedTools: ReadonlyArray<string>;
  /** Reasoning took most of the reply. */
  readonly reasoningHeavy: boolean;
  /** KCode stopped the reply because reasoning ran on. */
  readonly stoppedEarly?: boolean;
}

export type ReasoningLimit = "low" | "off";

/** Protocol-neutral history. This is also what is persisted. JSON-safe, already redacted. */
export type TranscriptEntry =
  | { readonly role: "user"; readonly text: string; readonly images?: ReadonlyArray<ImageRef> }
  | {
      readonly role: "assistant";
      readonly text: string;
      /** Provider blocks replayed verbatim within the same turn only. */
      readonly reasoning?: ReadonlyArray<ReasoningBlock>;
      readonly toolCalls: ReadonlyArray<ToolCall>;
      readonly model?: string;
      readonly cut?: ReplyCut;
    }
  | {
      readonly role: "tool";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly output: string;
      readonly isError: boolean;
      readonly images?: ReadonlyArray<ImageRef>;
    }
  | {
      readonly role: "summary";
      readonly text: string;
      readonly beforeTokens?: number;
      readonly afterTokens?: number;
    };
export type ReasoningBlock =
  | { readonly type: "thinking"; readonly text: string; readonly signature?: string }
  | { readonly type: "redacted"; readonly data: string }
  | {
      readonly type: "encrypted";
      readonly id: string;
      readonly data: string;
      readonly text: string;
    };

export interface TokenUsage {
  readonly inputTokens: number; // total prompt tokens INCLUDING cached ones, both protocols
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly reasoningTokens: number;
}

export interface ModelRequest {
  readonly model: string;
  readonly system: string;
  readonly entries: ReadonlyArray<TranscriptEntry>;
  /** Index in `entries` where the current turn starts; reasoning before it is not replayed. */
  readonly currentTurnStart: number;
  readonly tools: ReadonlyArray<ToolDefinition>;
  readonly maxOutputTokens: number | undefined;
  readonly effort?: string;
  /**
   * Set while recovering from a reply that reasoning used up; the client tries it first and falls
   * back to `effort` when the endpoint rejects it.
   */
  readonly reasoningLimit?: ReasoningLimit;
  /** Tools stay listed, but the model must answer with text. */
  readonly toolChoice?: "none";
  readonly images?: ReadonlyMap<string, ImageData>;
}

export type StopReason = "stop" | "tool_calls" | "length" | "content_filter" | "unknown";

export type WireEvent =
  | { readonly type: "model"; readonly model: string }
  | { readonly type: "text"; readonly delta: string }
  | { readonly type: "reasoning"; readonly delta: string }
  /** The connection dropped and the request was sent again; text and reasoning so far are void. */
  | { readonly type: "restart" }
  /** Emitted once, after the stream ended normally. */
  | {
      readonly type: "done";
      readonly stopReason: StopReason;
      readonly text: string;
      readonly reasoning: ReadonlyArray<ReasoningBlock>;
      /** Complete calls in the order the model gave them. */
      readonly toolCalls: ReadonlyArray<ToolCall>;
      readonly usage: TokenUsage | undefined;
      /** The output limit that was sent, when it differs from the request's. */
      readonly outputCap?: number;
    };

export class DirectApiError extends Schema.TaggedError<DirectApiError>()("DirectApiError", {
  kind: Schema.Literals([
    "auth",
    "permission",
    "rate_limit",
    "quota",
    "context_overflow",
    "not_found",
    "invalid_request",
    "server",
    "network",
    "timeout",
    "protocol",
    "content_filter",
  ]),
  /** Already redacted and safe to show the user. */
  detail: Schema.String,
  status: Schema.NullOr(Schema.Int),
  retryable: Schema.Boolean,
  retryAfterMs: Schema.NullOr(Schema.Number),
  contextLimit: Schema.optional(Schema.Struct({ limit: Schema.Int, inputTokens: Schema.Int })),
}) {
  override get message() {
    return this.detail;
  }
}
// No `cause` field on purpose: a fetch cause can hold request headers.

export interface WireRetry {
  readonly attempt: number; // 1-based number of the retry about to happen
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly error: DirectApiError;
}

export interface DirectApiClient {
  /** Interrupting the stream's consumer aborts the HTTP request. */
  readonly stream: (
    request: ModelRequest,
    onRetry?: (retry: WireRetry) => Effect.Effect<void>,
  ) => Stream.Stream<WireEvent, DirectApiError>;
  readonly listModels: Effect.Effect<
    ReadonlyArray<{
      readonly id: string;
      readonly contextWindow?: number;
      readonly maxOutputTokens?: number;
    }>,
    DirectApiError
  >;
}

export type Redact = (text: string) => string;

export interface ToolContext {
  /** Canonical (realpath) working directory. */
  readonly cwd: string;
  /** Canonical extra writable roots of a multi-folder thread. */
  readonly extraRoots: ReadonlyArray<string>;
  /** Exact files outside the roots that may be read, such as this message's attachments. */
  readonly readablePaths: ReadonlySet<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly redact: Redact;
  readonly elicit?: (request: ToolElicitation) => Effect.Effect<ToolElicitationAnswer>;
  /** Undefined when the type is unsupported or the image is too large. */
  readonly saveImage?: (image: ImageData, name: string) => ImageRef | undefined;
}

export type ToolPolicyInput = Pick<
  ProviderAdapterRuntimePolicy,
  "runtimeMode" | "interactionMode" | "agentRole" | "sandboxPolicy" | "approvalPolicy"
>;

export type ToolDecision =
  | { readonly type: "run" }
  | {
      readonly type: "ask";
      readonly kind: "command" | "file-change" | "mcp-elicitation" | "permission";
      readonly prompt: string;
      readonly appName?: string;
    }
  | {
      readonly type: "deny";
      readonly reason: string;
      /** True when the call itself was malformed, not forbidden. */
      readonly invalidArguments?: boolean;
    };

export interface ToolDisplay {
  readonly kind: "read" | "list" | "search" | "file_change" | "command" | "plan" | "mcp" | "web";
  /** Path relative to cwd, search pattern, or command line. */
  readonly subject: string;
  readonly mcp?: {
    readonly serverName: string;
    readonly toolName: string;
    readonly title?: string;
  };
}

export interface ToolResult {
  /** What the model reads. Bounded and redacted. */
  readonly output: string;
  readonly isError: boolean;
  readonly exitCode?: number;
  readonly fileChange?: {
    readonly path: string;
    readonly operation: "create" | "update";
    readonly additions: number;
    readonly deletions: number;
    readonly diff: string;
  };
  readonly matches?: ReadonlyArray<{
    readonly path: string;
    readonly line?: number;
    readonly preview?: string;
  }>;
  readonly planMarkdown?: string;
  readonly images?: ReadonlyArray<ImageRef>;
  readonly webResults?: ReadonlyArray<{
    readonly title?: string;
    readonly url?: string;
    readonly snippet?: string;
  }>;
}

export interface ToolElicitation {
  readonly serverName: string;
  readonly message: string;
}

export type ToolElicitationAnswer = "accept" | "decline" | "cancel";

/** A call whose JSON arguments parsed and matched the tool's schema. */
export interface PreparedToolCall {
  readonly call: ToolCall;
  readonly display: ToolDisplay;
  readonly decision: ToolDecision;
  /** True when it may run beside other calls: only read, list and search. */
  readonly parallelSafe: boolean;
  /** Key for "allow for this session": the exact command for shell, "edits" for file changes. */
  readonly sessionGrantKey: string;
  readonly run: (onOutput: (chunk: string) => Effect.Effect<void>) => Effect.Effect<ToolResult>;
}

export interface ToolRuntime {
  /** The tools offered to the model under this policy. */
  readonly definitions: (policy: ToolPolicyInput) => ReadonlyArray<ToolDefinition>;
  /**
   * Never fails: unknown tools, tools the policy forbids, bad JSON and paths outside the roots
   * come back as a `deny` decision whose reason is sent to the model.
   */
  readonly prepare: (
    call: ToolCall,
    policy: ToolPolicyInput,
    context: ToolContext,
  ) => Effect.Effect<PreparedToolCall>;
}
