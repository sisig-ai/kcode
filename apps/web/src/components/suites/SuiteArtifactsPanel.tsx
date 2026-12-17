import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";
import { useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { ArtifactsPanel, type KnowledgeArtifactsSource } from "../knowledge/ArtifactsPanel";
import { ArtifactKanbanLinks } from "./kanban/ArtifactKanbanLinks";

export function SuiteArtifactsPanel({
  environmentId,
  suite,
  initialArtifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly initialArtifact?: string | undefined;
}) {
  const readArtifact = useAtomCommand(suiteCommands.readSuiteArtifact, { reportFailure: false });
  const writeArtifact = useAtomCommand(suiteCommands.writeSuiteArtifact, { reportFailure: false });
  const deleteArtifact = useAtomCommand(suiteCommands.deleteSuiteArtifact, {
    reportFailure: false,
  });
  const canWrite = useAtomValue(suiteCommands.writeSuiteArtifact.permissionAtom(environmentId));
  const canDelete = useAtomValue(suiteCommands.deleteSuiteArtifact.permissionAtom(environmentId));
  const [selected, setSelected] = useState<string | null>(initialArtifact ?? null);
  const suiteId = suite.id;
  const loadArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["readArtifact"]>[0]) =>
      readArtifact({ environmentId, input: { suiteId, ...input } }),
  );
  const saveArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["writeArtifact"]>[0]) =>
      writeArtifact({ environmentId, input: { suiteId, ...input } }),
  );
  const removeArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["deleteArtifact"]>[0]) =>
      deleteArtifact({ environmentId, input: { suiteId, ...input } }),
  );
  const source: KnowledgeArtifactsSource = {
    environmentId,
    scopeKey: suite.id,
    artifacts: suite.artifacts,
    emptyText: (
      <T>No artifacts yet. The Suite agent and its threads write shared documents here.</T>
    ),
    selected,
    onSelectedChange: setSelected,
    canWrite,
    canDelete,
    readArtifact: loadArtifact,
    writeArtifact: saveArtifact,
    deleteArtifact: removeArtifact,
    renderArtifactExtras: (artifact) => (
      <ArtifactKanbanLinks
        environmentId={environmentId}
        suite={suite}
        artifactName={artifact.name}
      />
    ),
  };
  return <ArtifactsPanel source={source} />;
}
