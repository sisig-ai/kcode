import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  MAESTRO_INSTRUCTIONS_MAX_LENGTH,
  type MaestroMemoryEntry,
  type MaestroMemoryKind,
  type MemoryArchiveEntry,
  type MemoryConsolidationRunSummary,
  type ModelSelection,
} from "@kcode/contracts";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { useEnvironmentServerConfig } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { suiteCommands } from "../../state/suites";
import { runsWithProposals } from "../suites/memoryConsolidationReview";
import { useEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import {
  SettingsModelSelectionRow,
  settingsModelSelectionLabel,
} from "./SettingsModelSelectionRow";
import { useSettingsWriter } from "./useSettingsWriter";
import { useMaestroPreferences } from "../../maestro/use-maestro-preferences";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
} satisfies Record<MaestroMemoryKind, string>;

const CLOCK_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function isClockTime(value: string): boolean {
  return CLOCK_TIME_PATTERN.test(value);
}

/** The device zone fills the setting the first time daily refresh is turned on. */
function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

const clockFieldClassName =
  "min-h-11 w-24 rounded-xl border-continuous bg-input px-3 text-center text-base text-foreground";

type DailyRolloverPatch = {
  readonly enabled?: boolean;
  readonly consolidation?: "off" | "shadow" | "auto";
  readonly time?: string;
  readonly timeZone?: string | null;
  readonly modelSelection?: ModelSelection | null;
};

type ConsolidationState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly runs: ReadonlyArray<MemoryConsolidationRunSummary>;
      readonly entries: ReadonlyArray<MemoryArchiveEntry>;
    };

type MemoriesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<MaestroMemoryEntry> };

