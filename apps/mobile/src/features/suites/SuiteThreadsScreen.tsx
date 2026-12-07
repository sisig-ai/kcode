import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { orderSuiteMembers } from "@kcode/client-runtime/state/suites";
import { resolveThreadListStatus } from "@kcode/client-runtime/state/thread-status";
import { EnvironmentId, SuiteId, type SuiteThread } from "@kcode/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useThreadShells } from "../../state/entities";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { suiteColorDotClassName } from "./suiteColors";
import { useSuitePreferences } from "./use-suite-preferences";

export function SuiteThreadsScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly suiteId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { suiteId, environmentId } = route.params;
  const suite = useSuite(EnvironmentId.make(environmentId), SuiteId.make(suiteId));

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Threads`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteThreadList suite={suite} />
      )}
    </View>
  );
}

function threadIsWorking(thread: EnvironmentThreadShell): boolean {
  const status = resolveThreadListStatus(thread);
  return status === "preparing" || status === "working";
}

function SuiteThreadList(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const removeThread = useAtomCommand(suiteCommands.removeSuiteThread, { reportFailure: false });
  const canRemove = useAtomValue(
    suiteCommands.removeSuiteThread.permissionAtom(suite.environmentId),
  );
  const { showSettled } = useSuitePreferences();
  const threadShells = useThreadShells();
  const threadByKey = useMemo(
    () =>
      new Map(
        threadShells.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread,
        ]),
      ),
    [threadShells],
  );
  const members = useMemo(
    () => orderSuiteMembers(suite.members, threadByKey, { showSettled }),
    [suite.members, threadByKey, showSettled],
  );

  const remove = async (member: SuiteThread) => {
    const result = await removeThread({
      environmentId: suite.environmentId,
      input: {
        suiteId: suite.id,
        environmentId: member.environmentId,
        threadId: member.threadId,
      },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not remove that thread`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const open = (member: SuiteThread) =>
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: String(member.environmentId),
        threadId: String(member.threadId),
      }),
    );

  if (suite.members.length === 0) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>No threads yet. Ask the Suite agent to start one or to take one in.</T>
        </Text>
      </View>
    );
  }

  if (members.length === 0) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>
            No active threads. Turn on "Show settled threads in a suite" in Settings to see settled
            ones.
          </T>
        </Text>
      </View>
    );
  }

  return (
    <ScreenScrollView contentContainerClassName="px-4 pt-3">
      <View className="overflow-hidden rounded-2xl bg-grouped-card">
        {members.map((member, index) => {
          const thread = threadByKey.get(
            scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId)),
          );
          const working = thread !== undefined && threadIsWorking(thread);
          return (
            <Menu
              key={`${member.environmentId}:${member.threadId}`}
              shouldOpenOnLongPress
              actions={[
                {
                  id: "remove",
                  title: gt`Remove from Suite`,
                  attributes: { destructive: true, disabled: !canRemove },
                },
              ]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "remove") void remove(member);
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={member.title}
                accessibilityHint={gt`Opens the thread. Touch and hold to remove it from this Suite.`}
                className="min-h-14 flex-row items-center gap-2 px-4 py-3 active:bg-subtle"
                onPress={() => open(member)}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row items-center gap-1.5">
                    {working ? (
                      <View
                        accessibilityElementsHidden
                        importantForAccessibility="no"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          suiteColorDotClassName(suite.color),
                        )}
                      />
                    ) : null}
                    <Text className="shrink text-base text-foreground" numberOfLines={1}>
                      {member.title}
                    </Text>
                  </View>
                  <Text className="text-xs text-foreground-muted">
                    {member.source === "launched" ? (
                      <T>Launched by the Suite</T>
                    ) : (
                      <T>Added to the Suite</T>
                    )}
                  </Text>
                </View>
                {member.environmentId !== suite.environmentId ? (
                  <Text className="shrink-0 text-xs text-foreground-muted">
                    <T>Linked machine</T>
                  </Text>
                ) : null}
              </Pressable>
              {index < members.length - 1 ? <View className="ml-4 h-px bg-border-subtle" /> : null}
            </Menu>
          );
        })}
      </View>
    </ScreenScrollView>
  );
}
