import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { useSuite } from "../../state/suites";

export function SuiteArtifactsScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly suiteId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const suite = useSuite(
    EnvironmentId.make(route.params.environmentId),
    SuiteId.make(route.params.suiteId),
  );

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Artifacts`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteArtifactList suite={suite} />
      )}
    </View>
  );
}

function SuiteArtifactList(props: { readonly suite: ScopedSuite }) {
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const artifacts = [...suite.artifacts].sort((left, right) =>
    left.updatedAt < right.updatedAt ? 1 : -1,
  );

  if (artifacts.length === 0) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>No artifacts yet. The Suite agent and its threads write shared documents here.</T>
        </Text>
      </View>
    );
  }

  return (
    <ScreenScrollView contentContainerClassName="px-4 pt-3">
      <View className="overflow-hidden rounded-2xl bg-grouped-card">
        {artifacts.map((artifact, index) => (
          <View key={artifact.name}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={artifact.name}
              className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
              onPress={() =>
                navigation.navigate("SuiteArtifact", {
                  environmentId: String(suite.environmentId),
                  suiteId: String(suite.id),
                  name: artifact.name,
                })
              }
            >
              <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                {artifact.name}
              </Text>
              <Text className="shrink-0 text-xs text-foreground-muted">
                {relativeTime(artifact.updatedAt, undefined, m)}
              </Text>
            </Pressable>
            {index < artifacts.length - 1 ? <View className="ml-4 h-px bg-border-subtle" /> : null}
          </View>
        ))}
      </View>
    </ScreenScrollView>
  );
}
