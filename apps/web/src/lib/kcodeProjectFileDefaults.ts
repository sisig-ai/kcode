import {
  KCODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type KCodeProjectFile,
} from "@kcode/contracts";
import { parseKCodeProjectFile } from "@kcode/shared/kcodeProjectFile";
import { executeAtomQuery } from "@kcode/client-runtime/state/runtime";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * Read and decode the project's checked-in `kcode.json`.
 *
 * Imperative counterpart to `useKCodeProjectFileState` for the new-thread path,
 * which resolves defaults at call time rather than render time. The file
 * query atom caches per (environment, cwd), so repeat calls don't re-fetch.
 * Optimistic in-app writes overlay the query result, matching what
 * `useProjectFileQuery` renders. Missing, truncated, or invalid files
 * resolve to null.
 */
export async function readKCodeProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): Promise<KCodeProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, KCODE_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false },
  );
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    KCODE_PROJECT_FILE_NAME,
    result._tag === "Success" ? result.value : null,
  );
  if (data === null || data.truncated) return null;
  return parseKCodeProjectFile(data.contents);
}
