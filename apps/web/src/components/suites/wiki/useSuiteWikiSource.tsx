import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { suiteCommands } from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { WikiSource } from "../../knowledge/wiki/wikiSource";
import { suiteWikiCitationTarget } from "../../knowledge/wiki/wikiRoutes";

const SUITE_SOURCE_KINDS = ["memory", "artifact", "report", "kanban"] as const;

export function useSuiteWikiSource(environmentId: EnvironmentId, suite: ScopedSuite): WikiSource {
  const gt = useGT();
  const navigate = useNavigate();
  const suiteId = suite.id;

  const readIndexCommand = useAtomCommand(suiteCommands.wikiIndex, { reportFailure: false });
  const readPageCommand = useAtomCommand(suiteCommands.wikiReadPage, { reportFailure: false });
  const searchCommand = useAtomCommand(suiteCommands.wikiSearch, { reportFailure: false });
  const listRunsCommand = useAtomCommand(suiteCommands.wikiListRuns, { reportFailure: false });
  const readRunCommand = useAtomCommand(suiteCommands.wikiReadRun, { reportFailure: false });
  const setEnabledCommand = useAtomCommand(suiteCommands.wikiSetEnabled, {
    reportFailure: false,
  });
  const setScheduleCommand = useAtomCommand(suiteCommands.wikiSetSchedule, {
    reportFailure: false,
  });
  const synthesizeCommand = useAtomCommand(suiteCommands.wikiSynthesize, {
    reportFailure: false,
  });
  const lintCommand = useAtomCommand(suiteCommands.wikiLint, { reportFailure: false });
  const applyRunCommand = useAtomCommand(suiteCommands.wikiApplyRun, { reportFailure: false });
  const rejectRunCommand = useAtomCommand(suiteCommands.wikiRejectRun, { reportFailure: false });
  const undoRunCommand = useAtomCommand(suiteCommands.wikiUndoRun, { reportFailure: false });

  const canSetEnabled = useAtomValue(suiteCommands.wikiSetEnabled.permissionAtom(environmentId));
  const canSetSchedule = useAtomValue(suiteCommands.wikiSetSchedule.permissionAtom(environmentId));
  const canSynthesize = useAtomValue(suiteCommands.wikiSynthesize.permissionAtom(environmentId));
  const canLint = useAtomValue(suiteCommands.wikiLint.permissionAtom(environmentId));
  const canApplyRun = useAtomValue(suiteCommands.wikiApplyRun.permissionAtom(environmentId));
  const canRejectRun = useAtomValue(suiteCommands.wikiRejectRun.permissionAtom(environmentId));
  const canUndoRun = useAtomValue(suiteCommands.wikiUndoRun.permissionAtom(environmentId));

  const index = useStableCallback(() =>
    readIndexCommand({ environmentId: environmentId, input: { suiteId } }),
  );
  const readPage = useStableCallback((slug: string) =>
    readPageCommand({ environmentId: environmentId, input: { suiteId, slug } }),
  );
  const search = useStableCallback((query: string) =>
    searchCommand({ environmentId: environmentId, input: { suiteId, query } }),
  );
  const listRuns = useStableCallback(() =>
    listRunsCommand({ environmentId: environmentId, input: { suiteId } }),
  );
  const readRun = useStableCallback((runId: string) =>
    readRunCommand({ environmentId: environmentId, input: { suiteId, runId } }),
  );
  const setEnabled = useStableCallback((enabled: boolean) =>
    setEnabledCommand({ environmentId: environmentId, input: { suiteId, enabled } }),
  );
  const setSchedule = useStableCallback(
    (schedule: "off" | "daily" | undefined, autoApply?: boolean) =>
      setScheduleCommand({
        environmentId: environmentId,
        input: {
          suiteId,
          ...(schedule === undefined ? {} : { schedule }),
          ...(autoApply === undefined ? {} : { autoApply }),
        },
      }),
  );
  const synthesize = useStableCallback(() =>
    synthesizeCommand({ environmentId: environmentId, input: { suiteId } }),
  );
  const lint = useStableCallback(() =>
    lintCommand({ environmentId: environmentId, input: { suiteId } }),
  );
  const applyRun = useStableCallback((runId: string, slugs?: ReadonlyArray<string>) =>
    applyRunCommand({
      environmentId: environmentId,
      input: { suiteId, runId, ...(slugs === undefined ? {} : { slugs }) },
    }),
  );
  const rejectRun = useStableCallback((runId: string, slugs?: ReadonlyArray<string>) =>
    rejectRunCommand({
      environmentId: environmentId,
      input: { suiteId, runId, ...(slugs === undefined ? {} : { slugs }) },
    }),
  );
  const undoRun = useStableCallback((runId: string) =>
    undoRunCommand({ environmentId: environmentId, input: { suiteId, runId } }),
  );

  const basePath = `/suites/${environmentId}/${suiteId}/wiki`;
  return {
    environmentId: environmentId,
    scopeKey: `${environmentId}:${suiteId}`,
    refreshKey: suite.wiki?.stamp ?? "",
    schedule: suite.wiki?.schedule ?? "off",
    autoApply: suite.wiki?.autoApply ?? false,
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
    failureStyle: "toast",
    sourceKinds: SUITE_SOURCE_KINDS,
    basePath,
    copy: {
      emptyTitle: <T>This Suite has no wiki yet</T>,
      emptyDescription: (
        <T>
          KCode compiles a cited wiki from this Suite's memory, Artifacts and finished thread
          reports. Nothing changes until you review it, unless Apply automatically is on.
        </T>
      ),
      loadErrorTitle: <T>I couldn't load this Suite's wiki.</T>,
      enableAction: <T>Turn on wiki</T>,
      defaultModelLabel: gt`Suite chat`,
    },
    lastRunState: suite.wiki?.lastRunState ?? null,
    openPage: (slug) => {
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki/$slug",
        params: { environmentId: environmentId, suiteId, slug },
      });
    },
    openIndex: () => {
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki",
        params: { environmentId: environmentId, suiteId },
      });
    },
    openRun: (nextRunId, slug) => {
      if (slug === null) {
        void navigate({
          to: "/suites/$environmentId/$suiteId/wiki",
          params: { environmentId: environmentId, suiteId },
          search: { run: nextRunId },
        });
        return;
      }
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki/$slug",
        params: { environmentId: environmentId, suiteId, slug },
        search: { run: nextRunId },
      });
    },
    closeRun: (slug) => {
      if (slug === null) {
        void navigate({
          to: "/suites/$environmentId/$suiteId/wiki",
          params: { environmentId: environmentId, suiteId },
          search: {},
        });
        return;
      }
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki/$slug",
        params: { environmentId: environmentId, suiteId, slug },
        search: {},
      });
    },
    citationTarget: (citation) => {
      const target = suiteWikiCitationTarget(citation);
      if (target === null) return null;
      return () => {
        void navigate({
          to: "/suites/$environmentId/$suiteId/kanban",
          params: { environmentId: environmentId, suiteId },
          search: { card: target.card },
        });
      };
    },
  };
}
