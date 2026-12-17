import { isCoordinatorProjectId, type ProjectId } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";

export function isKnowledgeProjectId(projectId: ProjectId): boolean {
  return !isCoordinatorProjectId(projectId);
}

export const projectKnowledgeEligible = Effect.fn("ProjectKnowledge.eligible")(function* (
  projectId: ProjectId,
): Effect.fn.Return<
  boolean,
  never,
  ServerSettings.ServerSettingsService | ManagedProjectFolders.ManagedProjectFolders
> {
  const enabled = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) => settings.getSettings),
    Effect.map((settings) => settings.projectKnowledge.enabled),
    Effect.orElseSucceed(() => false),
  );
  if (!enabled) return false;
  if (!isKnowledgeProjectId(projectId)) return false;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const state = yield* folders.scratchProjectState(projectId);
  return state === "not-scratch";
});
