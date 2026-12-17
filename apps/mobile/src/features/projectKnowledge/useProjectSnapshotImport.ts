import {
  parseProjectKnowledgeSnapshotText,
  projectKnowledgeSnapshotFileTooLarge,
} from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ProjectKnowledgeSnapshotInspection,
} from "@kcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { removeDocumentPickerCacheFiles } from "../../lib/composerImages";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { snapshotErrorMessage, snapshotFileErrorMessage } from "./projectKnowledgeSnapshot";

export interface PendingSnapshotImport {
  readonly snapshot: unknown;
  readonly inspection: ProjectKnowledgeSnapshotInspection;
}

type PickedSnapshotText =
  | { readonly status: "canceled" }
  | { readonly status: "picker-error" }
  | { readonly status: "read-error" }
  | { readonly status: "too-large" }
  | { readonly status: "ready"; readonly text: string };

async function pickSnapshotFileText(): Promise<PickedSnapshotText> {
  let getDocumentAsync: typeof import("expo-document-picker").getDocumentAsync;
  try {
    ({ getDocumentAsync } = await import("expo-document-picker"));
  } catch {
    return { status: "picker-error" };
  }
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof getDocumentAsync>>;
  try {
    result = await getDocumentAsync({
      type: "application/json",
      copyToCacheDirectory: true,
    });
  } catch {
    return { status: "picker-error" };
  } finally {
    endHandoff();
  }
  if (result.canceled) return { status: "canceled" };
  const asset = result.assets[0];
  if (asset === undefined) return { status: "canceled" };
  try {
    const { File } = await import("expo-file-system");
    const file = new File(asset.uri);
    const size = asset.size ?? file.size;
    if (size !== null && projectKnowledgeSnapshotFileTooLarge(size)) {
      return { status: "too-large" };
    }
    const text = await file.text();
    return { status: "ready", text };
  } catch {
    return { status: "read-error" };
  } finally {
    await removeDocumentPickerCacheFiles([asset.uri]);
  }
}

/** Picks, pre-validates, and inspects a snapshot file; nothing imports until the sheet confirms. */
export function useProjectSnapshotImport(environmentId: EnvironmentId, projectId: ProjectId) {
  const gt = useGT();
  const m = useMessages();
  const inspectCommand = useAtomCommand(projectKnowledgeCommands.inspectProjectSnapshot, {
    reportFailure: false,
  });
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingSnapshotImport | null>(null);
  const inFlight = useRef(false);

  const pickSnapshot = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setImporting(true);
    setError(null);
    const finish = () => {
      inFlight.current = false;
      setImporting(false);
    };
    const picked = await pickSnapshotFileText();
    if (picked.status === "canceled") {
      finish();
      return;
    }
    if (picked.status === "picker-error") {
      finish();
      setError(gt`I couldn't open the file picker.`);
      return;
    }
    if (picked.status === "read-error") {
      finish();
      setError(gt`I couldn't read that file.`);
      return;
    }
    if (picked.status === "too-large") {
      finish();
      setError(snapshotFileErrorMessage("not-snapshot", m));
      return;
    }
    const parsed = parseProjectKnowledgeSnapshotText(picked.text);
    if (!parsed.ok) {
      finish();
      setError(snapshotFileErrorMessage(parsed.reason, m));
      return;
    }
    const inspected = await inspectCommand({
      environmentId,
      input: { projectId, snapshot: parsed.snapshot },
    });
    finish();
    if (inspected._tag === "Failure") {
      if (isAtomCommandInterrupted(inspected)) return;
      setError(snapshotErrorMessage(squashAtomCommandFailure(inspected), m));
      return;
    }
    setPending({ snapshot: parsed.snapshot, inspection: inspected.value });
  };

  return {
    importing,
    error,
    dismissError: () => setError(null),
    pending,
    closePending: () => setPending(null),
    pickSnapshot,
  };
}
