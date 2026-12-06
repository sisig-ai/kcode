import { MAESTRO_PROJECT_ID, OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import * as ThreadAccess from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  MAESTRO_READ_FILE_LIMIT_BYTES,
  MaestroReadFileToolkit,
  type MaestroReadFileInput,
} from "./tools.ts";

const SECRET_DIR_NAMES = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".password-store",
  ".config/gh",
  ".config/gcloud",
] as const;

const isWithin = (path: Path.Path, root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  if (relative === "") return true;
  return !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
};

export const layer = McpToolAccess.toLayer(MaestroReadFileToolkit, {
  maestro_read_file: McpToolAccess.reads((input: MaestroReadFileInput) =>
    Effect.gen(function* () {
      const caller = yield* ThreadAccess.readCaller();
      if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This tool is only available to Maestro, in the Maestro project.",
        });
      }
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const home = NodeOS.homedir();
      const requested = input.path.startsWith("~")
        ? path.join(home, input.path.slice(1).replace(/^[/\\]/, ""))
        : input.path;
      const resolved = path.resolve(requested);
      const allowedRoots = [home, config.stateDir].map((root) => path.resolve(root));
      const deniedRoots = [
        config.secretsDir,
        ...SECRET_DIR_NAMES.map((name) => path.join(home, name)),
      ].map((root) => path.resolve(root));

      const allowed = allowedRoots.some((root) => isWithin(path, root, resolved));
      const denied = deniedRoots.some((root) => isWithin(path, root, resolved));
      if (!allowed || denied) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Refusing to read ${resolved}: it is outside the allowed roots (home directory and KCode state directory) or inside a secrets directory.`,
        });
      }

      const info = yield* fileSystem.stat(resolved).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Could not read ${resolved}.`,
            }),
        ),
      );
      if (info.type !== "File") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Could not read ${resolved}: not a regular file.`,
        });
      }
      const bytes = Number(info.size);
      if (bytes > MAESTRO_READ_FILE_LIMIT_BYTES) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Refusing to read ${resolved}: ${bytes} bytes exceeds the ${MAESTRO_READ_FILE_LIMIT_BYTES} byte limit.`,
        });
      }
      const contents = yield* fileSystem.readFileString(resolved).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Could not read ${resolved}.`,
            }),
        ),
      );
      return { path: resolved, contents, bytes };
    }),
  ),
});
