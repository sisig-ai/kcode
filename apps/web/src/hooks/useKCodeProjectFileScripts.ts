import {
  KCODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type KCodeProjectFile,
  type KCodeProjectFileScript,
} from "@kcode/contracts";
import { parseKCodeProjectFile } from "@kcode/shared/kcodeProjectFile";
import { useMemo } from "react";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<KCodeProjectFileScript> = [];

export interface KCodeProjectFileState {
  /**
   * - `valid`: kcode.json exists and decoded.
   * - `invalid`: kcode.json exists but fails to decode (the server then ignores
   *   the whole file, including `iconPath` and every script).
   * - `missing`: no readable kcode.json at the workspace root.
   * - `loading`: the file query has not settled yet.
   */
  status: "loading" | "missing" | "invalid" | "valid";
  /** The decoded file when status is `valid`, null otherwise. */
  file: KCodeProjectFile | null;
  scripts: ReadonlyArray<KCodeProjectFileScript>;
}

/**
 * Decoded state of the project's checked-in `kcode.json`, including whether the
 * file exists but is broken — which the runtime otherwise swallows silently.
 */
export function useKCodeProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): KCodeProjectFileState {
  const query = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    KCODE_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  return useMemo(() => {
    if (contents === null) {
      return {
        status: isPending ? "loading" : "missing",
        file: null,
        scripts: NO_SCRIPTS,
      } as const;
    }
    const file = parseKCodeProjectFile(contents);
    if (file === null) {
      return { status: "invalid", file: null, scripts: NO_SCRIPTS } as const;
    }
    return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS } as const;
  }, [contents, isPending]);
}

/**
 * Scripts declared in the project's checked-in `kcode.json`, offered in the
 * scripts menu for import. Missing, truncated, or invalid files resolve to
 * an empty list.
 */
export function useKCodeProjectFileScripts(
  environmentId: EnvironmentId,
  cwd: string | null,
): ReadonlyArray<KCodeProjectFileScript> {
  return useKCodeProjectFileState(environmentId, cwd).scripts;
}
