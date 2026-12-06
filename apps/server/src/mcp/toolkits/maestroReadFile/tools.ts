/** The one fork-local MCP tool Maestro keeps: a bounded, secret-safe file read. */
import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@kcode/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MAESTRO_READ_FILE_LIMIT_BYTES = 256 * 1024;

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerConfig.ServerConfig,
  FileSystem.FileSystem,
  Path.Path,
];

export const MaestroReadFileInput = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({
    description:
      "Absolute path, or a path starting with ~. Files must be under the user's home directory or the KCode state directory, and never under a secrets directory.",
  }),
});
export type MaestroReadFileInput = typeof MaestroReadFileInput.Type;

export const MaestroReadFileResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  contents: Schema.String,
  bytes: Schema.Int,
});
export type MaestroReadFileResult = typeof MaestroReadFileResult.Type;

const MaestroReadFileTool = Tool.make("maestro_read_file", {
  description:
    "Read one file (up to 256 KiB) from the user's home directory or the KCode state directory. Secrets directories are refused. Use it for context, never to write. Example: {path:'~/Developer/kcode/package.json'}.",
  parameters: MaestroReadFileInput,
  success: MaestroReadFileResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

export const MaestroReadFileToolkit = Toolkit.make(MaestroReadFileTool);
