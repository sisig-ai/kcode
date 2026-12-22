import { resolveFilesystemReadAccess } from "@kcode/client-runtime/state/filesystem";
import { isScratchProject } from "@kcode/client-runtime/state/projects";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import type { ProjectReadFileResult } from "@kcode/contracts";
import { DEFAULT_SERVER_SETTINGS, KCODE_PROJECT_FILE_NAME } from "@kcode/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@kcode/shared/projectSettings";
import { parseKCodeProjectFile } from "@kcode/shared/kcodeProjectFile";

import { useMessages } from "gt-react-native";

import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentConnection } from "../../state/presentation";
import { useProjectHasThreads } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";

/**
 * A project's new-task defaults: server settings merged with its kcode.json. The
 * new-task flow and the home pending-drafts list both read the default
 * workspace mode here, so a draft that never picked one shows what it sends.
 * Every read is a shared per-environment or per-project atom.
 */
export function useNewTaskProjectDefaults(project: EnvironmentProject | null) {
  const m = useMessages();
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const isScratch =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  const hasWorkspace = project !== null && project.workspaceRoot !== "";
  const fileAccessSession = useEnvironmentQuery(
    hasWorkspace ? environmentSession.sessionStateAtom(project.environmentId) : null,
  );
  const fileEnvironment = useEnvironmentConnection(project?.environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const fileAccessPending = hasWorkspace && fileAccess.isPending;
  const kcodeProjectFileQuery = useEnvironmentQuery(
    fileAccess.canReadFiles && hasWorkspace
      ? projectEnvironment.readFile({
          environmentId: project.environmentId,
          input: {
            cwd: project.workspaceRoot,
            relativePath: KCODE_PROJECT_FILE_NAME,
            allowMissing: true,
          },
        })
      : null,
  );
  const kcodeProjectFileData = kcodeProjectFileQuery.data as ProjectReadFileResult | null;
  const kcodeProjectFile =
    kcodeProjectFileData === null ||
    kcodeProjectFileData.exists === false ||
    kcodeProjectFileData.truncated
      ? null
      : parseKCodeProjectFile(kcodeProjectFileData.contents);
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    kcodeProjectFile,
  );
  const projectHasThreads = useProjectHasThreads(project);
  const defaultWorkspaceMode = isScratch
    ? "local"
    : resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: serverConfig?.newProjectsRoot,
        projectHasThreads,
      });
  // While kcode.json loads, the environment default is provisional; kcode.json may replace it.
  const defaultWorkspaceModeSettled =
    projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    (!kcodeProjectFileQuery.isPending && !fileAccessPending);
  return {
    serverConfig,
    isScratch,
    projectSettings,
    defaultWorkspaceMode,
    defaultWorkspaceModeSettled,
  };
}
