import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, SuiteId, type SuiteColor, type SuiteIcon } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import * as Clipboard from "expo-clipboard";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { MaestroThreadSurface } from "../../maestro/MaestroThreadSurface";
import { isStandby, useSuiteLease } from "../../state/controlPlane";
import { suiteCommands, useSuite, useSuiteSnapshotReceived } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { SuiteMark } from "./suiteIcons";
import { suiteMenuItems } from "./suite-menu-items";
import { SuiteSlugSheet } from "./SuiteSlugSheet";
import { SuiteOwnershipBadge, transferTargetEnvironmentId, useMachineLabel } from "./suiteLease";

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
  const [slugOpen, setSlugOpen] = useState(false);
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const archived = suite.archivedAt !== null;
  const lease = useSuiteLease(suite.environmentId, suite.id);
  const machineLabel = useMachineLabel(suite.environmentId);
  // Sealed and standby copies belong to another machine; a draining one still writes here.
  const standby = lease !== null && isStandby(lease);

  const applyUpdate = async (input: {
    readonly archived?: boolean;
    readonly color?: SuiteColor;
    readonly icon?: SuiteIcon | null;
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

  const openNeedsYou = () =>
    navigation.navigate("SuiteNeedsYou", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });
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
  const openAutonomy = () =>
    navigation.navigate("SuiteAutonomy", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });

  const openIcon = () =>
    navigation.navigate("SuiteIcon", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });

  const autonomyStatus = !suite.autonomy.enabled
    ? gt`Background: off`
    : suite.autonomy.paused
      ? gt`Background: paused`
      : gt`Background: on · ${{ turns: suite.autonomy.turnsToday }} of ${{ limit: suite.autonomy.dailyLimit }} today`;
  const needsYouCount = suite.needsYou.length;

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
                canUpdate: canUpdate && !standby,
                standby,
                onOpenNeedsYou: openNeedsYou,
                onOpenThreads: openThreads,
                onOpenArtifacts: openArtifacts,
                onOpenMemories: openMemories,
                onOpenCommitments: openCommitments,
                onOpenAutonomy: openAutonomy,
                onOpenIcon: openIcon,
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
          <SuiteMark suite={suite} size={16} dotClassName="size-2.5" />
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
        {suite.slug.length === 0 ? null : (
          <View className="flex-row items-center gap-2">
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {suite.slug}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Copy slug`}
              hitSlop={8}
              onPress={() => void Clipboard.setStringAsync(suite.slug)}
            >
              <SymbolView name="doc.on.doc" size={13} tintColorClassName="accent-icon-muted" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Rename slug`}
              hitSlop={8}
              disabled={!canUpdate}
              onPress={() => setSlugOpen(true)}
            >
              <Text className="text-xs text-primary-text">{gt`Rename slug`}</Text>
            </Pressable>
          </View>
        )}
        <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          {lease === null || lease.state === "active" ? null : (
            <SuiteOwnershipBadge
              lease={lease}
              targetLabel={machineLabel(transferTargetEnvironmentId(lease))}
            />
          )}
          <Text className="text-xs text-foreground-muted">{autonomyStatus}</Text>
          {needsYouCount === 0 ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityHint={gt`Opens what this Suite is waiting on you for.`}
              hitSlop={8}
              className="active:opacity-60"
              onPress={openNeedsYou}
            >
              <Text className="text-xs text-primary-text">
                {gt`Needs you: ${{ count: needsYouCount }}`}
              </Text>
            </Pressable>
          )}
        </View>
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
      {slugOpen ? <SuiteSlugSheet suite={suite} onClose={() => setSlugOpen(false)} /> : null}
    </View>
  );
}
