import { errorDisplayMessage } from "@kcode/client-runtime/errors";
import { projectKnowledgeErrorCode } from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import type { ProjectKnowledgeSnapshotImportResult } from "@kcode/contracts";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export type SnapshotFileError = "invalid-json" | "not-snapshot";

export function snapshotFileErrorMessage(
  error: SnapshotFileError,
  resolve: MessageResolver = mSource,
): string {
  return error === "invalid-json"
    ? resolve(msg("That file is not valid JSON."))
    : resolve(msg("That file is not a project knowledge snapshot."));
}

export function snapshotErrorMessage(error: unknown, resolve: MessageResolver = mSource): string {
  switch (projectKnowledgeErrorCode(error)) {
    case "not-found":
      return resolve(msg("That project no longer exists."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "digest-mismatch":
      return resolve(
        msg(
          "This snapshot is damaged or was changed after it was exported, so nothing was imported.",
        ),
      );
    case "wiki-run-in-progress":
      return resolve(
        msg("A wiki run is in progress for this project. Try again when it finishes."),
      );
    case "cap-exceeded":
      return resolve(msg("This import would exceed this project's knowledge limits."));
    default:
      return errorDisplayMessage(error, resolve) ?? resolve(msg("Try again in a moment."));
  }
}

export function snapshotImportConfirmation(
  result: Pick<ProjectKnowledgeSnapshotImportResult, "memories" | "artifacts" | "wikiPages">,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`Memory entries: ${{ memories: result.memories }}. Artifacts: ${{ artifacts: result.artifacts }}. Wiki pages: ${{ wikiPages: result.wikiPages }}. Search indexing continues in the background.`,
  );
}
