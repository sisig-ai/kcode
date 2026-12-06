import {
  KCODE_PROJECT_FILE_NAME,
  type EnvironmentId,
  type KCodeProjectFile,
  type KCodeProjectFileScript,
} from "@kcode/contracts";
import { parseKCodeProjectFile } from "@kcode/shared/kcodeProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<KCodeProjectFileScript> = [];

export interface KCodeProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid";
  file: KCodeProjectFile | null;
  scripts: ReadonlyArray<KCodeProjectFileScript>;
  refresh: () => void;
}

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
  const refresh = query.refresh;
  if (contents === null) {
    return {
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseKCodeProjectFile(contents);
  if (file === null) {
    return { status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
