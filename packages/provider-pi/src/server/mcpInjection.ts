import { isCoordinatorRole, trimUnescapedCliArgEdges, type AgentRole } from "@kcode/contracts";
import { tokenizeCliArgs } from "@kcode/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { McpProviderSessionConfig } from "@kcode/provider-core/server/mcpSession";
import {
  PI_KCODE_MCP_EXTENSION_FILENAME,
  PI_KCODE_MCP_EXTENSION_SOURCE,
  KCODE_MCP_BEARER_ENV,
  KCODE_MCP_BROWSER_TOOLS_ENV,
  KCODE_MCP_URL_ENV,
  KCODE_PI_AGENT_ROLE_ENV,
  KCODE_PI_PROJECT_KNOWLEDGE_ENV,
  KCODE_PI_AGENT_INSTRUCTIONS_ENV,
  KCODE_PI_MAESTRO_INSTRUCTIONS_ENV,
  KCODE_PI_RUNTIME_MODE_ENV,
  KCODE_PI_MCP_EXTENSION_PATH_ENV,
} from "./mcpExtensionSource.ts";

const RESERVED_PI_LAUNCH_ARGUMENTS = new Set([
  "--continue",
  "-c",
  "--export",
  "--fork",
  "--help",
  "-h",
  "--list-models",
  "--mode",
  "--no-session",
  "--print",
  "-p",
  "--resume",
  "-r",
  "--session",
  "--session-id",
  "--version",
  "-v",
]);

export const PI_ARGUMENTS_WITH_VALUES = new Set([
  "--api-key",
  "--append-system-prompt",
  "--exclude-tools",
  "-xt",
  "--extension",
  "-e",
  "--model",
  "--models",
  "--name",
  "-n",
  "--prompt-template",
  "--provider",
  "--session-dir",
  "--skill",
  "--system-prompt",
  "--theme",
  "--thinking",
  "--tools",
  "-t",
  "--tui-mode",
  "--use-theme",
]);

const PI_ARGUMENTS_WITHOUT_VALUES = new Set([
  "--approve",
  "-a",
  "--no-approve",
  "-na",
  "--no-builtin-tools",
  "-nbt",
  "--no-context-files",
  "-nc",
  "--no-extensions",
  "-ne",
  "--no-mcp",
  "--no-prompt-templates",
  "-np",
  "--no-skills",
  "-ns",
  "--no-themes",
  "--no-tools",
  "-nt",
  "--offline",
  "--verbose",
]);

export type PiLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string };

function reservedPiArgument(arg: string): string | undefined {
  for (const reserved of RESERVED_PI_LAUNCH_ARGUMENTS) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

function normalizePiBuiltInEqualsArguments(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return args.flatMap((arg) => {
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex <= 0) return [arg];
    const option = arg.slice(0, equalsIndex);
    return PI_ARGUMENTS_WITH_VALUES.has(option) ? [option, arg.slice(equalsIndex + 1)] : [arg];
  });
}

