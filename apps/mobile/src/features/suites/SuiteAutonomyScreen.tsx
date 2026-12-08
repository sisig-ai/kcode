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
  SUITE_BACKGROUND_DAILY_LIMIT_MAX,
  type SuiteAttentionPatch,
  type SuiteAutonomyPatch,
} from "@kcode/contracts";
import { formatModelSlugName } from "@kcode/shared/model";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { NumberField } from "../../components/ui/NumberField";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

const DEFAULT_QUIET_HOURS_START = "22:00";
const DEFAULT_QUIET_HOURS_END = "07:00";
const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function isClockTime(value: string): boolean {
  return CLOCK_TIME_PATTERN.test(value);
}

/** Quiet hours belong to the phone that set them, until the user moves them elsewhere. */
function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function SuiteAutonomyScreen({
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
        title={gt`Autonomy`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteAutonomySettings suite={suite} />
      )}
    </View>
  );
}

function SuiteAutonomySettings(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const environmentId = suite.environmentId;
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(environmentId));
  const autonomy = suite.autonomy;
  const attention = suite.attention;
  const quietHours = autonomy.quietHours;
  const enabled = autonomy.enabled;
  const canEdit = canUpdate && enabled;
  const backgroundModel = autonomy.backgroundModelSelection;
  // Both fields keep what the user is typing until the edit ends, then save if it is a clock time.
  const [draftStart, setDraftStart] = useState<string | null>(null);
  const [draftEnd, setDraftEnd] = useState<string | null>(null);

  const save = async (
    patch: {
      readonly autonomy?: SuiteAutonomyPatch;
      readonly attention?: SuiteAttentionPatch;
    },
    failureTitle: string,
  ) => {
    const result = await updateSuite({
      environmentId,
      input: { suiteId: suite.id, ...patch },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      failureTitle,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const saveAutonomy = (patch: SuiteAutonomyPatch) =>
    void save({ autonomy: patch }, gt`Could not save background work`);
  const saveAttention = (patch: SuiteAttentionPatch) =>
    void save({ attention: patch }, gt`Could not save notifications`);
  const commitQuietHours = (patch: { readonly start?: string; readonly end?: string }) => {
    if (quietHours === null) return;
    saveAutonomy({ quietHours: { ...quietHours, ...patch } });
  };

  const commitStart = () => {
    const draft = draftStart;
    setDraftStart(null);
    if (draft === null || quietHours === null) return;
    const value = draft.trim();
    if (!isClockTime(value) || value === quietHours.start) return;
    commitQuietHours({ start: value });
  };

  const commitEnd = () => {
    const draft = draftEnd;
    setDraftEnd(null);
    if (draft === null || quietHours === null) return;
    const value = draft.trim();
    if (!isClockTime(value) || value === quietHours.end) return;
    commitQuietHours({ end: value });
  };

  const clockFieldClassName =
    "min-h-11 w-24 rounded-xl border-continuous bg-input px-3 text-center text-base text-foreground";

  return (
    <ScreenScrollView contentContainerClassName="gap-5 px-4 pt-3">
      <ListSection title={gt`Background work`}>
        <ListToggleRow
          icon="bolt.horizontal.circle"
          label={gt`Work in the background`}
          description={gt`The Suite starts its own turns between your messages.`}
          value={enabled}
          disabled={!canUpdate}
          onValueChange={(next) => saveAutonomy({ enabled: next })}
        />
        <ListToggleRow
          icon="pause"
          label={gt`Paused`}
          description={gt`Stops new background turns. A running turn finishes.`}
          value={autonomy.paused}
          disabled={!canEdit}
          onValueChange={(paused) => saveAutonomy({ paused })}
        />
        <ListRowLayout
          label={gt`Background turns per day`}
          description={gt`Between 1 and 48. One turn is one wake-up, not one message.`}
          accessory={
            <NumberField
              label={gt`Background turns per day`}
              min={1}
              max={SUITE_BACKGROUND_DAILY_LIMIT_MAX}
              value={autonomy.dailyLimit}
              disabled={!canEdit}
              onValueChange={(dailyLimit) => saveAutonomy({ dailyLimit })}
            />
          }
        />
        <ListToggleRow
          icon="moon"
          label={gt`Quiet hours`}
          description={gt`Background turns do not start inside these hours.`}
          value={quietHours !== null}
          disabled={!canEdit}
          onValueChange={(on) =>
            saveAutonomy({
              quietHours: on
                ? {
                    start: quietHours?.start ?? DEFAULT_QUIET_HOURS_START,
                    end: quietHours?.end ?? DEFAULT_QUIET_HOURS_END,
                    timeZone: quietHours?.timeZone ?? deviceTimeZone(),
                  }
                : null,
            })
          }
        />
        {quietHours === null ? null : (
          <View className="gap-2 px-4 py-3">
            <View className="flex-row items-center gap-2">
              <AppTextInput
                accessibilityLabel={gt`Quiet hours start`}
                className={clockFieldClassName}
                value={draftStart ?? quietHours.start}
                onChangeText={setDraftStart}
                onEndEditing={commitStart}
                editable={canEdit}
                keyboardType="numbers-and-punctuation"
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={5}
                returnKeyType="done"
              />
              <Text className="text-sm text-foreground-muted">
                <T>to</T>
              </Text>
              <AppTextInput
                accessibilityLabel={gt`Quiet hours end`}
                className={clockFieldClassName}
                value={draftEnd ?? quietHours.end}
                onChangeText={setDraftEnd}
                onEndEditing={commitEnd}
                editable={canEdit}
                keyboardType="numbers-and-punctuation"
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={5}
                returnKeyType="done"
              />
            </View>
            <Text className="text-xs text-foreground-muted">{quietHours.timeZone}</Text>
          </View>
        )}
        <ListRow
          icon="robot"
          label={gt`Background model`}
          description={
            backgroundModel === null
              ? gt`Suite chat's model`
              : formatModelSlugName(backgroundModel.model)
          }
          disabled={!canEdit}
          onPress={() =>
            navigation.navigate("SuiteBackgroundModelPicker", {
              environmentId: String(suite.environmentId),
              suiteId: String(suite.id),
            })
          }
        />
      </ListSection>

      <ListSection title={gt`What this Suite may do`}>
        <AuthorityRow icon="checkmark" label={gt`Launch threads`} />
        <AuthorityRow icon="checkmark" label={gt`Steer threads`} />
        <AuthorityRow
          icon="checkmark"
          label={gt`Answer a member thread's question inside the goal`}
        />
      </ListSection>

      <ListSection
        title={gt`Never in a background check`}
        footer={gt`The server enforces this for background checks. Memory cannot change it. When you ask in the Suite chat, the Suite can merge or push for you.`}
      >
        <AuthorityRow icon="xmark" label={gt`Approve a request`} />
        <AuthorityRow icon="xmark" label={gt`Merge`} />
        <AuthorityRow icon="xmark" label={gt`Push`} />
      </ListSection>

      <ListSection
        title={gt`What it tells you about`}
        footer={gt`Everything else waits in Needs you.`}
      >
        <ListToggleRow
          icon="bell.badge"
          label={gt`Notify me about approvals (also in quiet hours)`}
          value={attention.notifyApprovals}
          disabled={!canUpdate}
          onValueChange={(notifyApprovals) => saveAttention({ notifyApprovals })}
        />
        <ListToggleRow
          icon="exclamationmark.triangle"
          label={gt`Notify me about failures (outside quiet hours)`}
          value={attention.notifyFailures}
          disabled={!canUpdate}
          onValueChange={(notifyFailures) => saveAttention({ notifyFailures })}
        />
      </ListSection>
    </ScreenScrollView>
  );
}

function AuthorityRow(props: { readonly icon: AppSymbolName; readonly label: string }) {
  return (
    <View className="min-h-11 flex-row items-center gap-3 px-4 py-2">
      <View className="size-6 items-center justify-center">
        <SymbolView
          name={props.icon}
          size={18}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
          weight="semibold"
        />
      </View>
      <Text className="min-w-0 flex-1 text-sm text-foreground">{props.label}</Text>
    </View>
  );
}
