import { resolveProjectDisplayTitle } from "@kcode/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironmentLinks } from "../../state/peerLinks";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import {
  useProjectKnowledgeAccess,
  useShowProjectKnowledgeEnvironmentLabel,
} from "./projectKnowledgeAccess";
import { ProjectKnowledgeUnavailable } from "./ProjectKnowledgeUnavailable";
import { ProjectArtifactsTab } from "./ProjectArtifactsTab";
import { ProjectMemoriesTab } from "./ProjectMemoriesTab";
import { ProjectWikiTab } from "./ProjectWikiTab";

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
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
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
    </View>
  );
}
