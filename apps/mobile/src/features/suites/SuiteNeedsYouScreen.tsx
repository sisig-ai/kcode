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
  type SuiteActivity,
  type SuiteBackgroundOutcome,
  type SuiteNeedsYouItem,
  type SuiteNeedsYouKind,
} from "@kcode/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

const NEEDS_YOU_KIND_LABELS = {
  approval: msg("Approval"),
  question: msg("Question"),
  waiting_user: msg("Waiting on you"),
  failed: msg("Failed"),
  needs_user: msg("Decision"),
} satisfies Readonly<Record<SuiteNeedsYouKind, string>>;

const ACTIVITY_OUTCOME_LABELS = {
  nothing: msg("Nothing to do"),
  acted: msg("Acted"),
  needs_user: msg("Needs you"),
} satisfies Readonly<Record<SuiteBackgroundOutcome, string>>;

const ACTIVITY_RUNNING_LABEL = msg("Running");

export function SuiteNeedsYouScreen({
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
        title={gt`Needs you`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteNeedsYouList suite={suite} />
      )}
    </View>
  );
}

function SuiteNeedsYouList(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const environmentId = suite.environmentId;
  const suiteId = suite.id;
  const dismissNeedsYou = useAtomCommand(suiteCommands.dismissSuiteNeedsYou, {
    reportFailure: false,
  });
  const canDismiss = useAtomValue(suiteCommands.dismissSuiteNeedsYou.permissionAtom(environmentId));
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);

  const dismiss = async (item: SuiteNeedsYouItem) => {
    const result = await dismissNeedsYou({
      environmentId,
      input: { suiteId, itemId: item.id },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not dismiss that`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const openThread = (item: SuiteNeedsYouItem) => {
    if (item.threadId === null || item.threadEnvironmentId === null) return;
    navigation.dispatch(
      StackActions.push("Thread", {
        environmentId: String(item.threadEnvironmentId),
        threadId: String(item.threadId),
      }),
    );
  };

  const openReview = (item: SuiteNeedsYouItem) => {
    if (item.proposalRunId === undefined) return;
    navigation.dispatch(
      StackActions.push("MemoryConsolidationRun", {
        environmentId: String(environmentId),
        runId: item.proposalRunId,
      }),
    );
  };

  return (
    <ScreenScrollView contentContainerClassName="gap-5 px-4 pt-3">
      {suite.needsYou.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>Nothing needs you.</T>
        </Text>
      ) : (
        <ListSection>
          {suite.needsYou.map((item, index) => (
            <View key={item.id}>
              <NeedsYouRow
                item={item}
                canDismiss={canDismiss}
                onOpen={openThread}
                onDismiss={dismiss}
                onReview={openReview}
              />
              {index < suite.needsYou.length - 1 ? (
                <View className="ml-4 h-px bg-border-subtle" />
              ) : null}
            </View>
          ))}
        </ListSection>
      )}
      {suite.activity.length === 0 ? null : (
        <ListSection title={gt`Background activity`}>
          {suite.activity.map((activity, index) => (
            <View key={activity.id}>
              <ActivityRow
                activity={activity}
                expanded={expandedActivityId === activity.id}
                onToggle={() =>
                  setExpandedActivityId((current) => (current === activity.id ? null : activity.id))
                }
              />
              {index < suite.activity.length - 1 ? (
                <View className="ml-4 h-px bg-border-subtle" />
              ) : null}
            </View>
          ))}
        </ListSection>
      )}
    </ScreenScrollView>
  );
}

function NeedsYouRow(props: {
  readonly item: SuiteNeedsYouItem;
  readonly canDismiss: boolean;
  readonly onOpen: (item: SuiteNeedsYouItem) => void;
  readonly onDismiss: (item: SuiteNeedsYouItem) => void;
  readonly onReview: (item: SuiteNeedsYouItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const openable = item.threadId !== null && item.threadEnvironmentId !== null;

  return (
    <View className="gap-1 px-4 py-3">
      <Pressable
        accessibilityRole={openable ? "button" : undefined}
        accessibilityLabel={item.title}
        accessibilityHint={openable ? gt`Opens the thread.` : undefined}
        disabled={!openable}
        className={openable ? "gap-1 active:opacity-60" : "gap-1"}
        onPress={() => props.onOpen(item)}
      >
        <Text className="text-sm text-foreground">{item.title}</Text>
        {item.detail === null ? null : (
          <Text className="text-sm text-foreground-muted">{item.detail}</Text>
        )}
      </Pressable>
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
          {m(NEEDS_YOU_KIND_LABELS[item.kind])} · {relativeTime(item.since, undefined, m)}
        </Text>
        {item.proposalRunId === undefined ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Review`}
            hitSlop={8}
            className="px-1 py-1 active:opacity-60"
            onPress={() => props.onReview(item)}
          >
            <Text className="text-sm text-primary-text">
              <T>Review</T>
            </Text>
          </Pressable>
        )}
        {item.kind === "needs_user" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss ${{ title: item.title }}`}
            accessibilityState={{ disabled: !props.canDismiss }}
            disabled={!props.canDismiss}
            hitSlop={8}
            className="px-1 py-1 active:opacity-60"
            onPress={() => props.onDismiss(item)}
          >
            <Text className="text-sm text-foreground-muted">
              <T>Dismiss</T>
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function ActivityRow(props: {
  readonly activity: SuiteActivity;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { activity } = props;
  const outcome =
    activity.outcome === null
      ? m(ACTIVITY_RUNNING_LABEL)
      : m(ACTIVITY_OUTCOME_LABELS[activity.outcome]);
  const when = relativeTime(activity.recordedAt ?? activity.dispatchedAt, undefined, m);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Background check · ${{ outcome }}`}
      accessibilityState={{ expanded: props.expanded }}
      className="gap-1 px-4 py-3 active:bg-subtle"
      onPress={props.onToggle}
    >
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-sm text-foreground">
          {gt`Background check · ${{ outcome }}`}
        </Text>
        <Text className="shrink-0 text-xs text-foreground-muted">{when}</Text>
        <SymbolView
          name={props.expanded ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-chevron"
          type="monochrome"
          weight="semibold"
        />
      </View>
      {props.expanded ? (
        <View className="gap-2 pt-1">
          {activity.summary === null || activity.summary.length === 0 ? null : (
            <Text className="text-sm text-foreground-muted">{activity.summary}</Text>
          )}
          {activity.reasons.length === 0 ? null : (
            <View className="gap-0.5">
              <Text className="text-xs text-foreground-muted">
                <T>Why it woke</T>
              </Text>
              <Text className="text-xs text-foreground-muted">{activity.reasons.join("\n")}</Text>
            </View>
          )}
          {activity.checked.length === 0 ? null : (
            <View className="gap-0.5">
              <Text className="text-xs text-foreground-muted">
                <T>What it checked</T>
              </Text>
              <Text className="text-xs text-foreground-muted">{activity.checked.join("\n")}</Text>
            </View>
          )}
        </View>
      ) : null}
    </Pressable>
  );
}
