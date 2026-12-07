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
import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import { useThreadShells } from "../../state/entities";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
};

const MEMORY_ORIGIN_LABELS = {
  owner: msg("You"),
  coordinator: msg("Suite agent"),
  member: msg({ context: "a memory written by a thread in the Suite" })`Thread`,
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
  const memoryVersion = suite.memoryStamp ?? suite.memoryCount;
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const writeMemory = useAtomCommand(suiteCommands.writeSuiteMemory, { reportFailure: false });
  const undoMemory = useAtomCommand(suiteCommands.undoSuiteMemory, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const canWrite = useAtomValue(suiteCommands.writeSuiteMemory.permissionAtom(environmentId));
  const canUndo = useAtomValue(suiteCommands.undoSuiteMemory.permissionAtom(environmentId));
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const [memories, setMemories] = useState<MemoriesState>({ status: "loading" });
  const [reloads, setReloads] = useState(0);
  const threadShells = useThreadShells();
  // A member thread may live on a linked machine, so its id alone finds the title.
  const threadTitleById = useMemo(
    () => new Map(threadShells.map((thread) => [String(thread.id), thread.title])),
    [threadShells],
  );

  const reload = () => setReloads((count) => count + 1);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's memory stamp changes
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory stamp or an undo re-reads the list
    [environmentId, listMemories, memoryVersion, reloads, suiteId],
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

  const save = async (key: string, text: string, entry: SuiteMemoryEntry) => {
    const result = await writeMemory({
      environmentId,
      input: { suiteId, key, text, kind: entry.kind },
    });
    if (result._tag === "Success") {
      const saved = result.value.entry;
      setMemories((current) =>
        current.status === "ready"
          ? {
              status: "ready",
              entries: current.entries.map((candidate) =>
                candidate.key === key ? saved : candidate,
              ),
            }
          : current,
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not save that decision`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const correct = (entry: SuiteMemoryEntry) =>
    Dialog.prompt({
      title: gt`Correct this decision`,
      message: gt`Every thread in this Suite sees the corrected text.`,
      initialValue: entry.text,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const text = value.trim();
        if (text.length === 0) return;
        void save(entry.key, text, entry);
      },
    });

  const undo = async (key: string) => {
    const result = await undoMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Success") {
      reload();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not undo that change`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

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
        {memories.entries.map((entry, index) => {
          const proposal = entry.key.endsWith("-proposal");
          const origin = entry.origin === undefined ? null : MEMORY_ORIGIN_LABELS[entry.origin];
          const authorTitle =
            entry.updatedByThreadId === null || entry.updatedByThreadId === undefined
              ? null
              : threadTitleById.get(String(entry.updatedByThreadId));
          return (
            <View key={entry.key}>
              <View className="gap-1 px-4 py-3">
                <View className="flex-row items-center gap-1.5">
                  <Text className="shrink text-sm text-foreground" numberOfLines={1}>
                    {entry.key}
                  </Text>
                  <Text className="shrink-0 text-xs text-foreground-muted">
                    {m(MEMORY_KIND_LABELS[entry.kind])}
                  </Text>
                  {proposal ? (
                    <Text className="shrink-0 text-xs text-warning-foreground">
                      <T>Proposal</T>
                    </Text>
                  ) : null}
                </View>
                <Text className="text-sm text-foreground-muted">{entry.text}</Text>
                <Text className="text-xs text-foreground-muted">
                  {[
                    origin === null ? null : m(origin),
                    authorTitle ?? null,
                    relativeTime(entry.updatedAt, undefined, m),
                  ]
                    .filter((part): part is string => part !== null)
                    .join(" · ")}
                </Text>
                <View className="flex-row flex-wrap justify-end gap-3 pt-0.5">
                  <MemoryAction
                    label={msg("Correct")}
                    disabled={!canWrite}
                    onPress={() => correct(entry)}
                  />
                  {(entry.versions ?? 0) > 0 ? (
                    <MemoryAction
                      label={msg("Undo")}
                      disabled={!canUndo}
                      onPress={() => void undo(entry.key)}
                    />
                  ) : null}
                  <MemoryAction
                    label={msg("Forget")}
                    destructive
                    disabled={!canForget}
                    onPress={() => confirmForget(entry.key)}
                  />
                </View>
              </View>
              {index < memories.entries.length - 1 ? (
                <View className="ml-4 h-px bg-border-subtle" />
              ) : null}
            </View>
          );
        })}
      </View>
    </ScreenScrollView>
  );
}

function MemoryAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={m(props.label)}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={8}
      className="px-1 py-1 active:opacity-60"
      onPress={props.onPress}
    >
      <Text className={cn("text-sm", props.destructive ? "text-destructive" : "text-primary-text")}>
        {m(props.label)}
      </Text>
    </Pressable>
  );
}
