import { errorDisplayMessage, thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ProjectKnowledgeSnapshot } from "@kcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { shareProjectKnowledgeSnapshot } from "./projectKnowledgeSnapshotShare";

async function shareSnapshot(
  snapshot: ProjectKnowledgeSnapshot,
): Promise<
  | { readonly shared: true; readonly value: boolean }
  | { readonly shared: false; readonly cause: unknown }
> {
  try {
    return { shared: true, value: await shareProjectKnowledgeSnapshot(snapshot) };
  } catch (cause) {
    return { shared: false, cause };
  }
}

export function useProjectSnapshotExport(environmentId: EnvironmentId, projectId: ProjectId) {
  const gt = useGT();
  const m = useMessages();
  const exportSnapshotCommand = useAtomCommand(projectKnowledgeCommands.exportProjectSnapshot, {
    reportFailure: false,
  });
  const [exporting, setExporting] = useState(false);
  const inFlight = useRef(false);

  const exportSnapshot = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setExporting(true);
    const finish = () => {
      inFlight.current = false;
      setExporting(false);
    };
    const result = await exportSnapshotCommand({ environmentId, input: { projectId } });
    if (result._tag === "Failure") {
      finish();
      if (isAtomCommandInterrupted(result)) return;
      Dialog.alert(
        gt`Couldn't export this snapshot.`,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      );
      return;
    }
    const shared = await shareSnapshot(result.value);
    finish();
    if (!shared.shared) {
      Dialog.alert(
        gt`Couldn't export this snapshot.`,
        errorDisplayMessage(shared.cause, m) ?? gt`Try again in a moment.`,
      );
      return;
    }
    if (!shared.value) {
      Dialog.alert(gt`Sharing is not available`, gt`This device cannot open the share sheet.`);
    }
  };

  return { exporting, exportSnapshot };
}
