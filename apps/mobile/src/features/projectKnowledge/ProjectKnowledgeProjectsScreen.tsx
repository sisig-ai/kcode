import { resolveProjectDisplayTitle } from "@kcode/client-runtime/state/project-grouping";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { LinkedEnvironmentConnectRow } from "./LinkedEnvironmentConnect";
import { useProjectKnowledgePickerModel } from "./useProjectKnowledgePickerModel";

export function ProjectKnowledgeProjectsScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const projects = useProjects();
  const groupingSettings = useMobileProjectGroupingSettings();
  const {
    isReady,
    connectedEnvironments,
    knowledgeEnabledEnvironments,
    sections,
    showEnvironmentLabels,
  } = useProjectKnowledgePickerModel(true);
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt`Project knowledge`} onBack={goBack} />
      {!isReady ? (
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator colorClassName="accent-icon-muted" />
        </View>
      ) : connectedEnvironments === 0 && sections.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No connected environments`}
          detail={gt`Connect an environment to use project knowledge.`}
        />
      ) : knowledgeEnabledEnvironments === 0 && sections.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`Project knowledge is off`}
          detail={gt`Turn on project knowledge in Settings on your computer to use it here.`}
        />
      ) : sections.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No eligible projects`}
          detail={gt`Project knowledge is available for ordinary projects. Coordinator and scratch projects are excluded.`}
        />
      ) : (
        <ScreenScrollView contentContainerClassName="gap-4 px-4 pt-3">
          {sections.map((section) => (
            <View
              key={`${section.environmentId}:${section.linkedViaEnvironmentId ?? ""}`}
              className="gap-2"
            >
              {showEnvironmentLabels || section.linkedViaEnvironmentId !== undefined ? (
                <Text className="px-2 text-xs text-foreground-muted">{section.label}</Text>
              ) : null}
              {section.linkedViaEnvironmentId === undefined ? (
                <View className="overflow-hidden rounded-2xl bg-grouped-card">
                  {section.projects.map((project, index) => (
                    <View key={`${project.environmentId}:${project.id}`}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={resolveProjectDisplayTitle(
                          project,
                          projects,
                          groupingSettings,
                        )}
                        className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
                        onPress={() =>
                          navigation.navigate("ProjectKnowledge", {
                            environmentId: String(project.environmentId),
                            projectId: String(project.id),
                          })
                        }
                      >
                        <Text
                          className="min-w-0 flex-1 text-base text-foreground"
                          numberOfLines={1}
                        >
                          {resolveProjectDisplayTitle(project, projects, groupingSettings)}
                        </Text>
                        <SymbolView
                          name="chevron.right"
                          size={16}
                          tintColorClassName="accent-chevron"
                          type="monochrome"
                          weight="semibold"
                        />
                      </Pressable>
                      {index < section.projects.length - 1 ? (
                        <View className="ml-4 h-px bg-border-subtle" />
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : (
                <LinkedEnvironmentConnectRow
                  viaEnvironmentId={section.linkedViaEnvironmentId}
                  environmentId={section.environmentId}
                  label={section.label}
                />
              )}
            </View>
          ))}
        </ScreenScrollView>
      )}
    </View>
  );
}