export function resolvePiLaunchArgs(launchArgs: string): PiLaunchArgsResolution {
  // Pi treats equals-form tokens as extension flags; split only known built-ins.
  const args = normalizePiBuiltInEqualsArguments(
    tokenizeCliArgs(trimUnescapedCliArgEdges(launchArgs)),
  );
  let hasProvider = false;
  let hasModel = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedPiArgument(arg);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `Pi launch argument '${reserved}' is controlled by KCode and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: "Pi launch arguments cannot include positional prompts.",
      };
    }
    if (PI_ARGUMENTS_WITH_VALUES.has(arg)) {
      const value = args[index + 1];
      if (value === undefined) {
        return { ok: false, message: `Pi launch argument '${arg}' requires a value.` };
      }
      if (arg === "--provider") hasProvider = true;
      if (arg === "--model") hasModel = true;
      index += 1;
      continue;
    }
    if (PI_ARGUMENTS_WITHOUT_VALUES.has(arg) || (arg.startsWith("--") && arg.includes("="))) {
      continue;
    }
    if (arg.startsWith("--")) {
      // Arbitrary extension flags may consume one following non-flag token.
      if (
        args[index + 1] !== undefined &&
        !args[index + 1]!.startsWith("-") &&
        !args[index + 1]!.startsWith("@")
      ) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `Pi launch argument '${arg}' is not supported by KCode.` };
    }
    return {
      ok: false,
      message: `Pi launch arguments cannot include positional prompt '${arg}'.`,
    };
  }
  if (hasProvider && !hasModel) {
    return { ok: false, message: "Pi launch argument '--provider' requires '--model'." };
  }
  return { ok: true, args };
}

function bearerTokenFromAuthorizationHeader(header: string): string {
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : header;
}

function normalizedPiPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function hasExplicitExtension(args: ReadonlyArray<string>, extensionPath: string): boolean {
  const wanted = normalizedPiPath(extensionPath);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--extension" && arg !== "-e") continue;
    const configured = args[index + 1];
    if (configured !== undefined && normalizedPiPath(configured) === wanted) return true;
    index += 1;
  }
  return false;
}

function withoutExplicitExtensions(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--extension" || arg === "-e") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--extension=") || arg.startsWith("-e=")) continue;
    filtered.push(arg);
  }
  return filtered;
}

function withoutToolSelectionArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--tools" || arg === "-t" || arg === "--exclude-tools" || arg === "-xt") {
      index += 1;
      continue;
    }
    if (
      arg === "--no-tools" ||
      arg === "-nt" ||
      arg === "--no-builtin-tools" ||
      arg === "-nbt" ||
      arg.startsWith("--tools=") ||
      arg.startsWith("-t=") ||
      arg.startsWith("--exclude-tools=") ||
      arg.startsWith("-xt=")
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

function piKCodeMcpExtensionDestPath(cacheDir: string): string {
  return `${cacheDir.replace(/\\/g, "/")}/${PI_KCODE_MCP_EXTENSION_FILENAME}`;
}

export const materializePiKCodeMcpExtension = Effect.fn("materializePiKCodeMcpExtension")(
  function* (cacheDir: string) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(cacheDir, { recursive: true });
    const dest = piKCodeMcpExtensionDestPath(cacheDir);
    const existing = yield* fs.readFileString(dest).pipe(Effect.orElseSucceed(() => ""));
    if (existing !== PI_KCODE_MCP_EXTENSION_SOURCE) {
      // Concurrent pi launches read this file: stage it in a per-call directory
      // and rename so readers and other writers never see a partial file.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const stagingDir = yield* fs.makeTempDirectoryScoped({ directory: cacheDir });
          const staging = `${stagingDir.replace(/\\/g, "/")}/${PI_KCODE_MCP_EXTENSION_FILENAME}`;
          yield* fs.writeFileString(staging, PI_KCODE_MCP_EXTENSION_SOURCE);
          yield* fs.rename(staging, dest).pipe(Effect.retry({ times: 3 }));
        }),
      );
    }
    return dest;
  },
);

export function buildPiRpcLaunch(input: {
  readonly launchArgs: ReadonlyArray<string>;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSession: McpProviderSessionConfig | undefined;
  readonly extensionPath: string | undefined;
  readonly sessionPath?: string | undefined;
  readonly ephemeral?: boolean;
  // KCode stops these processes as soon as they answer. They run --offline because Pi's startup
  // catalog refresh renews expired OAuth tokens, and a stop mid-request loses the rotated one.
  readonly shortLived?: boolean;
  readonly disableExtensions?: boolean;
  readonly disableTools?: boolean;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly agentRole?: AgentRole | undefined;
  /** This project shares standing knowledge through the project_* tools. */
  readonly projectKnowledge?: boolean | undefined;
  /** The coordinator's standing text, already wrapped by the adapter. */
  readonly maestroInstructions?: string | undefined;
  /** The user's Agent Instructions, already wrapped by the adapter. */
  readonly agentInstructions?: string | undefined;
}): {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  const hasKCodeExtension = input.disableExtensions !== true && input.extensionPath !== undefined;
  const hasKCodeMcp = hasKCodeExtension && input.mcpSession !== undefined;
  const extensionSafeArgs =
    input.disableExtensions === true
      ? withoutExplicitExtensions(input.launchArgs)
      : input.launchArgs;
  const launchArgs =
    input.disableTools === true ? withoutToolSelectionArgs(extensionSafeArgs) : extensionSafeArgs;
  const args = [
    "--mode",
    "rpc",
    ...(input.ephemeral === true
      ? ["--no-session"]
      : input.sessionPath !== undefined
        ? ["--session", input.sessionPath]
        : []),
    ...launchArgs,
    ...(input.shortLived === true && !launchArgs.includes("--offline") ? ["--offline"] : []),
    // Restrictions must follow launch args so user flags cannot re-enable unattended tools/extensions.
    ...(input.disableExtensions === true ? ["--no-extensions"] : []),
    ...(input.disableTools === true ? ["--no-tools"] : []),
  ];
  if (
    hasKCodeExtension &&
    input.extensionPath !== undefined &&
    !hasExplicitExtension(args, input.extensionPath)
  ) {
    args.push("--extension", input.extensionPath);
  }
  const environment = { ...input.environment };
  // MCP credentials belong to this KCode session; discard inherited server/parent credentials.
  delete environment[KCODE_MCP_URL_ENV];
  delete environment[KCODE_MCP_BEARER_ENV];
  delete environment[KCODE_MCP_BROWSER_TOOLS_ENV];
  delete environment[KCODE_PI_MCP_EXTENSION_PATH_ENV];
  delete environment[KCODE_PI_AGENT_ROLE_ENV];
  delete environment[KCODE_PI_PROJECT_KNOWLEDGE_ENV];
  delete environment[KCODE_PI_MAESTRO_INSTRUCTIONS_ENV];
  delete environment[KCODE_PI_AGENT_INSTRUCTIONS_ENV];

  return {
    args,
    env: {
      ...environment,
      ...(hasKCodeExtension && input.extensionPath !== undefined
        ? { [KCODE_PI_MCP_EXTENSION_PATH_ENV]: input.extensionPath }
        : {}),
      ...(hasKCodeExtension && input.agentRole !== undefined
        ? { [KCODE_PI_AGENT_ROLE_ENV]: input.agentRole }
        : {}),
      ...(hasKCodeExtension && input.projectKnowledge === true
        ? { [KCODE_PI_PROJECT_KNOWLEDGE_ENV]: "1" }
        : {}),
      ...(hasKCodeExtension &&
      isCoordinatorRole(input.agentRole) &&
      input.maestroInstructions !== undefined &&
      input.maestroInstructions.length > 0
        ? { [KCODE_PI_MAESTRO_INSTRUCTIONS_ENV]: input.maestroInstructions }
        : {}),
      ...(hasKCodeExtension &&
      input.agentInstructions !== undefined &&
      input.agentInstructions.length > 0
        ? { [KCODE_PI_AGENT_INSTRUCTIONS_ENV]: input.agentInstructions }
        : {}),
      ...(hasKCodeExtension && input.runtimeMode !== undefined
        ? {
            [KCODE_PI_RUNTIME_MODE_ENV]:
              input.runtimeMode === "auto" ? "approval-required" : input.runtimeMode,
          }
        : {}),
      ...(hasKCodeMcp && input.mcpSession !== undefined
        ? {
            [KCODE_MCP_URL_ENV]: input.mcpSession.endpoint,
            [KCODE_MCP_BROWSER_TOOLS_ENV]:
              input.mcpSession.capabilities?.has("preview") === true ? "1" : "0",
            [KCODE_MCP_BEARER_ENV]: bearerTokenFromAuthorizationHeader(
              input.mcpSession.authorizationHeader,
            ),
          }
        : {}),
    },
  };
}
