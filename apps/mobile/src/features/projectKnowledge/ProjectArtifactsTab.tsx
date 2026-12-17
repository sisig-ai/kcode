import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";
import { useNavigation } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import {
  projectKnowledgeCommands,
  useProjectKnowledgeSummary,
  useProjectKnowledgeSummaryReceived,
} from "../../state/projectKnowledge";
import { ArtifactEditorSheet } from "./ArtifactEditorSheet";

export function ProjectArtifactsTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, projectId } = props;
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const received = useProjectKnowledgeSummaryReceived(environmentId, projectId);
  const canWrite = useAtomValue(
    projectKnowledgeCommands.writeProjectArtifact.permissionAtom(environmentId),
  );
  const [creating, setCreating] = useState(false);
  const artifacts = [...summary.artifacts].sort((left, right) => {
    if (left.updatedAt === right.updatedAt) return 0;
    return left.updatedAt < right.updatedAt ? 1 : -1;
  });

  return (
    <>
      {!received ? (
        <View className="px-4 py-6">
          <Text className="text-sm text-foreground-muted">
            <T>Loading</T>
          </Text>
        </View>
      ) : (
        <ScreenScrollView contentContainerClassName="px-4 pt-3 pb-6">
          {canWrite ? (
            <View className="flex-row justify-end pb-2">
              <Button
                label={gt`New artifact`}
                tone="secondary"
                size="compact"
                onPress={() => setCreating(true)}
              />
            </View>
          ) : null}
          {artifacts.length === 0 ? (
            <Text className="px-1 text-sm text-foreground-muted">
              <T>No artifacts yet. Threads in this project write shared documents here.</T>
            </Text>
          ) : (
            <View className="overflow-hidden rounded-2xl bg-grouped-card">
              {artifacts.map((artifact, index) => (
                <View key={artifact.name}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={artifact.name}
                    className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
                    onPress={() =>
                      navigation.navigate("ProjectKnowledgeArtifact", {
                        environmentId: String(environmentId),
                        projectId: String(projectId),
                        name: artifact.name,
                      })
                    }
                  >
                    <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                      {artifact.name}
                    </Text>
                    <Text className="shrink-0 text-xs text-foreground-muted">
                      {gt`rev ${{ revision: artifact.revision }}`}
                    </Text>
                    <Text className="shrink-0 text-xs text-foreground-muted">
                      {relativeTime(artifact.updatedAt, undefined, m)}
                    </Text>
                  </Pressable>
                  {index < artifacts.length - 1 ? (
                    <View className="ml-4 h-px bg-border-subtle" />
                  ) : null}
                </View>
              ))}
            </View>
          )}
        </ScreenScrollView>
      )}
      {creating ? (
        <ArtifactEditorSheet
          environmentId={environmentId}
          projectId={projectId}
          mode="create"
          initialName=""
          initialContent=""
          existingNames={artifacts.map((artifact) => artifact.name)}
          onClose={() => setCreating(false)}
          onSaved={(artifact) => {
            setCreating(false);
            navigation.navigate("ProjectKnowledgeArtifact", {
              environmentId: String(environmentId),
              projectId: String(projectId),
              name: artifact.name,
            });
          }}
        />
      ) : null}
    </>
  );
}
