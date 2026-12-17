import {
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type ProjectKnowledgeSummary,
} from "@kcode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedProjectKey, scopedProjectKey } from "../environment/scoped.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export interface ProjectKnowledgeTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

const emptySummary = (projectId: ProjectId): ProjectKnowledgeSummary => ({
  projectId,
  memoryCount: 0,
  artifacts: [],
  wikiEnabled: false,
  wikiSchedule: "off",
  revision: 0,
});

function isEnabledEnvironment(
  catalog: EnvironmentCatalogState,
  environmentId: EnvironmentId,
): boolean {
  for (const id of enabledEnvironmentIds(catalog)) {
    if (id === environmentId) return true;
  }
  return false;
}

export function createProjectKnowledgeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  },
) {
  const summarySubscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:project-knowledge:summary",
    tag: WS_METHODS.projectKnowledgeSubscribe,
  });
  const summaryKey = (target: ProjectKnowledgeTarget) => scopedProjectKey(target);
  const rawSummaryAtom = (target: ProjectKnowledgeTarget) =>
    summarySubscription({
      environmentId: target.environmentId,
      input: { projectId: target.projectId },
    });
  const summaryAtom = Atom.family((key: string) => {
    const target = parseScopedProjectKey(key);
    if (target === null) {
      throw new Error(`Invalid project knowledge target: ${key}`);
    }
    const empty = emptySummary(target.projectId);
    return Atom.make((get): ProjectKnowledgeSummary => {
      if (get(input.connectionPhaseAtom(target.environmentId)) === undefined) {
        return empty;
      }
      if (!isEnabledEnvironment(get(input.catalogValueAtom), target.environmentId)) {
        return empty;
      }
      return AsyncResult.getOrElse(get(rawSummaryAtom(target)), () => empty);
    }).pipe(Atom.withLabel(`environment-project-knowledge-summary:${key}`));
  });
  const summaryReceivedAtom = Atom.family((key: string) => {
    const target = parseScopedProjectKey(key);
    if (target === null) {
      throw new Error(`Invalid project knowledge target: ${key}`);
    }
    return Atom.make((get): boolean => {
      if (get(input.connectionPhaseAtom(target.environmentId)) === undefined) return false;
      if (!isEnabledEnvironment(get(input.catalogValueAtom), target.environmentId)) return false;
      const result = get(rawSummaryAtom(target));
      return AsyncResult.isSuccess(result) || AsyncResult.isFailure(result);
    }).pipe(Atom.withLabel(`environment-project-knowledge-summary-received:${key}`));
  });
  const listMemories = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-knowledge:list-memories",
    tag: WS_METHODS.projectKnowledgeListMemories,
  });
  const listArtifacts = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-knowledge:list-artifacts",
    tag: WS_METHODS.projectKnowledgeListArtifacts,
  });
  const readArtifact = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-knowledge:read-artifact",
    tag: WS_METHODS.projectKnowledgeReadArtifact,
  });
  return {
    summaryAtom: (target: ProjectKnowledgeTarget) => summaryAtom(summaryKey(target)),
    summaryReceivedAtom: (target: ProjectKnowledgeTarget) =>
      summaryReceivedAtom(summaryKey(target)),
    summaryResultAtom: (target: ProjectKnowledgeTarget) => rawSummaryAtom(target),
    queries: {
      listMemories,
      listArtifacts,
      readArtifact,
    },
    commands: {
      writeProjectMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:write-memory",
        tag: WS_METHODS.projectKnowledgeWriteMemory,
      }),
      forgetProjectMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:forget-memory",
        tag: WS_METHODS.projectKnowledgeForgetMemory,
      }),
      undoProjectMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:undo-memory",
        tag: WS_METHODS.projectKnowledgeUndoMemory,
      }),
      writeProjectArtifact: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:write-artifact",
        tag: WS_METHODS.projectKnowledgeWriteArtifact,
      }),
      deleteProjectArtifact: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:delete-artifact",
        tag: WS_METHODS.projectKnowledgeDeleteArtifact,
      }),
      exportProjectSnapshot: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:export-snapshot",
        tag: WS_METHODS.projectKnowledgeExportSnapshot,
      }),
      inspectProjectSnapshot: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:inspect-snapshot",
        tag: WS_METHODS.projectKnowledgeInspectSnapshot,
      }),
      importProjectSnapshot: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:import-snapshot",
        tag: WS_METHODS.projectKnowledgeImportSnapshot,
      }),
      wikiIndex: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-index",
        tag: WS_METHODS.projectKnowledgeWikiIndex,
      }),
      wikiReadPage: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-read-page",
        tag: WS_METHODS.projectKnowledgeWikiReadPage,
      }),
      wikiSearch: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-search",
        tag: WS_METHODS.projectKnowledgeWikiSearch,
      }),
      wikiListRuns: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-list-runs",
        tag: WS_METHODS.projectKnowledgeWikiListRuns,
      }),
      wikiReadRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-read-run",
        tag: WS_METHODS.projectKnowledgeWikiReadRun,
      }),
      wikiSetEnabled: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-set-enabled",
        tag: WS_METHODS.projectKnowledgeWikiSetEnabled,
      }),
      wikiSetSchedule: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-set-schedule",
        tag: WS_METHODS.projectKnowledgeWikiSetSchedule,
      }),
      wikiSynthesize: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-synthesize",
        tag: WS_METHODS.projectKnowledgeWikiSynthesize,
      }),
      wikiLint: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-lint",
        tag: WS_METHODS.projectKnowledgeWikiLint,
      }),
      wikiApplyRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-apply-run",
        tag: WS_METHODS.projectKnowledgeWikiApplyRun,
      }),
      wikiRejectRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-reject-run",
        tag: WS_METHODS.projectKnowledgeWikiRejectRun,
      }),
      wikiUndoRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:project-knowledge:wiki-undo-run",
        tag: WS_METHODS.projectKnowledgeWikiUndoRun,
      }),
    },
  };
}
