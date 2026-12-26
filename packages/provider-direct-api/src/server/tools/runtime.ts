import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type {
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolDisplay,
  ToolPolicyInput,
  ToolRuntime,
} from "../types.ts";
import { WebTransportService } from "../web/transport.ts";
import {
  writeFileDefinition,
  editFileDefinition,
  prepareWriteFile,
  prepareEditFile,
} from "./editFiles.ts";
import { proposePlanDefinition, prepareProposePlan } from "./plan.ts";
import { makeDeniedToolCall, type ToolServices } from "./paths.ts";
import { readFileDefinition, prepareReadFile } from "./readFile.ts";
import {
  listFilesDefinition,
  prepareListFiles,
  prepareSearchFiles,
  searchFilesDefinition,
} from "./searchFiles.ts";
import { prepareShell, shellDefinition } from "./shell.ts";
import { availableTools, decide, type ToolName } from "./policy.ts";
import { makeWebFetchPrepare, webFetchDefinition } from "./webFetch.ts";
import { makeWebSearchPrepare, webSearchDefinition } from "./webSearch.ts";

const DEFINITIONS: Readonly<Record<ToolName, ToolDefinition>> = {
  read_file: readFileDefinition,
  list_files: listFilesDefinition,
  search_files: searchFilesDefinition,
  edit_file: editFileDefinition,
  write_file: writeFileDefinition,
  shell: shellDefinition,
  web_fetch: webFetchDefinition,
  web_search: webSearchDefinition,
  propose_plan: proposePlanDefinition,
};

const TOOL_ORDER = [
  "read_file",
  "list_files",
  "search_files",
  "edit_file",
  "write_file",
  "shell",
  "web_fetch",
  "web_search",
  "propose_plan",
] as const;

const TOOL_DISPLAY_KINDS: Readonly<Record<ToolName, ToolDisplay["kind"]>> = {
  read_file: "read",
  list_files: "list",
  search_files: "search",
  edit_file: "file_change",
  write_file: "file_change",
  shell: "command",
  web_fetch: "web",
  web_search: "web",
  propose_plan: "plan",
};

function isToolName(name: string): name is ToolName {
  return Object.prototype.hasOwnProperty.call(DEFINITIONS, name);
}

function displayKindFor(name: string): ToolDisplay["kind"] {
  return isToolName(name) ? TOOL_DISPLAY_KINDS[name] : "read";
}

export const makeToolRuntime: Effect.Effect<ToolRuntime, never, ToolServices> = Effect.gen(
  function* () {
    const services = yield* Effect.context<ToolServices>();
    const transport = yield* WebTransportService;
    const searchSemaphore = yield* Semaphore.make(1);
    const prepareWebFetch = makeWebFetchPrepare(transport);
    const prepareWebSearch = makeWebSearchPrepare(transport, searchSemaphore);

    const definitions = (policy: ToolPolicyInput): ReadonlyArray<ToolDefinition> => {
      const available = availableTools(policy);
      return TOOL_ORDER.filter((name) => available.has(name)).map((name) => DEFINITIONS[name]);
    };

    const prepare = (
      call: ToolCall,
      policy: ToolPolicyInput,
      context: ToolContext,
    ): Effect.Effect<PreparedToolCall> => {
      const prepared = Effect.gen(function* () {
        if (!isToolName(call.name)) {
          const reason = context.redact(`Unknown tool: ${call.name}.`);
          return makeDeniedToolCall({
            call,
            display: { kind: "read", subject: context.redact(call.name) },
            reason,
            sessionGrantKey: context.redact(call.name),
          });
        }
        if (!availableTools(policy).has(call.name)) {
          const decision = decide(call.name, policy);
          const reason = context.redact(
            decision.type === "deny"
              ? decision.reason
              : `Tool ${call.name} is not available in this mode.`,
          );
          return makeDeniedToolCall({
            call,
            display: { kind: displayKindFor(call.name), subject: context.redact(call.name) },
            reason,
            sessionGrantKey: context.redact(call.name),
          });
        }
        switch (call.name) {
          case "read_file":
            return yield* prepareReadFile(call, policy, context);
          case "list_files":
            return yield* prepareListFiles(call, policy, context);
          case "search_files":
            return yield* prepareSearchFiles(call, policy, context);
          case "edit_file":
            return yield* prepareEditFile(call, policy, context);
          case "write_file":
            return yield* prepareWriteFile(call, policy, context);
          case "shell":
            return yield* prepareShell(call, policy, context);
          case "web_fetch":
            return yield* prepareWebFetch(call, policy, context);
          case "web_search":
            return yield* prepareWebSearch(call, policy, context);
          case "propose_plan":
            return yield* prepareProposePlan(call, policy, context);
        }
      }).pipe(
        Effect.provide(services),
        Effect.catchCause(() =>
          Effect.succeed(
            makeDeniedToolCall({
              call,
              display: { kind: displayKindFor(call.name), subject: context.redact(call.name) },
              reason: context.redact("Could not prepare the tool call."),
              sessionGrantKey: context.redact(call.name),
            }),
          ),
        ),
      );

      return prepared.pipe(
        Effect.map((callResult): PreparedToolCall => {
          const decision = callResult.decision;
          if (decision.type === "deny") {
            if (decision.invalidArguments === true) return callResult;
            return {
              ...callResult,
              run: () =>
                Effect.succeed({
                  isError: true,
                  output: `Denied: ${decision.reason}`,
                }),
            };
          }
          return callResult;
        }),
      );
    };

    return { definitions, prepare };
  },
);
