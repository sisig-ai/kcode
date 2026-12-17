import { useAtomValue } from "@effect/atom-react";
import { resolveProjectDisplayTitle } from "@kcode/client-runtime/state/project-grouping";
import {
  EnvironmentId,
  ProjectId,
  type ProjectKnowledgeSnapshotImportResult,
} from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironmentLinks } from "../../state/peerLinks";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  useProjectKnowledgeAccess,
  useShowProjectKnowledgeEnvironmentLabel,
} from "./projectKnowledgeAccess";
import { ProjectKnowledgeUnavailable } from "./ProjectKnowledgeUnavailable";
import { ProjectArtifactsTab } from "./ProjectArtifactsTab";
import { ProjectMemoriesTab } from "./ProjectMemoriesTab";
import { ProjectKnowledgeSnapshotSheet } from "./ProjectKnowledgeSnapshotSheet";
import { ProjectWikiTab } from "./ProjectWikiTab";
import { snapshotImportConfirmation } from "./projectKnowledgeSnapshot";
import { useProjectSnapshotExport } from "./useProjectSnapshotExport";
import { useProjectSnapshotImport } from "./useProjectSnapshotImport";

const KNOWLEDGE_TABS = [
  { value: "wiki", label: msg("Wiki") },
  { value: "artifacts", label: msg("Artifacts") },
  { value: "memory", label: msg("Memory") },
] as const;

type ProjectKnowledgeTab = (typeof KNOWLEDGE_TABS)[number]["value"];

export function ProjectKnowledgeScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly projectId: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const projects = useProjects();
  const groupingSettings = useMobileProjectGroupingSettings();
  const { environments } = useEnvironments();
  const showEnvironmentLabel = useShowProjectKnowledgeEnvironmentLabel();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const projectId = ProjectId.make(route.params.projectId);
  const access = useProjectKnowledgeAccess(environmentId, projectId);
  const needsLinkedEnvironment =
    access.status === "environment-missing" || access.status === "not-connected";
  const connectedIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const linkedEnvironments = useLinkedEnvironmentLinks(
    needsLinkedEnvironment ? connectedIds : null,
  );
  const linkedEnvironment = needsLinkedEnvironment
    ? (linkedEnvironments.find((linked) => linked.environmentId === environmentId) ?? null)
    : null;
  const [tab, setTab] = useState<ProjectKnowledgeTab>("wiki");
  const [importedNotice, setImportedNotice] = useState<string | null>(null);
  const canImport = useAtomValue(
    projectKnowledgeCommands.importProjectSnapshot.permissionAtom(environmentId),
  );
  const { exporting, exportSnapshot } = useProjectSnapshotExport(environmentId, projectId);
  const {
    importing,
    error: importError,
    dismissError,
    pending: pendingImport,
    closePending: closePendingImport,
    pickSnapshot,
  } = useProjectSnapshotImport(environmentId, projectId);
  const onImported = (result: ProjectKnowledgeSnapshotImportResult) => {
    closePendingImport();
    setImportedNotice(snapshotImportConfirmation(result, m));
  };
  const menus: AppBarMenu[] =
    access.status === "ready"
      ? [
          {
            title: gt`Knowledge actions`,
            icon: "ellipsis.circle",
            items: [
              {
                id: "export-snapshot",
                title: gt`Export snapshot`,
                icon: "square.and.arrow.up",
                disabled: exporting || importing,
                onPress: () => void exportSnapshot(),
              },
              ...(canImport
                ? [
                    {
                      id: "import-snapshot",
                      title: gt`Import snapshot…`,
                      icon: "tray.and.arrow.down",
                      disabled: exporting || importing,
                      onPress: () => {
                        setImportedNotice(null);
                        void pickSnapshot();
                      },
                    },
                  ]
                : []),
            ],
          },
        ]
      : [];
  const title =
    access.project === null
      ? gt`Knowledge`
      : resolveProjectDisplayTitle(access.project, projects, groupingSettings);
  const subtitle =
    showEnvironmentLabel && access.environmentLabel !== null ? access.environmentLabel : null;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        subtitle={subtitle}
        menus={menus.length > 0 ? menus : undefined}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {importedNotice === null ? null : (
        <View className="px-4 pt-3">
          <Notice
            icon="checkmark.circle"
            message={importedNotice}
            onDismiss={() => setImportedNotice(null)}
            dismissLabel={gt`Dismiss`}
          />
        </View>
      )}
      {importError === null ? null : (
        <View className="px-4 pt-3">
          <Notice
            tone="danger"
            message={importError}
            onDismiss={dismissError}
            dismissLabel={gt`Dismiss`}
          />
        </View>
      )}
      {access.status !== "ready" ? (
        <ProjectKnowledgeUnavailable access={access} linkedEnvironment={linkedEnvironment} />
      ) : (
        <>
          <View className="px-4 pt-3 pb-1">
            <SegmentedControl
              options={KNOWLEDGE_TABS.map((option) => ({
                value: option.value,
                label: m(option.label),
              }))}
              selected={tab}
              onSelect={setTab}
              role="tab"
            />
          </View>
          {tab === "wiki" ? (
            <ProjectWikiTab environmentId={environmentId} projectId={projectId} />
          ) : tab === "artifacts" ? (
            <ProjectArtifactsTab environmentId={environmentId} projectId={projectId} />
          ) : (
            <ProjectMemoriesTab environmentId={environmentId} projectId={projectId} />
          )}
        </>
      )}
      {pendingImport === null ? null : (
        <ProjectKnowledgeSnapshotSheet
          environmentId={environmentId}
          projectId={projectId}
          snapshot={pendingImport.snapshot}
          inspection={pendingImport.inspection}
          exportingBackup={exporting}
          onClose={closePendingImport}
          onExportBackup={() => void exportSnapshot()}
          onImported={onImported}
        />
      )}
    </View>
  );
}
