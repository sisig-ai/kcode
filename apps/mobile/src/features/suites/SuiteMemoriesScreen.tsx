import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteId, type SuiteMemoryEntry } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
};

type MemoriesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<SuiteMemoryEntry> };

export function SuiteMemoriesScreen({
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
        title={gt`Memories`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteMemoryList suite={suite} />
      )}
    </View>
  );
}

function SuiteMemoryList(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const { suite } = props;
  const environmentId = suite.environmentId;
  const suiteId = suite.id;
  const memoryCount = suite.memoryCount;
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const [memories, setMemories] = useState<MemoriesState>({ status: "loading" });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's count changes
  useEffect(
    () => {
      let cancelled = false;
      void listMemories({ environmentId, input: { suiteId } }).then((result) => {
        if (cancelled) return;
        setMemories(
          result._tag === "Success"
            ? { status: "ready", entries: result.value.entries }
            : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory count re-reads the list
    [environmentId, listMemories, memoryCount, suiteId],
  );

  const forget = async (key: string) => {
    const result = await forgetMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Success") {
      setMemories((current) =>
        current.status === "ready"
          ? { status: "ready", entries: current.entries.filter((entry) => entry.key !== key) }
          : current,
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not forget that memory`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const confirmForget = (key: string) =>
    Dialog.confirm({
      title: gt`Forget this memory?`,
      message: gt`Every thread in this Suite stops seeing "${{ key }}".`,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () => void forget(key),
    });

  if (memories.status !== "ready" || memories.entries.length === 0) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          {memories.status === "loading" ? (
            <T>Loading</T>
          ) : memories.status === "error" ? (
            <T>Could not load this Suite's memories.</T>
          ) : (
            <T>No memories yet. The Suite agent saves decisions and facts here.</T>
          )}
        </Text>
      </View>
    );
  }

  return (
    <ScreenScrollView contentContainerClassName="px-4 pt-3">
      <View className="overflow-hidden rounded-2xl bg-grouped-card">
        {memories.entries.map((entry, index) => (
          <View key={entry.key}>
            <View className="flex-row items-start gap-3 px-4 py-3">
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row items-center gap-1.5">
                  <Text className="shrink text-sm text-foreground" numberOfLines={1}>
                    {entry.key}
                  </Text>
                  <Text className="shrink-0 text-xs text-foreground-muted">
                    {m(MEMORY_KIND_LABELS[entry.kind])}
                  </Text>
                </View>
                <Text className="text-sm text-foreground-muted">{entry.text}</Text>
                <Text className="text-xs text-foreground-muted">
                  {relativeTime(entry.updatedAt, undefined, m)}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Forget ${{ key: entry.key }}`}
                accessibilityState={{ disabled: !canForget }}
                disabled={!canForget}
                hitSlop={8}
                className="shrink-0 py-1 active:opacity-60"
                onPress={() => confirmForget(entry.key)}
              >
                <Text className="text-sm text-destructive">
                  <T>Forget</T>
                </Text>
              </Pressable>
            </View>
            {index < memories.entries.length - 1 ? (
              <View className="ml-4 h-px bg-border-subtle" />
            ) : null}
          </View>
        ))}
      </View>
    </ScreenScrollView>
  );
}
