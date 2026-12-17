import {
  defaultProjectKnowledgeImportMode,
  projectKnowledgeMergeAddsNothing,
  projectKnowledgeTargetIsEmpty,
} from "@kcode/client-runtime/state/project-knowledge-snapshot-file";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  ProjectKnowledgeImportMode,
  ProjectKnowledgeSnapshotImportResult,
  ProjectKnowledgeSnapshotInspection,
} from "@kcode/contracts";
import { T, msg, part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Sheet } from "../../components/ui/Sheet";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { snapshotErrorMessage } from "./projectKnowledgeSnapshot";

const COUNT_LABELS = {
  memories: msg("Memory"),
  artifacts: msg("Artifacts"),
  wikiPages: msg("Wiki pages"),
};

export function ProjectKnowledgeSnapshotSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly snapshot: unknown;
  readonly inspection: ProjectKnowledgeSnapshotInspection;
  readonly exportingBackup: boolean;
  readonly onClose: () => void;
  readonly onExportBackup: () => void;
  readonly onImported: (result: ProjectKnowledgeSnapshotImportResult) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const importSnapshotCommand = useAtomCommand(projectKnowledgeCommands.importProjectSnapshot, {
    reportFailure: false,
  });
  const { inspection } = props;
  const [mode, setMode] = useState<ProjectKnowledgeImportMode>(() =>
    defaultProjectKnowledgeImportMode(inspection.current),
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const targetEmpty = projectKnowledgeTargetIsEmpty(inspection.current);
  const mergeAddsNothing = projectKnowledgeMergeAddsNothing(inspection.merge);
  const parsedExportDate = new Date(inspection.exportedAt);
  const exportedDate = Number.isNaN(parsedExportDate.getTime())
    ? inspection.exportedAt
    : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(parsedExportDate);
  const currentMemories = inspection.current.memories;
  const currentArtifacts = inspection.current.artifacts;
  const currentWikiPages = inspection.current.wikiPages;
  const mergeMemories = inspection.merge.memories;
  const mergeArtifacts = inspection.merge.artifacts;
  const replaceMessage = gt`This removes ${plural(
    { memories: currentMemories },
    {
      one: part`${{ memories: currentMemories }} memory entry`,
      other: part`${{ memories: currentMemories }} memory entries`,
    },
  )}, ${plural(
    { artifacts: currentArtifacts },
    {
      one: part`${{ artifacts: currentArtifacts }} Artifact`,
      other: part`${{ artifacts: currentArtifacts }} Artifacts`,
    },
  )} and ${plural(
    { wikiPages: currentWikiPages },
    {
      one: part`${{ wikiPages: currentWikiPages }} wiki page`,
      other: part`${{ wikiPages: currentWikiPages }} wiki pages`,
    },
  )}, then replaces them with this snapshot. Replace also takes the snapshot's wiki on/off and daily schedule settings.`;
  const replaceDescription = gt`Removes ${plural(
    { memories: currentMemories },
    {
      one: part`${{ memories: currentMemories }} memory entry`,
      other: part`${{ memories: currentMemories }} memory entries`,
    },
  )}, ${plural(
    { artifacts: currentArtifacts },
    {
      one: part`${{ artifacts: currentArtifacts }} Artifact`,
      other: part`${{ artifacts: currentArtifacts }} Artifacts`,
    },
  )} and ${plural(
    { wikiPages: currentWikiPages },
    {
      one: part`${{ wikiPages: currentWikiPages }} wiki page`,
      other: part`${{ wikiPages: currentWikiPages }} wiki pages`,
    },
  )}, then replaces them with this snapshot. Replace also takes the snapshot's wiki on/off and daily schedule settings.`;
  const mergeDescription = gt`Adds ${plural(
    { memories: mergeMemories },
    {
      one: part`${{ memories: mergeMemories }} memory entry`,
      other: part`${{ memories: mergeMemories }} memory entries`,
    },
  )} and ${plural(
    { artifacts: mergeArtifacts },
    {
      one: part`${{ artifacts: mergeArtifacts }} Artifact`,
      other: part`${{ artifacts: mergeArtifacts }} Artifacts`,
    },
  )}. Keeps everything here and leaves the wiki as it is.`;

  const runImport = async (nextMode: ProjectKnowledgeImportMode) => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    const result = await importSnapshotCommand({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, snapshot: props.snapshot, mode: nextMode },
    });
    setPending(false);
    if (result._tag === "Success") {
      props.onImported(result.value);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(snapshotErrorMessage(squashAtomCommandFailure(result), m));
  };

  const confirmReplace = () =>
    Dialog.confirm({
      title: gt`Replace this project's knowledge?`,
      message: replaceMessage,
      confirmText: gt`Replace`,
      destructive: true,
      onConfirm: () => {
        void runImport("replace");
      },
    });

  const primaryDisabled = pending || (mode === "merge" && mergeAddsNothing);
  const countRows = [
    {
      key: "memories",
      incoming: inspection.incoming.memories,
      current: inspection.current.memories,
    },
    {
      key: "artifacts",
      incoming: inspection.incoming.artifacts,
      current: inspection.current.artifacts,
    },
    {
      key: "wikiPages",
      incoming: inspection.incoming.wikiPages,
      current: inspection.current.wikiPages,
    },
  ] as const;

  return (
    <Sheet title={gt`Import snapshot`} onClose={props.onClose} dismissDisabled={pending}>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4 pb-8"
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>From project</T>
          </Text>
          <Text className="text-base font-kcode-bold text-foreground">{inspection.title}</Text>
          <Text className="text-xs text-foreground-muted">
            {gt`Exported ${{ date: exportedDate }}`}
          </Text>
        </View>

        <View className="overflow-hidden rounded-2xl bg-grouped-card">
          <View className="flex-row items-center gap-2 bg-subtle px-4 py-2">
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" />
            <Text className="w-20 text-right text-xs text-foreground-muted">
              <T>This snapshot</T>
            </Text>
            <Text className="w-20 text-right text-xs text-foreground-muted">
              <T>This project</T>
            </Text>
          </View>
          {countRows.map((row, index) => (
            <View key={row.key}>
              <View className="flex-row items-center gap-2 px-4 py-3">
                <Text className="min-w-0 flex-1 text-sm text-foreground">
                  {m(COUNT_LABELS[row.key])}
                </Text>
                <Text className="w-20 text-right text-sm text-foreground">{row.incoming}</Text>
                <Text className="w-20 text-right text-sm text-foreground">{row.current}</Text>
              </View>
              {index < countRows.length - 1 ? (
                <View className="ml-4 h-px bg-border-subtle" />
              ) : null}
            </View>
          ))}
        </View>

        <View className="gap-2">
          <Text className="px-2 text-xs font-kcode-medium uppercase text-foreground-muted">
            <T>Import mode</T>
          </Text>
          <View className="overflow-hidden rounded-2xl bg-grouped-card">
            <ListChoiceRow
              label={gt`Merge`}
              description={
                mergeAddsNothing
                  ? gt`Adds nothing: every memory entry and Artifact in this snapshot is already here.`
                  : mergeDescription
              }
              selected={mode === "merge"}
              disabled={mergeAddsNothing}
              onPress={() => setMode("merge")}
            />
            <ListChoiceRow
              label={gt`Replace`}
              description={replaceDescription}
              selected={mode === "replace"}
              separated
              onPress={() => setMode("replace")}
            />
          </View>
        </View>

        {mode === "replace" && !targetEmpty ? (
          <View className="gap-1">
            <Button
              label={gt`Export a backup first`}
              tone="secondary"
              size="compact"
              icon="square.and.arrow.up"
              loading={props.exportingBackup}
              disabled={pending || props.exportingBackup}
              onPress={props.onExportBackup}
            />
            <Text className="px-1 text-xs text-foreground-muted">
              <T>Save a snapshot of this project before replacing its knowledge.</T>
            </Text>
          </View>
        ) : null}

        {failure === null ? null : <ErrorBanner message={failure} />}

        <Button
          label={mode === "replace" ? gt`Replace` : gt`Merge`}
          tone={mode === "replace" ? "danger" : "primary"}
          loading={pending}
          disabled={primaryDisabled}
          onPress={mode === "replace" ? confirmReplace : () => void runImport("merge")}
        />
      </ScrollView>
    </Sheet>
  );
}
