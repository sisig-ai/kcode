import { projectKnowledgeSnapshotFileName } from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import type { ProjectKnowledgeSnapshot } from "@kcode/contracts";

import { shareGeneratedAttachment } from "../../lib/attachmentDownload";

/** Writes the snapshot to the share sheet's temporary JSON file and shares it. */
export function shareProjectKnowledgeSnapshot(
  snapshot: ProjectKnowledgeSnapshot,
): Promise<boolean> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  return shareGeneratedAttachment({
    bytes,
    attachment: {
      name: projectKnowledgeSnapshotFileName(snapshot.title, snapshot.exportedAt),
      mimeType: "application/json",
    },
    signal: new AbortController().signal,
  });
}