export function SettingsMaestroRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected ? (selectedProject?.members.map((member) => member.project) ?? []) : null,
  );
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const reference = targets[0] ?? null;
  const referenceEnvironmentId = reference?.environment.environmentId ?? null;
  const config = useEnvironmentServerConfig(referenceEnvironmentId);
  const canWrite =
    !projectSelected &&
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const targetEnvironmentIds = targets.map((target) => target.environment.environmentId);
  const maestroModel = reference?.settings.maestroModelSelection ?? null;
  const launchModel = reference?.settings.maestroLaunchModelSelection ?? null;
  const instructions = reference?.settings.maestroInstructions ?? "";
  const mixed = (key: "maestroModelSelection" | "maestroLaunchModelSelection") =>
    reference !== null &&
    targets.some((target) => target.settings[key] !== reference.settings[key]);
  const mixedInstructions =
    reference !== null &&
    targets.some(
      (target) => target.settings.maestroInstructions !== reference.settings.maestroInstructions,
    );
  const modelValue = (selection: typeof maestroModel, isMixed: boolean) =>
    isMixed
      ? gt({ context: "values differ across environments" })`Mixed`
      : settingsModelSelectionLabel(config, selection, m);

  const writeSettings = useSettingsWriter();
  const { loaded: preferencesLoaded, showTraces, setShowTraces } = useMaestroPreferences();
  const saveInstructions = (value: string) =>
    writeSettings(
      targets,
      targets.map((target) => ({
        environmentId: target.environment.environmentId,
        patch: { maestroInstructions: value },
      })),
    );

  const dailyRollover = reference?.settings.dailyRollover ?? null;
  const mixedDailyRollover = (
    key: "enabled" | "consolidation" | "time" | "timeZone" | "modelSelection",
  ) =>
    reference !== null &&
    targets.some(
      (target) => target.settings.dailyRollover[key] !== reference.settings.dailyRollover[key],
    );
  const [rolloverTimeDraft, setRolloverTimeDraft] = useState<string | null>(null);
  const [rolloverTimeZoneDraft, setRolloverTimeZoneDraft] = useState<string | null>(null);
  const saveDailyRollover = (patch: DailyRolloverPatch) =>
    writeSettings(
      targets,
      targets.map((target) => ({
        environmentId: target.environment.environmentId,
        patch: { dailyRollover: patch },
      })),
    );
  const commitRolloverTime = () => {
    const draft = rolloverTimeDraft;
    setRolloverTimeDraft(null);
    if (draft === null || dailyRollover === null) return;
    const value = draft.trim();
    if (!isClockTime(value) || value === dailyRollover.time) return;
    saveDailyRollover({ time: value });
  };
  const commitRolloverTimeZone = () => {
    const draft = rolloverTimeZoneDraft;
    setRolloverTimeZoneDraft(null);
    if (draft === null || dailyRollover === null) return;
    const value = draft.trim();
    const next = value === "" ? null : value;
    if (next === dailyRollover.timeZone) return;
    saveDailyRollover({ timeZone: next });
  };

  const memoriesEnvironmentId = targets.length === 1 ? targets[0]!.environment.environmentId : null;
  const canForgetMemory = useEnvironmentScope(memoriesEnvironmentId, AuthOrchestrationOperateScope);
  const listMemories = useAtomCommand(orchestrationEnvironment.listMaestroMemories, {
    reportFailure: false,
  });
  const forgetMemory = useAtomCommand(orchestrationEnvironment.forgetMaestroMemory, {
    reportFailure: false,
  });
  const [memories, setMemories] = useState<MemoriesState>({ status: "loading" });
  const [memoriesScope, setMemoriesScope] = useState(memoriesEnvironmentId);
  const [memoriesReload, setMemoriesReload] = useState(0);
  if (memoriesScope !== memoriesEnvironmentId) {
    setMemoriesScope(memoriesEnvironmentId);
    setMemories({ status: "loading" });
  }

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected environment's memories from the server
  useEffect(() => {
    if (memoriesEnvironmentId === null) return;
    let cancelled = false;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reloads only when the environment or the reload counter changes
    void listMemories({ environmentId: memoriesEnvironmentId, input: {} }).then((result) => {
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
  }, [memoriesEnvironmentId, memoriesReload]);

  const forget = async (entry: MaestroMemoryEntry) => {
    if (memoriesEnvironmentId === null) return;
    const result = await forgetMemory({
      environmentId: memoriesEnvironmentId,
      input: { key: entry.key },
    });
    if (result._tag === "Success") {
      setMemoriesReload((count) => count + 1);
      return;
    }
    Dialog.alert(gt`Couldn't forget that memory.`, String(squashAtomCommandFailure(result)));
  };

  const confirmForget = (entry: MaestroMemoryEntry) => {
    Dialog.confirm({
      title: gt`Forget this memory?`,
      message: gt`Maestro will no longer remember “${{ key: entry.key }}”.`,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () => void forget(entry),
    });
  };

  const listConsolidationRuns = useAtomCommand(suiteCommands.listMemoryConsolidationRuns, {
    reportFailure: false,
  });
  const listConsolidationJournal = useAtomCommand(suiteCommands.listMemoryConsolidationJournal, {
    reportFailure: false,
  });
  const runConsolidationNow = useAtomCommand(suiteCommands.runMemoryConsolidationNow, {
    reportFailure: false,
  });
  const eraseJournalEntry = useAtomCommand(suiteCommands.eraseMemoryConsolidationJournalEntry, {
    reportFailure: false,
  });
  const canRunConsolidationNow = useAtomValue(
    suiteCommands.runMemoryConsolidationNow.permissionAtom(memoriesEnvironmentId),
  );
  const canEraseJournalEntry = useAtomValue(
    suiteCommands.eraseMemoryConsolidationJournalEntry.permissionAtom(memoriesEnvironmentId),
  );
  const [consolidation, setConsolidation] = useState<ConsolidationState>({ status: "loading" });
  const [consolidationScope, setConsolidationScope] = useState(memoriesEnvironmentId);
  const [consolidationReload, setConsolidationReload] = useState(0);
  if (consolidationScope !== memoriesEnvironmentId) {
    setConsolidationScope(memoriesEnvironmentId);
    setConsolidation({ status: "loading" });
  }

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected environment's Maestro runs and journal from the server
  useEffect(() => {
    if (memoriesEnvironmentId === null) return;
    let cancelled = false;
    void (async () => {
      const runsResult = await listConsolidationRuns({
        environmentId: memoriesEnvironmentId,
        input: { scope: { kind: "maestro" } },
      });
      if (cancelled) return;
      if (runsResult._tag !== "Success") {
        setConsolidation({ status: "error" });
        return;
      }
      const journalResult = await listConsolidationJournal({
        environmentId: memoriesEnvironmentId,
        input: { scope: { kind: "maestro" }, limit: 50 },
      });
      if (cancelled) return;
      setConsolidation(
        journalResult._tag === "Success"
          ? { status: "ready", runs: runsResult.value.runs, entries: journalResult.value.entries }
          : { status: "error" },
      );
    })();
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reloads only when the environment or the reload counter changes
  }, [listConsolidationJournal, listConsolidationRuns, memoriesEnvironmentId, consolidationReload]);

  // Returning from a cleanup run re-reads memories, suggestions, and the journal.
  useFocusEffect(
    useCallback(() => {
      setMemoriesReload((count) => count + 1);
      setConsolidationReload((count) => count + 1);
    }, []),
  );

  const runConsolidationNowForMaestro = async () => {
    if (memoriesEnvironmentId === null) return;
    const result = await runConsolidationNow({
      environmentId: memoriesEnvironmentId,
      input: { scope: { kind: "maestro" } },
    });
    if (result._tag === "Success") {
      setConsolidationReload((count) => count + 1);
      setMemoriesReload((count) => count + 1);
      return;
    }
    Dialog.alert(gt`An error occurred.`, String(squashAtomCommandFailure(result)));
  };

  const eraseJournal = async (entry: MemoryArchiveEntry) => {
    if (memoriesEnvironmentId === null) return;
    const result = await eraseJournalEntry({
      environmentId: memoriesEnvironmentId,
      input: { archiveId: entry.archiveId },
    });
    if (result._tag === "Success") {
      setConsolidationReload((count) => count + 1);
      return;
    }
    Dialog.alert(gt`An error occurred.`, String(squashAtomCommandFailure(result)));
  };

  const confirmEraseJournal = (entry: MemoryArchiveEntry) => {
    Dialog.confirm({
      title: gt`Erase`,
      message: entry.key,
      confirmText: gt`Erase`,
      destructive: true,
      onConfirm: () => void eraseJournal(entry),
    });
  };

  const openConsolidationRun = (run: MemoryConsolidationRunSummary) => {
    if (memoriesEnvironmentId === null) return;
    navigation.dispatch(
      StackActions.push("MemoryConsolidationRun", {
        environmentId: String(memoriesEnvironmentId),
        runId: run.runId,
      }),
    );
  };

  if (targets.length === 0) {
    return (
      <SettingsScreen title={gt`Maestro`} menus={[environmentMenu]}>
        <Text className="px-5 pt-4 text-base text-foreground-muted">
          {projectSelected
            ? gt`Select an environment to change Maestro settings.`
            : gt`Use the filter above to select a connected environment.`}
        </Text>
      </SettingsScreen>
    );
  }

  return (
    <SettingsScreen title={gt`Maestro`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Model`}
          footer={
            projectSelected
              ? gt`Maestro settings belong to the whole environment. Clear the project filter to change them.`
              : gt`A model named when a thread is launched still wins.`
          }
        >
          {reference === null ? null : (
            <>
              <SettingsModelSelectionRow
                icon="text.bubble"
                label={gt`Maestro model`}
                disabled={!canWrite}
                environmentId={reference.environment.environmentId}
                environmentIds={targetEnvironmentIds}
                setting="maestroModelSelection"
                selection={maestroModel}
                value={modelValue(maestroModel, mixed("maestroModelSelection"))}
                defaultDescription={gt`Use the default model`}
              />
              <SettingsModelSelectionRow
                icon="square.on.square"
                label={gt`Model for threads Maestro launches`}
                disabled={!canWrite}
                environmentId={reference.environment.environmentId}
                environmentIds={targetEnvironmentIds}
                setting="maestroLaunchModelSelection"
                selection={launchModel}
                value={modelValue(launchModel, mixed("maestroLaunchModelSelection"))}
                defaultDescription={gt`Same as Maestro`}
              />
            </>
          )}
        </SettingsSection>
        <SettingsSection title={gt`Daily refresh`}>
          {reference === null || dailyRollover === null ? null : (
            <>
              <SettingsSwitchRow
                icon="clock"
                label={gt`Refresh daily`}
                subtitle={gt`Each day after a quiet half hour, KCode saves a checkpoint of Suite agent and Maestro chats and starts their next turn in a fresh session.`}
                value={mixedDailyRollover("enabled") ? null : dailyRollover.enabled}
                disabled={!canWrite}
                onValueChange={(enabled) =>
                  saveDailyRollover({
                    enabled,
                    ...(enabled && dailyRollover.timeZone === null
                      ? { timeZone: deviceTimeZone() }
                      : {}),
                  })
                }
              />
              {dailyRollover.enabled ? (
                <>
                  <View className="gap-2 px-4 py-3">
                    <Text className="text-sm text-foreground">{gt`Refresh time`}</Text>
                    <AppTextInput
                      accessibilityLabel={gt`Daily refresh time`}
                      className={clockFieldClassName}
                      value={rolloverTimeDraft ?? dailyRollover.time}
                      onChangeText={setRolloverTimeDraft}
                      onEndEditing={commitRolloverTime}
                      editable={canWrite}
                      keyboardType="numbers-and-punctuation"
                      autoCapitalize="none"
                      autoCorrect={false}
                      maxLength={5}
                      returnKeyType="done"
                    />
                  </View>
                  <View className="gap-2 px-4 py-3">
                    <Text className="text-sm text-foreground">{gt`Time zone`}</Text>
                    <AppTextInput
                      accessibilityLabel={gt`Daily refresh time zone`}
                      className="min-h-11 rounded-xl border-continuous bg-input px-3 text-base text-foreground"
                      value={rolloverTimeZoneDraft ?? dailyRollover.timeZone ?? ""}
                      placeholder={gt`System time zone`}
                      onChangeText={setRolloverTimeZoneDraft}
                      onEndEditing={commitRolloverTimeZone}
                      editable={canWrite}
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </View>
                  <SettingsModelSelectionRow
                    icon="text.bubble"
                    label={gt`Checkpoint model`}
                    disabled={!canWrite}
                    environmentId={reference.environment.environmentId}
                    environmentIds={targetEnvironmentIds}
                    setting="dailyRolloverModelSelection"
                    selection={dailyRollover.modelSelection}
                    value={
                      mixedDailyRollover("modelSelection")
                        ? gt`Mixed`
                        : dailyRollover.modelSelection === null
                          ? gt`Chat's own model`
                          : settingsModelSelectionLabel(config, dailyRollover.modelSelection, m)
                    }
                    defaultDescription={gt`Chat's own model`}
                    defaultTitle={gt`Chat's own model`}
                  />
                </>
              ) : null}
              <View className="gap-2 px-4 py-3">
                <Text className="text-sm text-foreground">{gt`Memory cleanup`}</Text>
                {dailyRollover.consolidation === "auto" ? (
                  <Text className="text-sm text-foreground-muted">{gt`Automatic`}</Text>
                ) : (
                  <View className={canWrite && dailyRollover.enabled ? undefined : "opacity-40"}>
                    <SegmentedControl
                      variant="card"
                      options={[
                        { value: "off" as const, label: gt`Off` },
                        { value: "shadow" as const, label: gt`Suggest only` },
                      ]}
                      selected={dailyRollover.consolidation}
                      onSelect={(consolidation) => {
                        if (canWrite && dailyRollover.enabled) saveDailyRollover({ consolidation });
                      }}
                    />
                  </View>
                )}
              </View>
              {memoriesEnvironmentId === null ? null : (
                <>
                  <View className="px-4 pb-3">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Run cleanup now`}
                      accessibilityState={{
                        disabled: !canRunConsolidationNow || !dailyRollover.enabled,
                      }}
                      disabled={!canRunConsolidationNow || !dailyRollover.enabled}
                      hitSlop={8}
                      className="self-start px-1 py-1 active:opacity-60 disabled:opacity-40"
                      onPress={() => void runConsolidationNowForMaestro()}
                    >
                      <Text className="text-sm text-primary-text">{gt`Run cleanup now`}</Text>
                    </Pressable>
                  </View>
                  <View className="gap-1 px-4 py-3">
                    <Text className="text-sm text-foreground">{gt`Suggestions`}</Text>
                    {consolidation.status === "ready" &&
                    runsWithProposals(consolidation.runs).length > 0
                      ? runsWithProposals(consolidation.runs).map((run, index) => (
                          <SuggestionRunRow
                            key={run.runId}
                            run={run}
                            separated={index > 0}
                            onOpen={() => openConsolidationRun(run)}
                          />
                        ))
                      : null}
                  </View>
                  <View className="gap-1 px-4 py-3">
                    <Text className="text-sm text-foreground">{gt`Journal`}</Text>
                    {consolidation.status === "ready"
                      ? consolidation.entries.map((entry, index) => (
                          <JournalEntryRow
                            key={entry.archiveId}
                            entry={entry}
                            separated={index > 0}
                            canErase={canEraseJournalEntry}
                            onErase={() => confirmEraseJournal(entry)}
                          />
                        ))
                      : null}
                  </View>
                </>
              )}
            </>
          )}
        </SettingsSection>
        <SettingsSection title={gt`Chat`}>
          <SettingsSwitchRow
            icon="brain"
            label={gt`Show thinking and tool calls`}
            subtitle={gt`Show Maestro's full thinking and tool calls. When off, Maestro chats show a short status while working and a summary when done.`}
            value={showTraces}
            disabled={!preferencesLoaded}
            onValueChange={setShowTraces}
          />
        </SettingsSection>
        <SettingsSection title={gt`Instructions`}>
          <MaestroInstructionsField
            key={`${mixedInstructions}:${instructions}`}
            value={instructions}
            mixed={mixedInstructions}
            disabled={!canWrite}
            onSave={(value) => void saveInstructions(value)}
          />
        </SettingsSection>
        <SettingsSection title={gt`Memories`}>
          {memoriesEnvironmentId === null ? (
            <SectionNotice
              title={gt`One environment at a time`}
              detail={gt`Select one environment to see its memories.`}
            />
          ) : memories.status === "loading" ? (
            <SectionNotice title={gt`Loading`} detail={gt`Loading memories…`} />
          ) : memories.status === "error" ? (
            <SectionNotice
              title={gt`Could not load`}
              detail={gt`I couldn't load Maestro's memories.`}
            />
          ) : memories.entries.length === 0 ? (
            <SectionNotice
              title={gt`No memories yet`}
              detail={gt`Maestro has no memories yet. It saves what it learns about your work as you chat.`}
            />
          ) : (
            memories.entries.map((entry, index) => (
              <MemoryRow
                key={entry.key}
                entry={entry}
                separated={index > 0}
                disabled={!canForgetMemory}
                onForget={() => confirmForget(entry)}
              />
            ))
          )}
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

function MaestroInstructionsField(props: {
  readonly value: string;
  readonly mixed: boolean;
  readonly disabled: boolean;
  readonly onSave: (value: string) => void;
}) {
  const gt = useGT();
  const [text, setText] = useState(props.mixed ? "" : props.value);
  const [edited, setEdited] = useState(false);
  const save = () => {
    const value = text.trim();
    if (edited && (props.mixed || value !== props.value)) props.onSave(value);
  };
  return (
    <View className="gap-2 px-4 py-3">
      <Text className="text-sm leading-normal text-foreground-muted">
        {gt`Added to every Maestro chat, like an AGENTS.md file. Leave empty to add nothing.`}
      </Text>
      <AppTextInput
        accessibilityLabel={gt`Maestro instructions`}
        value={text}
        onChangeText={(next) => {
          setText(next);
          setEdited(true);
        }}
        onEndEditing={save}
        editable={!props.disabled}
        multiline
        maxLength={MAESTRO_INSTRUCTIONS_MAX_LENGTH}
        placeholder={
          props.mixed
            ? gt`Mixed. Enter instructions for all selected environments.`
            : gt`Always launch threads in a worktree. Keep replies short.`
        }
        className="min-h-24 rounded-xl px-3 py-2 text-base text-foreground"
      />
      <Text textRole="caption" className="self-end text-foreground-muted">
        {gt`${{ count: text.length }} of ${{ max: MAESTRO_INSTRUCTIONS_MAX_LENGTH }} characters`}
      </Text>
    </View>
  );
}

function SectionNotice(props: { readonly title: string; readonly detail: string }) {
  return (
    <View className="gap-0.5 px-4 py-3">
      <Text className="text-base text-foreground">{props.title}</Text>
      <Text className="text-sm leading-normal text-foreground-muted">{props.detail}</Text>
    </View>
  );
}

function MemoryRow(props: {
  readonly entry: MaestroMemoryEntry;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onForget: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <View>
      {props.separated ? <View className="ml-4 h-px bg-border-subtle" /> : null}
      <View className="flex-row items-start gap-3 px-4 py-3">
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row items-center gap-2">
            <Text className="shrink font-kcode-medium text-base text-foreground" numberOfLines={1}>
              {props.entry.key}
            </Text>
            <Text textRole="caption" className="shrink-0 text-foreground-muted">
              {m(MEMORY_KIND_LABELS[props.entry.kind])}
            </Text>
          </View>
          <Text className="text-sm leading-normal text-foreground-muted">{props.entry.text}</Text>
          <Text textRole="caption" className="text-foreground-muted">
            {relativeTime(props.entry.updatedAt, undefined, m)}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Forget ${{ key: props.entry.key }}`}
          disabled={props.disabled}
          hitSlop={8}
          onPress={props.onForget}
          className="active:opacity-70 disabled:opacity-40"
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
        </Pressable>
      </View>
    </View>
  );
}

function SuggestionRunRow(props: {
  readonly run: MemoryConsolidationRunSummary;
  readonly separated: boolean;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  return (
    <View>
      {props.separated ? <View className="h-px bg-border-subtle" /> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${props.run.localDate} · ${props.run.state}`}
        className="gap-0.5 py-2 active:opacity-60"
        onPress={props.onOpen}
      >
        <Text className="text-base text-foreground">
          {props.run.localDate} · {props.run.state}
        </Text>
        <Text textRole="caption" className="text-foreground-muted">
          {relativeTime(props.run.createdAt, undefined, m)}
        </Text>
      </Pressable>
    </View>
  );
}

function JournalEntryRow(props: {
  readonly entry: MemoryArchiveEntry;
  readonly separated: boolean;
  readonly canErase: boolean;
  readonly onErase: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <View>
      {props.separated ? <View className="h-px bg-border-subtle" /> : null}
      <View className="gap-1 py-2">
        <Text className="text-base text-foreground" numberOfLines={1}>
          {props.entry.key}
        </Text>
        <Text className="text-sm leading-normal text-foreground-muted">{props.entry.reason}</Text>
        <Text className="text-sm leading-normal text-foreground-muted">{props.entry.text}</Text>
        <View className="flex-row items-center gap-2">
          <Text textRole="caption" className="min-w-0 flex-1 text-foreground-muted">
            {relativeTime(props.entry.archivedAt, undefined, m)}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Erase`}
            accessibilityState={{ disabled: !props.canErase }}
            disabled={!props.canErase}
            hitSlop={8}
            className="px-1 py-1 active:opacity-60"
            onPress={props.onErase}
          >
            <Text className="text-sm text-destructive">{gt`Erase`}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
