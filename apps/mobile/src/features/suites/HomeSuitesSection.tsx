import { useAtomValue } from "@effect/atom-react";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { visibleSuites } from "@kcode/client-runtime/state/suites";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, SuiteColor, SuiteIcon } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { cn } from "../../lib/cn";
import { isStandby, useSuiteLease } from "../../state/controlPlane";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { SuiteMark } from "./suiteIcons";
import { suiteRowMenuItems } from "./suite-menu-items";
import { useSuitePreferences } from "./use-suite-preferences";

export function HomeSuitesSection(props: {
  /** Where a new Suite goes: the environment new threads on Home default to. */
  readonly environmentId: EnvironmentId | null;
  readonly hasConnectedEnvironment: boolean;
  readonly suites: ReadonlyArray<ScopedSuite>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const {
    sectionExpanded,
    showArchived,
    showSettled,
    toggleSection,
    setShowArchived,
    setShowSettled,
  } = useSuitePreferences();
  const visible = visibleSuites(props.suites, { showArchived });
  const canCreate = useAtomValue(suiteCommands.createSuite.permissionAtom(props.environmentId));

  if (!props.hasConnectedEnvironment && props.suites.length === 0) return null;

  const openNewSuite = () => {
    if (props.environmentId === null) return;
    navigation.navigate("NewSuite", { environmentId: String(props.environmentId) });
  };

  return (
    <View className="pt-2 pb-1">
      <View className="mx-2 flex-row items-center gap-1">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: sectionExpanded }}
          accessibilityLabel={gt`Suites`}
          className="flex-row items-center gap-1.5 rounded-md px-2 py-1.5 active:opacity-60"
          onPress={toggleSection}
        >
          <SymbolView
            name={sectionExpanded ? "chevron.down" : "chevron.right"}
            size={11}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
            weight="semibold"
          />
          <Text className="font-kcode-medium text-xs text-foreground-muted">
            <T>Suites</T>
          </Text>
        </Pressable>
        <View className="h-px min-w-2 flex-1 bg-border-subtle" />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`New Suite`}
          accessibilityState={{ disabled: !canCreate }}
          disabled={!canCreate}
          hitSlop={8}
          className="h-7 w-7 items-center justify-center rounded-full active:opacity-60"
          onPress={openNewSuite}
        >
          <SymbolView
            name="plus"
            size={15}
            tintColorClassName={canCreate ? "accent-icon" : "accent-icon-subtle"}
            type="monochrome"
          />
        </Pressable>
        <Menu
          actions={[
            {
              id: "show-archived-suites",
              title: gt`Show archived suites`,
              state: showArchived ? "on" : "off",
            },
            {
              id: "show-settled-suite-threads",
              title: gt`Show settled threads in a suite`,
              state: showSettled ? "on" : "off",
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "show-archived-suites") setShowArchived(!showArchived);
            if (nativeEvent.event === "show-settled-suite-threads") setShowSettled(!showSettled);
          }}
        >
          <View
            pointerEvents="none"
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
            className="h-7 w-7 items-center justify-center"
          >
            <SymbolView name="ellipsis.circle" size={16} tintColorClassName="accent-icon-muted" />
          </View>
        </Menu>
      </View>
      {sectionExpanded ? (
        visible.length === 0 ? (
          <Text className="px-4 py-2 text-xs text-foreground-muted">
            <T>No suites yet</T>
          </Text>
        ) : (
          visible.map((suite) => (
            <HomeSuiteRow key={`${suite.environmentId}:${suite.id}`} suite={suite} />
          ))
        )
      ) : null}
    </View>
  );
}

function HomeSuiteRow(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const archived = suite.archivedAt !== null;
  const lease = useSuiteLease(suite.environmentId, suite.id);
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

  const openSuite = () =>
    navigation.navigate("Suite", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });

  const openIcon = () =>
    navigation.navigate("SuiteIcon", {
      environmentId: String(suite.environmentId),
      suiteId: String(suite.id),
    });

  const menuItems = suiteRowMenuItems(
    suite,
    {
      canUpdate: canUpdate && !standby,
      standby,
      onOpenNeedsYou: () => undefined,
      onOpenThreads: () => undefined,
      onOpenArtifacts: () => undefined,
      onOpenMemories: () => undefined,
      onOpenCommitments: () => undefined,
      onOpenAutonomy: () => undefined,
      onOpenIcon: openIcon,
      onSetColor: (color) => void applyUpdate({ color }),
      onSetArchived: (next) => void applyUpdate({ archived: next }),
    },
    m,
  );

  return (
    <Menu
      shouldOpenOnLongPress
      actions={menuActionsFromAppBarItems(menuItems)}
      onPressAction={({ nativeEvent }) =>
        findAppBarMenuItem(menuItems, nativeEvent.event)?.onPress()
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={suite.title}
        accessibilityHint={gt`Opens the Suite. Touch and hold for quick actions.`}
        className={cn(
          "mx-2 flex-row items-center gap-2 rounded-lg px-2 py-2 active:bg-subtle",
          archived && "opacity-60",
        )}
        onPress={openSuite}
      >
        <SuiteMark
          suite={suite}
          size={14}
          dotClassName="size-2"
          attention={suite.needsYou.length > 0}
        />
        <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
          {suite.title}
        </Text>
        {archived ? (
          <Text className="shrink-0 text-xs text-foreground-muted">
            <T>Archived</T>
          </Text>
        ) : null}
      </Pressable>
    </Menu>
  );
}
