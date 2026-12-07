import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, SuiteId, type SuiteColor } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { cn } from "../../lib/cn";
import { MaestroThreadSurface } from "../../maestro/MaestroThreadSurface";
import { suiteCommands, useSuite, useSuiteSnapshotReceived } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { suiteColorDotClassName } from "./suiteColors";
import { suiteMenuItems } from "./suite-menu-items";

export function SuiteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly suiteId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const suiteId = SuiteId.make(route.params.suiteId);
  const suite = useSuite(environmentId, suiteId);
  const snapshotReceived = useSuiteSnapshotReceived(environmentId);
  const goBack = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };

  if (suite === null) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar title={gt`Suite`} onBack={goBack} />
        {snapshotReceived ? (
          <View className="flex-1 items-center justify-center px-6">
            <EmptyState
              title={gt`This Suite does not exist`}
              detail={gt`It may have been deleted or moved to another machine.`}
              variant="plain"
            />
          </View>
        ) : (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator colorClassName="accent-icon-muted" />
          </View>
        )}
      </View>
    );
  }

  return <SuiteContent suite={suite} />;
}

function SuiteContent(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const [goalExpanded, setGoalExpanded] = useState(false);
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const archived = suite.archivedAt !== null;

  const applyUpdate = async (input: {
    readonly archived?: boolean;
    readonly color?: SuiteColor;
  }) => {
    const result = await updateSuite({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, ...input },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not update the Suite`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const openThreads = () =>
    navigation.navigate("SuiteThreads", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });
  const openArtifacts = () =>
    navigation.navigate("SuiteArtifacts", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });
  const openMemories = () =>
    navigation.navigate("SuiteMemories", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });
  const openCommitments = () =>
    navigation.navigate("SuiteCommitments", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={suite.title}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        menus={[
          {
            title: gt`Suite actions`,
            icon: "ellipsis.circle",
            items: suiteMenuItems(
              suite,
              {
                canUpdate,
                onOpenThreads: openThreads,
                onOpenArtifacts: openArtifacts,
                onOpenMemories: openMemories,
                onOpenCommitments: openCommitments,
                onSetColor: (color) => void applyUpdate({ color }),
                onSetArchived: (next) => void applyUpdate({ archived: next }),
              },
              m,
            ),
          },
        ]}
      />
      <View className="gap-1 px-4 pt-3 pb-2">
        <View className="flex-row items-center gap-2">
          <View
            className={cn("size-2.5 shrink-0 rounded-full", suiteColorDotClassName(suite.color))}
          />
          <Text
            className="min-w-0 flex-1 font-kcode-bold text-base text-foreground"
            numberOfLines={1}
          >
            {suite.title}
          </Text>
          {archived ? (
            <Text className="shrink-0 text-xs text-foreground-muted">
              <T>Archived</T>
            </Text>
          ) : null}
        </View>
        {suite.goal.length === 0 ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: goalExpanded }}
            onPress={() => setGoalExpanded((expanded) => !expanded)}
            className="active:opacity-60"
          >
            <Text
              className="text-sm text-foreground-muted"
              numberOfLines={goalExpanded ? undefined : 2}
            >
              {suite.goal}
            </Text>
          </Pressable>
        )}
      </View>
      <MaestroThreadSurface
        key={`${suite.environmentId}:${suite.coordinatorThreadId}`}
        environmentId={suite.environmentId}
        threadId={suite.coordinatorThreadId}
        labels={{
          opening: gt`Opening the Suite agent…`,
          unreachableTitle: gt`The Suite agent isn't reachable`,
          unreachableDetail: gt`Reconnect this environment to talk to the Suite.`,
        }}
      />
    </View>
  );
}
