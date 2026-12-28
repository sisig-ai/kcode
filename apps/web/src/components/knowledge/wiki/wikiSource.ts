import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  WikiCitation,
  WikiFinding,
  WikiIndex,
  WikiPage,
  WikiRunDetail,
  WikiRunState,
  WikiRunSummary,
  WikiSchedule,
  WikiSearchHit,
  WikiSourceKind,
} from "@kcode/contracts";
import type { ReactNode } from "react";

export interface WikiBoundCommands {
  readonly index: () => Promise<AtomCommandResult<WikiIndex, unknown>>;
  readonly readPage: (slug: string) => Promise<AtomCommandResult<WikiPage, unknown>>;
  readonly search: (
    query: string,
  ) => Promise<AtomCommandResult<{ readonly hits: ReadonlyArray<WikiSearchHit> }, unknown>>;
  readonly listRuns: () => Promise<
    AtomCommandResult<{ readonly runs: ReadonlyArray<WikiRunSummary> }, unknown>
  >;
  readonly readRun: (runId: string) => Promise<AtomCommandResult<WikiRunDetail, unknown>>;
  readonly setEnabled: (
    enabled: boolean,
  ) => Promise<AtomCommandResult<{ readonly enabled: boolean }, unknown>>;
  readonly setSchedule: (
    schedule: WikiSchedule | undefined,
    autoApply?: boolean,
  ) => Promise<
    AtomCommandResult<{ readonly schedule: WikiSchedule; readonly autoApply?: boolean }, unknown>
  >;
  readonly synthesize: () => Promise<AtomCommandResult<{ readonly runId: string }, unknown>>;
  readonly lint: () => Promise<
    AtomCommandResult<
      { readonly runId: string; readonly findings: ReadonlyArray<WikiFinding> },
      unknown
    >
  >;
  readonly applyRun: (
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) => Promise<AtomCommandResult<WikiRunDetail, unknown>>;
  readonly rejectRun: (
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) => Promise<AtomCommandResult<WikiRunDetail, unknown>>;
  readonly undoRun: (
    runId: string,
  ) => Promise<AtomCommandResult<{ readonly runId: string }, unknown>>;
}

export interface WikiSourceCopy {
  readonly emptyTitle: ReactNode;
  readonly emptyDescription: ReactNode;
  readonly loadErrorTitle: ReactNode;
  readonly enableAction: ReactNode;
  readonly defaultModelLabel: string;
}

export interface WikiSource {
  readonly environmentId: EnvironmentId;
  readonly scopeKey: string;
  readonly refreshKey: string | number;
  readonly schedule: WikiSchedule;
  readonly autoApply: boolean;
  readonly commands: WikiBoundCommands;
  readonly canSetEnabled: boolean;
  readonly canSetSchedule: boolean;
  readonly canSynthesize: boolean;
  readonly canLint: boolean;
  readonly canApplyRun: boolean;
  readonly canRejectRun: boolean;
  readonly canUndoRun: boolean;
  readonly failureStyle: "toast" | "inline";
  readonly sourceKinds: ReadonlyArray<WikiSourceKind>;
  readonly basePath: string;
  readonly copy: WikiSourceCopy;
  readonly lastRunState: WikiRunState | null | undefined;
  readonly openPage: (slug: string) => void;
  readonly openIndex: () => void;
  readonly openRun: (runId: string, slug: string | null) => void;
  readonly closeRun: (slug: string | null) => void;
  readonly citationTarget: (citation: WikiCitation) => (() => void) | null;
}
