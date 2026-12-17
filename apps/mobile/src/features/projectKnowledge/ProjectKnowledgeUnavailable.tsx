import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { projectKnowledgeEnabled } from "../../state/projectKnowledge";
import type { LinkedEnvironmentLink } from "../../state/peerLinks";
import { LinkedEnvironmentConnectButton } from "./LinkedEnvironmentConnect";
import type { ProjectKnowledgeAccess } from "./projectKnowledgeAccess";

export function ProjectKnowledgeUnavailable(props: {
  readonly access: ProjectKnowledgeAccess;
  readonly linkedEnvironment?: LinkedEnvironmentLink | null;
}) {
  const gt = useGT();
  const { access } = props;
  if (access.status === "ready") return null;
  if (access.status === "loading") {
    return (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon-muted" />
      </View>
    );
  }
  if (
    (access.status === "environment-missing" || access.status === "not-connected") &&
    props.linkedEnvironment !== undefined &&
    props.linkedEnvironment !== null
  ) {
    const linked = props.linkedEnvironment;
    return (
      <View className="flex-1 items-center justify-center">
        <EmptyState
          variant="plain"
          title={gt`This project is on ${{ label: linked.label }}.`}
          detail={gt`Connect to it to manage its knowledge.`}
          action={
            <LinkedEnvironmentConnectButton
              viaEnvironmentId={linked.viaEnvironmentId}
              environmentId={linked.environmentId}
              label={linked.label}
            />
          }
        />
      </View>
    );
  }
  if (access.status === "environment-missing") {
    return (
      <EmptyState
        variant="plain"
        title={gt`This environment is not added`}
        detail={gt`Add it to open project knowledge.`}
      />
    );
  }
  if (access.status === "not-connected") {
    return (
      <EmptyState
        variant="plain"
        title={gt`Environment not connected`}
        detail={gt`Connect this environment to open project knowledge.`}
      />
    );
  }
  if (access.status === "project-missing") {
    return (
      <EmptyState
        variant="plain"
        title={gt`This project does not exist.`}
        detail={gt`It may have been deleted.`}
      />
    );
  }
  if (projectKnowledgeEnabled(access.serverConfig)) {
    return (
      <EmptyState
        variant="plain"
        title={gt`Project knowledge is unavailable for this project`}
        detail={gt`Project knowledge is available for ordinary projects. Coordinator and scratch projects are excluded.`}
      />
    );
  }
  return (
    <EmptyState
      variant="plain"
      title={gt`Project knowledge is off for this project.`}
      detail={gt`Turn on project knowledge in Settings on your computer.`}
    />
  );
}
