import type { ProjectKnowledgeSummary } from "@kcode/contracts";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { projectKnowledgeCommands, projectKnowledgeScopeKey } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  projectWikiCitationTarget,
  projectWikiCloseRunRoute,
  projectWikiIndexRoute,
  projectWikiPageRoute,
  projectWikiRunRoute,
} from "../knowledge/wiki/wikiRoutes";
import type { WikiSource } from "../knowledge/wiki/wikiSource";

const PROJECT_SOURCE_KINDS = ["memory", "artifact"] as const;

export function useProjectWikiSource(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  summary: ProjectKnowledgeSummary,
): WikiSource {
  const gt = useGT();
  const navigate = useNavigate();

  const readIndexCommand = useAtomCommand(projectKnowledgeCommands.wikiIndex, {
    reportFailure: false,
  });
  const readPageCommand = useAtomCommand(projectKnowledgeCommands.wikiReadPage, {
    reportFailure: false,
  });
  const searchCommand = useAtomCommand(projectKnowledgeCommands.wikiSearch, {
    reportFailure: false,
  });
  const listRunsCommand = useAtomCommand(projectKnowledgeCommands.wikiListRuns, {
    reportFailure: false,
  });
  const readRunCommand = useAtomCommand(projectKnowledgeCommands.wikiReadRun, {
    reportFailure: false,
  });
  const setEnabledCommand = useAtomCommand(projectKnowledgeCommands.wikiSetEnabled, {
    reportFailure: false,
  });
  const setScheduleCommand = useAtomCommand(projectKnowledgeCommands.wikiSetSchedule, {
    reportFailure: false,
  });
  const synthesizeCommand = useAtomCommand(projectKnowledgeCommands.wikiSynthesize, {
    reportFailure: false,
  });
  const lintCommand = useAtomCommand(projectKnowledgeCommands.wikiLint, { reportFailure: false });
  const applyRunCommand = useAtomCommand(projectKnowledgeCommands.wikiApplyRun, {
    reportFailure: false,
  });
  const rejectRunCommand = useAtomCommand(projectKnowledgeCommands.wikiRejectRun, {
    reportFailure: false,
  });
  const undoRunCommand = useAtomCommand(projectKnowledgeCommands.wikiUndoRun, {
    reportFailure: false,
  });

  const canSetEnabled = useAtomValue(
    projectKnowledgeCommands.wikiSetEnabled.permissionAtom(environmentId),
  );
  const canSetSchedule = useAtomValue(
    projectKnowledgeCommands.wikiSetSchedule.permissionAtom(environmentId),
  );
  const canSynthesize = useAtomValue(
    projectKnowledgeCommands.wikiSynthesize.permissionAtom(environmentId),
  );
  const canLint = useAtomValue(projectKnowledgeCommands.wikiLint.permissionAtom(environmentId));
  const canApplyRun = useAtomValue(
    projectKnowledgeCommands.wikiApplyRun.permissionAtom(environmentId),
  );
  const canRejectRun = useAtomValue(
    projectKnowledgeCommands.wikiRejectRun.permissionAtom(environmentId),
  );
  const canUndoRun = useAtomValue(
    projectKnowledgeCommands.wikiUndoRun.permissionAtom(environmentId),
  );

  const index = useStableCallback(() => readIndexCommand({ environmentId, input: { projectId } }));
  const readPage = useStableCallback((slug: string) =>
    readPageCommand({ environmentId, input: { projectId, slug } }),
  );
  const search = useStableCallback((query: string) =>
    searchCommand({ environmentId, input: { projectId, query } }),
  );
  const listRuns = useStableCallback(() =>
    listRunsCommand({ environmentId, input: { projectId } }),
  );
  const readRun = useStableCallback((runId: string) =>
    readRunCommand({ environmentId, input: { projectId, runId } }),
  );
  const setEnabled = useStableCallback((enabled: boolean) =>
    setEnabledCommand({ environmentId, input: { projectId, enabled } }),
  );
  const setSchedule = useStableCallback(
    (schedule: "off" | "daily" | undefined, autoApply?: boolean) =>
      setScheduleCommand({
        environmentId,
        input: {
          projectId,
          ...(schedule === undefined ? {} : { schedule }),
          ...(autoApply === undefined ? {} : { autoApply }),
        },
      }),
  );
  const synthesize = useStableCallback(() =>
    synthesizeCommand({ environmentId, input: { projectId } }),
  );
  const lint = useStableCallback(() => lintCommand({ environmentId, input: { projectId } }));
  const applyRun = useStableCallback((runId: string, slugs?: ReadonlyArray<string>) =>
    applyRunCommand({
      environmentId,
      input: { projectId, runId, ...(slugs === undefined ? {} : { slugs }) },
    }),
  );
  const rejectRun = useStableCallback((runId: string, slugs?: ReadonlyArray<string>) =>
    rejectRunCommand({
      environmentId,
      input: { projectId, runId, ...(slugs === undefined ? {} : { slugs }) },
    }),
  );
  const undoRun = useStableCallback((runId: string) =>
    undoRunCommand({ environmentId, input: { projectId, runId } }),
  );

  return {
    environmentId,
    scopeKey: projectKnowledgeScopeKey(environmentId, projectId),
    refreshKey: summary.revision,
    schedule: summary.wikiSchedule,
    autoApply: summary.wikiAutoApply ?? false,
    commands: {
      index,
      readPage,
      search,
      listRuns,
      readRun,
      setEnabled,
      setSchedule,
      synthesize,
      lint,
      applyRun,
      rejectRun,
      undoRun,
    },
    canSetEnabled,
    canSetSchedule,
    canSynthesize,
    canLint,
    canApplyRun,
    canRejectRun,
    canUndoRun,
    failureStyle: "inline",
    sourceKinds: PROJECT_SOURCE_KINDS,
    basePath: `/projects/${environmentId}/${projectId}/knowledge/wiki`,
    copy: {
      emptyTitle: <T>This project has no wiki yet</T>,
      emptyDescription: (
        <T>
          KCode compiles a cited wiki from this project's memory and Artifacts, using the model of
          the project's newest thread unless a wiki model is pinned in Settings → Wiki; nothing
          changes until you review it, unless Apply automatically is on.
        </T>
      ),
      loadErrorTitle: <T>I couldn't load this project's wiki.</T>,
      enableAction: <T>Turn on the wiki</T>,
      defaultModelLabel: gt`Newest thread`,
    },
    lastRunState: undefined,
    openPage: (slug) => {
      void navigate(projectWikiPageRoute(environmentId, projectId, slug));
    },
    openIndex: () => {
      void navigate(projectWikiIndexRoute(environmentId, projectId));
    },
    openRun: (runId, slug) => {
      void navigate(projectWikiRunRoute(environmentId, projectId, slug, runId));
    },
    closeRun: (slug) => {
      void navigate(projectWikiCloseRunRoute(environmentId, projectId, slug));
    },
    citationTarget: (citation) => {
      const target = projectWikiCitationTarget(citation);
      if (target === null) return null;
      if (target.kind === "memory") {
        return () => {
          void navigate({
            to: "/projects/$environmentId/$projectId/knowledge/memory",
            params: { environmentId, projectId },
          });
        };
      }
      return () => {
        void navigate({
          to: "/projects/$environmentId/$projectId/knowledge/artifacts",
          params: { environmentId, projectId },
          search: { artifact: target.name },
        });
      };
    },
  };
}
