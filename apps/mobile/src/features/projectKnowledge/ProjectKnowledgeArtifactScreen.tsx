import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import {
  projectKnowledgeCommands,
  projectKnowledgeQueries,
  useProjectKnowledgeSummary,
} from "../../state/projectKnowledge";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { ArtifactEditorSheet } from "./ArtifactEditorSheet";
import { useProjectKnowledgeAccess } from "./projectKnowledgeAccess";
import { ProjectKnowledgeUnavailable } from "./ProjectKnowledgeUnavailable";

export function ProjectKnowledgeArtifactScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
  readonly name: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const styles = useMarkdownPreviewStyles();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const projectId = ProjectId.make(route.params.projectId);
  const name = route.params.name;
  const access = useProjectKnowledgeAccess(environmentId, projectId);
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const query = useEnvironmentQuery(
    access.status === "ready"
      ? projectKnowledgeQueries.readArtifact({ environmentId, input: { projectId, name } })
      : null,
  );
  const canWrite = useAtomValue(
    projectKnowledgeCommands.writeProjectArtifact.permissionAtom(environmentId),
  );
  const canDelete = useAtomValue(
    projectKnowledgeCommands.deleteProjectArtifact.permissionAtom(environmentId),
  );
  const deleteArtifact = useAtomCommand(projectKnowledgeCommands.deleteProjectArtifact, {
    reportFailure: false,
  });
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const lastRevision = useRef(summary.revision);
  const loaded = query.data;
  const { refresh } = query;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- re-reads the open artifact when the project knowledge subscription reports a change
  useEffect(() => {
    if (lastRevision.current === summary.revision) return;
    lastRevision.current = summary.revision;
    refresh();
  }, [refresh, summary.revision]);

  const goBack = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.navigate("ProjectKnowledge", {
      environmentId: String(environmentId),
      projectId: String(projectId),
    });
  };

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    const result = await deleteArtifact({ environmentId, input: { projectId, name } });
    setDeleting(false);
    if (result._tag === "Success") {
      goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`I couldn't delete that artifact.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const confirmDelete = () =>
    Dialog.confirm({
      title: gt`Delete artifact?`,
      message: gt`Delete "${{ name }}"? This cannot be undone.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => void remove(),
    });

  const actions: AppBarAction[] = [];
  if (canWrite && loaded !== null) {
    actions.push({
      accessibilityLabel: gt`Edit artifact`,
      icon: "pencil",
      separateBackground: false,
      onPress: () => setEditing(true),
    });
  }
  if (canDelete) {
    actions.push({
      accessibilityLabel: gt`Delete artifact`,
      icon: "trash",
      destructive: true,
      separateBackground: false,
      onPress: confirmDelete,
    });
  }

  const summaryRevision =
    summary.artifacts.find((artifact) => artifact.name === name)?.revision ?? null;

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={name} onBack={goBack} actions={actions} />
      {access.status !== "ready" ? (
        <ProjectKnowledgeUnavailable access={access} />
      ) : loaded === null && query.error !== null ? (
        <EmptyState
          variant="plain"
          title={gt`Couldn't load that artifact`}
          detail={query.error}
          actionLabel={gt`Reload`}
          onAction={query.refresh}
        />
      ) : loaded === null ? (
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-5 py-4"
          showsVerticalScrollIndicator={false}
        >
          <SelectableMarkdownText markdown={loaded.content} textStyle={styles.nativeTextStyle} />
        </ScrollView>
      )}
      {editing && loaded !== null ? (
        <ArtifactEditorSheet
          environmentId={environmentId}
          projectId={projectId}
          mode="edit"
          initialName={loaded.name}
          initialContent={loaded.content}
          expectedRevision={loaded.revision}
          note={
            summaryRevision !== null && summaryRevision > loaded.revision
              ? gt`This artifact changed. Reload to see the new version.`
              : null
          }
          onClose={() => setEditing(false)}
          onReload={() => {
            setEditing(false);
            query.refresh();
          }}
          onSaved={() => {
            setEditing(false);
            query.refresh();
          }}
        />
      ) : null}
    </View>
  );
}
