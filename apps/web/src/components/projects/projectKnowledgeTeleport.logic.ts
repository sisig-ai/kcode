import { projectKnowledgeErrorCode } from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import type { ProjectKnowledgeSnapshot } from "@kcode/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function serializeProjectKnowledgeSnapshot(snapshot: ProjectKnowledgeSnapshot): string {
  return JSON.stringify(snapshot, null, 2);
}

function snapshotErrorMessage(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return typeof error === "string" ? error : null;
  }
  const message = (error as Record<string, unknown>).message;
  return typeof message === "string" && message.trim().length > 0 ? message : null;
}

export function inspectProjectKnowledgeSnapshotErrorMessage(
  error: unknown,
  resolve: MessageResolver = mSource,
): string {
  const message = snapshotErrorMessage(error);
  switch (projectKnowledgeErrorCode(error)) {
    case "digest-mismatch":
      return resolve(msg("This file is damaged or was edited. Its checksum does not match."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "not-found":
      return resolve(msg("This project no longer exists on its machine."));
    case "cap-exceeded":
      return resolve(
        msg(
          "This snapshot would put the project over the limit of 200 memory entries or 100 Artifacts.",
        ),
      );
    default:
      return message ?? resolve(msg("I couldn't inspect this snapshot."));
  }
}

export function importProjectKnowledgeSnapshotErrorMessage(
  error: unknown,
  resolve: MessageResolver = mSource,
): string {
  const message = snapshotErrorMessage(error);
  switch (projectKnowledgeErrorCode(error)) {
    case "digest-mismatch":
      return resolve(msg("This file is damaged or was edited. Its checksum does not match."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "wiki-run-in-progress":
      return resolve(
        msg("A wiki run is in progress for this project. Wait for it to finish, then try again."),
      );
    case "cap-exceeded":
      return resolve(
        msg(
          "This snapshot would put the project over the limit of 200 memory entries or 100 Artifacts.",
        ),
      );
    case "not-found":
      return resolve(msg("This project no longer exists on its machine."));
    default:
      return message ?? resolve(msg("I couldn't import this snapshot."));
  }
}
