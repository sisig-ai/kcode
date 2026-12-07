import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  EnvironmentId,
  SuiteId,
  type SuiteCommitment,
  type MaestroMemoryKind,
  type SuiteCommitmentState,
  type SuiteMemoryEntry,
} from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

const STATE_LABELS = {
  waiting_user: msg("Waiting on you"),
  ready_for_review: msg("Ready for review"),
  open: msg({ context: "commitment state" })`Open`,
  done: msg("Done"),
  dropped: msg("Dropped"),
};

const OPEN_STATE_ORDER: ReadonlyArray<SuiteCommitmentState> = [
  "waiting_user",
  "ready_for_review",
  "open",
];

const OPEN_STATES: ReadonlySet<SuiteCommitmentState> = new Set(OPEN_STATE_ORDER);

export function SuiteCommitmentsScreen({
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
        title={gt`Commitments`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteCommitmentList suite={suite} />
      )}
    </View>
  );
}

function timestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function openCommitmentOrder(left: SuiteCommitment, right: SuiteCommitment): number {
  const leftDue = left.dueAt === null ? Number.POSITIVE_INFINITY : timestampMs(left.dueAt);
  const rightDue = right.dueAt === null ? Number.POSITIVE_INFINITY : timestampMs(right.dueAt);
  if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1;
  const byState = OPEN_STATE_ORDER.indexOf(left.state) - OPEN_STATE_ORDER.indexOf(right.state);
  if (byState !== 0) return byState;
  return timestampMs(left.createdAt) - timestampMs(right.createdAt);
}

function closedCommitmentOrder(left: SuiteCommitment, right: SuiteCommitment): number {
  return (
    timestampMs(right.closedAt ?? right.updatedAt) - timestampMs(left.closedAt ?? left.updatedAt)
  );
}

function formatDueDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function SuiteCommitmentList(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const { suite } = props;
  const environmentId = suite.environmentId;
  const suiteId = suite.id;
  const memoryVersion = suite.memoryStamp ?? suite.memoryCount;
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const writeMemory = useAtomCommand(suiteCommands.writeSuiteMemory, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const updateCommitment = useAtomCommand(suiteCommands.updateSuiteCommitment, {
    reportFailure: false,
  });
  const canWrite = useAtomValue(suiteCommands.writeSuiteMemory.permissionAtom(environmentId));
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const canUpdate = useAtomValue(suiteCommands.updateSuiteCommitment.permissionAtom(environmentId));
  const [memories, setMemories] = useState<ReadonlyArray<SuiteMemoryEntry>>([]);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's memory stamp changes
  useEffect(
    () => {
      let cancelled = false;
      void listMemories({ environmentId, input: { suiteId } }).then((result) => {
        if (cancelled || result._tag !== "Success") return;
        setMemories(result.value.entries);
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory stamp re-reads the list
    [environmentId, listMemories, memoryVersion, suiteId],
  );

  const memoryByKey = useMemo(
    () => new Map(memories.map((entry) => [entry.key, entry])),
    [memories],
  );
  const open = useMemo(
    () =>
      suite.commitments
        .filter((commitment) => OPEN_STATES.has(commitment.state))
        .sort(openCommitmentOrder),
    [suite.commitments],
  );
  const closed = useMemo(
    () =>
      suite.commitments
        .filter((commitment) => !OPEN_STATES.has(commitment.state))
        .sort(closedCommitmentOrder),
    [suite.commitments],
  );

  const setCommitmentState = async (commitment: SuiteCommitment, state: SuiteCommitmentState) => {
    const result = await updateCommitment({
      environmentId,
      input: { suiteId, commitmentId: commitment.id, state },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not update that commitment`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const confirmMarkDone = (commitment: SuiteCommitment) =>
    Dialog.confirm({
      title: gt`Mark this commitment done?`,
      message: gt`It closes without evidence, so the Suite agent stops tracking it.`,
      confirmText: gt`Mark done`,
      onConfirm: () => void setCommitmentState(commitment, "done"),
    });

  const confirmDrop = (commitment: SuiteCommitment) =>
    Dialog.confirm({
      title: gt`Drop this commitment?`,
      message: gt`It moves to Closed and the Suite agent stops working on it.`,
      confirmText: gt`Drop`,
      destructive: true,
      onConfirm: () => void setCommitmentState(commitment, "dropped"),
    });

  const saveMemory = async (key: string, text: string, kind: MaestroMemoryKind | undefined) => {
    const result = await writeMemory({
      environmentId,
      input: { suiteId, key, text, ...(kind === undefined ? {} : { kind }) },
    });
    if (result._tag === "Success") {
      const saved = result.value.entry;
      setMemories((current) => [...current.filter((entry) => entry.key !== key), saved]);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not save that decision`,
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

  const forget = async (key: string) => {
    const result = await forgetMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Success") {
      setMemories((current) => current.filter((entry) => entry.key !== key));
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not forget that memory`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const correct = (key: string) => {
    const entry = memoryByKey.get(key);
    Dialog.prompt({
      title: gt`Correct this decision`,
      message: gt`Every thread in this Suite sees the corrected text.`,
      initialValue: entry?.text ?? "",
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const text = value.trim();
        if (text.length === 0) return;
        void saveMemory(key, text, entry?.kind);
      },
    });
  };

  if (suite.commitments.length === 0) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>No commitments yet. The Suite agent lists what it promised here.</T>
        </Text>
      </View>
    );
  }

  const rows = (items: ReadonlyArray<SuiteCommitment>) =>
    items.map((commitment, index) => (
      <View key={commitment.id}>
        <CommitmentRow
          commitment={commitment}
          memoryByKey={memoryByKey}
          canCorrect={canWrite}
          canForget={canForget}
          canUpdate={canUpdate}
          onCorrect={correct}
          onForget={confirmForget}
          onMarkDone={confirmMarkDone}
          onDrop={confirmDrop}
          onReopen={(target) => void setCommitmentState(target, "open")}
        />
        {index < items.length - 1 ? <View className="ml-4 h-px bg-border-subtle" /> : null}
      </View>
    ));

  return (
    <ScreenScrollView contentContainerClassName="gap-5 px-4 pt-3">
      {open.length === 0 ? null : <ListSection title={gt`Open`}>{rows(open)}</ListSection>}
      {closed.length === 0 ? null : <ListSection title={gt`Closed`}>{rows(closed)}</ListSection>}
    </ScreenScrollView>
  );
}

function CommitmentRow(props: {
  readonly commitment: SuiteCommitment;
  readonly memoryByKey: ReadonlyMap<string, SuiteMemoryEntry>;
  readonly canCorrect: boolean;
  readonly canForget: boolean;
  readonly canUpdate: boolean;
  readonly onCorrect: (key: string) => void;
  readonly onForget: (key: string) => void;
  readonly onMarkDone: (commitment: SuiteCommitment) => void;
  readonly onDrop: (commitment: SuiteCommitment) => void;
  readonly onReopen: (commitment: SuiteCommitment) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { commitment, memoryByKey, canCorrect, canForget, canUpdate } = props;
  const open = OPEN_STATES.has(commitment.state);
  const cy = "text-sm text-foreground-muted";

  return (
    <View className="gap-1.5 px-4 py-3">
      <View className="flex-row items-start gap-2">
        <Text className="min-w-0 flex-1 text-sm text-foreground">{commitment.outcome}</Text>
        <Text className="shrink-0 text-xs text-foreground-muted">
          {m(STATE_LABELS[commitment.state])}
        </Text>
      </View>
      <Text className={cy}>{gt`Done when: ${{ rule: commitment.doneWhen }}`}</Text>
      {commitment.dueAt === null ? null : (
        <Text className="text-xs text-foreground-muted">
          {gt`Due ${{ date: formatDueDate(commitment.dueAt) }}`}
        </Text>
      )}
      {commitment.evidence === null ? null : (
        <Text className={cy} numberOfLines={4}>
          {commitment.evidence}
        </Text>
      )}
      {commitment.resolution === null ? null : (
        <Text className={cy} numberOfLines={4}>
          {commitment.resolution}
        </Text>
      )}
      {commitment.flag === null ? null : (
        <Text className="text-xs text-warning-foreground">{commitment.flag}</Text>
      )}
      {commitment.reliesOn.length === 0 ? null : (
        <View className="gap-1 pt-0.5">
          <Text className={cy}>
            <T>Relies on</T>
          </Text>
          {commitment.reliesOn.map((key) => {
            const entry = memoryByKey.get(key);
            return (
              <View key={key} className="flex-row items-center gap-2">
                <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
                  {entry?.text ?? key}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Correct ${{ key }}`}
                  accessibilityState={{ disabled: !canCorrect }}
                  disabled={!canCorrect}
                  hitSlop={8}
                  className="px-1 py-1 active:opacity-60"
                  onPress={() => props.onCorrect(key)}
                >
                  <Text className="text-xs text-primary-text">
                    <T>Correct</T>
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Forget ${{ key }}`}
                  accessibilityState={{ disabled: !canForget }}
                  disabled={!canForget}
                  hitSlop={8}
                  className="px-1 py-1 active:opacity-60"
                  onPress={() => props.onForget(key)}
                >
                  <Text className="text-xs text-destructive">
                    <T>Forget</T>
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      )}
      <View className="flex-row justify-end gap-2 pt-0.5">
        {open ? (
          <>
            <CommitmentAction
              label={msg("Mark done")}
              disabled={!canUpdate}
              onPress={() => props.onMarkDone(commitment)}
            />
            <CommitmentAction
              label={msg("Drop")}
              destructive
              disabled={!canUpdate}
              onPress={() => props.onDrop(commitment)}
            />
          </>
        ) : (
          <CommitmentAction
            label={msg("Reopen")}
            disabled={!canUpdate}
            onPress={() => props.onReopen(commitment)}
          />
        )}
      </View>
    </View>
  );
}

function CommitmentAction(props: {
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
      className="rounded-lg px-2 py-1 active:opacity-60"
      onPress={props.onPress}
    >
      <Text
        className={cn("text-sm", props.destructive ? "text-destructive" : "text-foreground-muted")}
      >
        {m(props.label)}
      </Text>
    </Pressable>
  );
}
