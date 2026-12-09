import {
  AuthOrchestrationOperateScope,
  MAESTRO_INSTRUCTIONS_MAX_LENGTH,
  type MaestroMemoryEntry,
  type MaestroMemoryKind,
  type MemoryArchiveEntry,
  type MemoryConsolidationRunSummary,
  type ModelSelection,
} from "@kcode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@kcode/contracts/settings";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import { createModelSelection, pickModelSelection } from "@kcode/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useClientSettings } from "../../hooks/useSettings";
import { suiteCommands } from "../../state/suites";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  MEMORY_RUN_STATE_LABELS,
  MemoryCleanupReviewDialog,
} from "../suites/MemoryCleanupReviewDialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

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

function clientTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

type MemoriesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<MaestroMemoryEntry> };

type CleanupRunsState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly runs: ReadonlyArray<MemoryConsolidationRunSummary> };

type JournalState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<MemoryArchiveEntry> };

export function MaestroSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const { target, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const showMaestroTraces = useClientSettings((current) => current.showMaestroTraces);
  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const presentation = resolveDefaultModelSettingsPresentation(
    { entries, providers, settings, projectId: null },
    m,
  );
  const defaultSelection = presentation.selection;
  const mixedModel = useScopedSettingsMixed(["maestroModelSelection"]);
  const mixedLaunchModel = useScopedSettingsMixed(["maestroLaunchModelSelection"]);
  const mixedInstructions = useScopedSettingsMixed(["maestroInstructions"]);
  const scopeKey = targets
    .map((candidate) => `${candidate.environmentId}:${candidate.projectId}`)
    .join(",");
  const instructionsEdited = useRef(false);
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);

  const maestroSelection = settings.maestroModelSelection ?? defaultSelection;
  const maestroActiveEntry = entries.find(
    (entry) => entry.instanceId === maestroSelection?.instanceId,
  );
  const maestroModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    maestroSelection?.instanceId,
    maestroSelection?.model,
  );
  const maestroEffortDisabledReason = maestroSelection
    ? modelDisabledReason(maestroSelection.instanceId, maestroSelection.model)
    : null;

  const launchSelection = settings.maestroLaunchModelSelection ?? maestroSelection;
  const launchActiveEntry = entries.find(
    (entry) => entry.instanceId === launchSelection?.instanceId,
  );
  const launchModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    launchSelection?.instanceId,
    launchSelection?.model,
  );

  const dailyRollover = settings.dailyRollover;
  const mixedDailyRollover = useScopedSettingsMixed(["dailyRollover"]);
  const rolloverCandidates = entries.filter((entry) => entry.enabled && entry.isAvailable);
  const rolloverFallbackEntry = rolloverCandidates[0] ?? null;
  const rolloverSelection = dailyRollover.modelSelection;
  const rolloverInstanceId =
    rolloverSelection?.instanceId ?? rolloverFallbackEntry?.instanceId ?? null;
  const rolloverModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    rolloverSelection?.instanceId,
    rolloverSelection?.model,
  );
  const rolloverFallbackModel =
    rolloverFallbackEntry === null
      ? ""
      : (rolloverModelOptions.get(rolloverFallbackEntry.instanceId)?.[0]?.slug ??
        rolloverFallbackEntry.models[0]?.slug ??
        "");
  const rolloverModel = rolloverSelection?.model ?? rolloverFallbackModel;
  const [rolloverTimeDraft, setRolloverTimeDraft] = useState<string | null>(null);
  const [rolloverTimeZoneDraft, setRolloverTimeZoneDraft] = useState<string | null>(null);
  const patchRollover = (patch: Partial<typeof dailyRollover>) =>
    updateSettings({ dailyRollover: { ...dailyRollover, ...patch } });

  const commitRolloverTime = () => {
    const draft = rolloverTimeDraft;
    setRolloverTimeDraft(null);
    if (draft === null || !isClockTime(draft) || draft === dailyRollover.time) return;
    patchRollover({ time: draft });
  };

  const commitRolloverTimeZone = () => {
    const draft = rolloverTimeZoneDraft;
    setRolloverTimeZoneDraft(null);
    if (draft === null) return;
    const value = draft.trim();
    const next = value === "" ? null : value;
    if (next === dailyRollover.timeZone) return;
    patchRollover({ timeZone: next });
  };

  const setRolloverModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Checkpoint model not saved`,
        description: reason,
      });
      return;
    }
    patchRollover({ modelSelection: value });
  };

  const setMaestroModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({ type: "error", title: gt`Maestro model not saved`, description: reason });
      return;
    }
    updateSettings({ maestroModelSelection: value });
  };

  const setLaunchModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({
        type: "error",
        title: gt`Launched thread model not saved`,
        description: reason,
      });
      return;
    }
    updateSettings({ maestroLaunchModelSelection: value });
  };

  const memoriesEnvironmentId = targets.length === 1 ? targets[0]!.environmentId : null;
  const canForgetMemory = useEnvironmentScope(memoriesEnvironmentId, AuthOrchestrationOperateScope);
  const listMemories = useAtomCommand(orchestrationEnvironment.listMaestroMemories, {
    reportFailure: false,
  });
  const forgetMemory = useAtomCommand(orchestrationEnvironment.forgetMaestroMemory, {
    reportFailure: false,
  });
  const [memories, setMemories] = useState<MemoriesState>({ status: "loading" });
  const [memoriesReloadNonce, setMemoriesReloadNonce] = useState(0);
  const [memoriesScope, setMemoriesScope] = useState(memoriesEnvironmentId);
  if (memoriesScope !== memoriesEnvironmentId) {
    setMemoriesScope(memoriesEnvironmentId);
    setMemories({ status: "loading" });
  }

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected environment's memories when the scope changes
  useEffect(() => {
    if (memoriesEnvironmentId === null) return;
    let cancelled = false;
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a reload after cleanup changes re-reads the memories
  }, [listMemories, memoriesEnvironmentId, memoriesReloadNonce]);

  const removeMemory = async (key: string) => {
    if (memoriesEnvironmentId === null) return;
    const result = await forgetMemory({ environmentId: memoriesEnvironmentId, input: { key } });
    if (result._tag === "Success") {
      setMemories((current) =>
        current.status === "ready"
          ? { status: "ready", entries: current.entries.filter((entry) => entry.key !== key) }
          : current,
      );
      return;
    }
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Couldn't forget that memory.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  const listCleanupRuns = useAtomCommand(suiteCommands.listMemoryConsolidationRuns, {
    reportFailure: false,
  });
  const listJournal = useAtomCommand(suiteCommands.listMemoryConsolidationJournal, {
    reportFailure: false,
  });
  const runCleanupNow = useAtomCommand(suiteCommands.runMemoryConsolidationNow, {
    reportFailure: false,
  });
  const eraseJournalEntry = useAtomCommand(suiteCommands.eraseMemoryConsolidationJournalEntry, {
    reportFailure: false,
  });
  const [cleanupRuns, setCleanupRuns] = useState<CleanupRunsState>({ status: "loading" });
  const [journal, setJournal] = useState<JournalState>({ status: "loading" });
  const [cleanupReloadNonce, setCleanupReloadNonce] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [eraseTarget, setEraseTarget] = useState<MemoryArchiveEntry | null>(null);
  const [erasing, setErasing] = useState(false);
  const [runningNow, setRunningNow] = useState(false);

  const reloadCleanup = () => setCleanupReloadNonce((nonce) => nonce + 1);
  const reloadMemories = () => setMemoriesReloadNonce((nonce) => nonce + 1);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads Maestro cleanup runs and journal entries when the selected environment changes
  useEffect(() => {
    if (memoriesEnvironmentId === null) return;
    let cancelled = false;
    const environmentId = memoriesEnvironmentId;
    void Promise.all([
      listCleanupRuns({ environmentId, input: { scope: { kind: "maestro" } } }),
      listJournal({ environmentId, input: { scope: { kind: "maestro" }, limit: 50 } }),
    ]).then(([runsResult, journalResult]) => {
      if (cancelled) return;
      setCleanupRuns(
        runsResult._tag === "Success"
          ? { status: "ready", runs: runsResult.value.runs }
          : { status: "error" },
      );
      setJournal(
        journalResult._tag === "Success"
          ? { status: "ready", entries: journalResult.value.entries }
          : { status: "error" },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a reload after a run or erase re-reads the runs and journal
  }, [cleanupReloadNonce, listCleanupRuns, listJournal, memoriesEnvironmentId]);

  const runCleanup = async () => {
    if (memoriesEnvironmentId === null) return;
    setRunningNow(true);
    const result = await runCleanupNow({
      environmentId: memoriesEnvironmentId,
      input: { scope: { kind: "maestro" } },
    });
    setRunningNow(false);
    if (result._tag === "Success") {
      reloadCleanup();
      reloadMemories();
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Couldn't run cleanup now.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const eraseEntry = async () => {
    if (eraseTarget === null || memoriesEnvironmentId === null) return;
    const archiveId = eraseTarget.archiveId;
    setErasing(true);
    const result = await eraseJournalEntry({
      environmentId: memoriesEnvironmentId,
      input: { archiveId },
    });
    setErasing(false);
    if (result._tag === "Success") {
      setEraseTarget(null);
      setJournal((current) =>
        current.status === "ready"
          ? {
              status: "ready",
              entries: current.entries.filter((entry) => entry.archiveId !== archiveId),
            }
          : current,
      );
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Couldn't erase that entry.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const suggestionRuns =
    cleanupRuns.status === "ready"
      ? cleanupRuns.runs.filter((run) => run.proposalCount > 0).slice(0, 10)
      : [];

  const modelRow = (
    <SettingsRow
      serverScoped
      settingKeys={["maestroModelSelection"]}
      mixed={mixedModel}
      id="maestro-model"
      title={gt`Maestro model`}
      description={gt`Model for new Maestro chats.`}
      resetAction={
        settings.maestroModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset Maestro model to default`}
            onClick={() => setMaestroModel(null)}
          />
        ) : null
      }
      control={
        maestroSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={maestroSelection.instanceId}
              model={maestroSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={maestroModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Maestro model`}
              {...(mixedModel
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : {})}
              getModelDisabledReason={modelDisabledReason}
              onOpenProviderSetup={(instanceId) => {
                if (representative)
                  void navigate({
                    to: "/settings/providers",
                    search: { environmentId: representative.environmentId, instanceId },
                  });
              }}
              onInstanceModelChange={(instanceId, model) =>
                setMaestroModel(
                  pickModelSelection(settings.maestroModelSelection, instanceId, model),
                )
              }
            />
            {!mixedModel && !maestroEffortDisabledReason && maestroActiveEntry ? (
              <TraitsPicker
                provider={maestroActiveEntry.driverKind}
                models={maestroActiveEntry.models}
                model={maestroSelection.model}
                modelOptions={maestroSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setMaestroModel(
                    createModelSelection(
                      maestroSelection.instanceId,
                      maestroSelection.model,
                      options,
                    ),
                  )
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            {mixedModel
              ? gt({ context: "values differ across targets" })`Mixed`
              : gt`No providers available`}
          </span>
        )
      }
    />
  );

  const launchModelRow = (
    <SettingsRow
      serverScoped
      settingKeys={["maestroLaunchModelSelection"]}
      mixed={mixedLaunchModel}
      id="maestro-launch-model"
      title={gt`Launched threads`}
      description={gt`Model for threads Maestro starts. Maestro can still pick another model for a thread.`}
      resetAction={
        settings.maestroLaunchModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset launched thread model to default`}
            onClick={() => setLaunchModel(null)}
          />
        ) : null
      }
      control={
        launchSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              activeInstanceId={launchSelection.instanceId}
              model={launchSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={launchModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Launched thread model`}
              {...(mixedLaunchModel
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : settings.maestroLaunchModelSelection === null
                  ? { triggerLabel: gt({ context: "inherit Maestro's model" })`Same as Maestro` }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) =>
                setLaunchModel(
                  pickModelSelection(settings.maestroLaunchModelSelection, instanceId, model),
                )
              }
            />
            {settings.maestroLaunchModelSelection !== null &&
            !mixedLaunchModel &&
            launchActiveEntry ? (
              <TraitsPicker
                provider={launchActiveEntry.driverKind}
                models={launchActiveEntry.models}
                model={launchSelection.model}
                modelOptions={launchSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setLaunchModel(
                    createModelSelection(
                      launchSelection.instanceId,
                      launchSelection.model,
                      options,
                    ),
                  )
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">{gt`No providers available`}</span>
        )
      }
    />
  );

  return (
    <SettingsPageContainer>
      <SettingsSection id="maestro-model-settings" title={gt`Model`}>
        {modelRow}
        {launchModelRow}
      </SettingsSection>

      <SettingsSection id="maestro-daily-refresh-settings" title={gt`Daily refresh`}>
        <SettingsRow
          serverScoped
          settingKeys={["dailyRollover"]}
          mixed={mixedDailyRollover}
          id="maestro-daily-refresh"
          title={gt`Refresh daily`}
          description={gt`Each day after a quiet half hour, KCode saves a checkpoint of Suite agent and Maestro chats and starts their next turn in a fresh session.`}
          control={
            <ScopedSwitch
              settingKeys={["dailyRollover"]}
              checked={dailyRollover.enabled}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) =>
                patchRollover({
                  enabled: Boolean(checked),
                  ...(checked && dailyRollover.timeZone === null
                    ? { timeZone: clientTimeZone() }
                    : {}),
                })
              }
              aria-label={gt`Daily refresh`}
            />
          }
        />
        {dailyRollover.enabled ? (
          <>
            <SettingsRow
              serverScoped
              settingKeys={["dailyRollover"]}
              mixed={mixedDailyRollover}
              id="maestro-daily-refresh-time"
              title={gt`Refresh time`}
              control={
                <Input
                  type="time"
                  className="w-28"
                  value={rolloverTimeDraft ?? dailyRollover.time}
                  disabled={!canWriteSettings}
                  aria-label={gt`Daily refresh time`}
                  onChange={(event) => setRolloverTimeDraft(event.currentTarget.value)}
                  onBlur={commitRolloverTime}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["dailyRollover"]}
              mixed={mixedDailyRollover}
              id="maestro-daily-refresh-time-zone"
              title={gt`Time zone`}
              control={
                <Input
                  className="w-full sm:w-72"
                  value={rolloverTimeZoneDraft ?? dailyRollover.timeZone ?? ""}
                  placeholder={gt`System time zone`}
                  disabled={!canWriteSettings}
                  spellCheck={false}
                  aria-label={gt`Daily refresh time zone`}
                  onChange={(event) => setRolloverTimeZoneDraft(event.currentTarget.value)}
                  onBlur={commitRolloverTimeZone}
                />
              }
            />
            <SettingsRow
              serverScoped
              settingKeys={["dailyRollover"]}
              mixed={mixedDailyRollover}
              id="maestro-daily-refresh-model"
              title={gt`Checkpoint model`}
              resetAction={
                rolloverSelection !== null ? (
                  <SettingResetButton
                    ariaLabel={gt`Reset checkpoint model to chat's own model`}
                    onClick={() => setRolloverModel(null)}
                  />
                ) : null
              }
              control={
                rolloverInstanceId === null || rolloverModel === "" ? (
                  <span className="text-sm text-muted-foreground">
                    {gt`No providers available`}
                  </span>
                ) : (
                  <ProviderModelPicker
                    environmentId={representative?.environmentId ?? null}
                    activeInstanceId={rolloverInstanceId}
                    model={rolloverModel}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={rolloverModelOptions}
                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                    triggerAriaLabel={gt`Checkpoint model`}
                    {...(rolloverSelection === null ? { triggerLabel: gt`Chat's own model` } : {})}
                    getModelDisabledReason={modelDisabledReason}
                    onInstanceModelChange={(instanceId, model) =>
                      setRolloverModel(pickModelSelection(rolloverSelection, instanceId, model))
                    }
                    onOpenProviderSetup={(instanceId) => {
                      if (representative)
                        void navigate({
                          to: "/settings/providers",
                          search: { environmentId: representative.environmentId, instanceId },
                        });
                    }}
                  />
                )
              }
            />
          </>
        ) : null}
        <SettingsRow
          serverScoped
          settingKeys={["dailyRollover"]}
          mixed={mixedDailyRollover}
          id="maestro-memory-cleanup"
          title={gt`Memory cleanup`}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {dailyRollover.consolidation === "auto" ? (
                <span className="text-sm text-muted-foreground">{gt`Automatic`}</span>
              ) : (
                <Select
                  disabled={!canWriteSettings || !dailyRollover.enabled}
                  value={dailyRollover.consolidation}
                  onValueChange={(value) => {
                    if (value === "off" || value === "shadow") {
                      patchRollover({ consolidation: value });
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-44" aria-label={gt`Memory cleanup`}>
                    <SelectValue>
                      {dailyRollover.consolidation === "off" ? gt`Off` : gt`Suggest only`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem hideIndicator value="off">
                      {gt`Off`}
                    </SelectItem>
                    <SelectItem hideIndicator value="shadow">
                      {gt`Suggest only`}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={
                  memoriesEnvironmentId === null ||
                  !canForgetMemory ||
                  runningNow ||
                  !dailyRollover.enabled
                }
                onClick={() => void runCleanup()}
              >
                {gt`Run cleanup now`}
              </Button>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection id="maestro-chat-settings" title={gt`Chat`}>
        <SettingsRow
          {...setting("maestro-show-traces")}
          description={gt`Show Maestro's full thinking and tool calls. When off, Maestro chats show a short status while working and a summary when done.`}
          resetAction={
            showMaestroTraces !== DEFAULT_CLIENT_SETTINGS.showMaestroTraces ? (
              <SettingResetButton
                ariaLabel={gt`Reset Maestro trace display to default`}
                onClick={() =>
                  updateSettings({
                    showMaestroTraces: DEFAULT_CLIENT_SETTINGS.showMaestroTraces,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={showMaestroTraces}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) => updateSettings({ showMaestroTraces: Boolean(checked) })}
              aria-label={gt`Show Maestro thinking and tool calls`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="maestro-instructions-settings" title={gt`Instructions`}>
        <SettingsRow
          serverScoped
          settingKeys={["maestroInstructions"]}
          mixed={mixedInstructions}
          id="maestro-instructions"
          title={gt`Standing instructions`}
          description={gt`Added to every Maestro chat, like an AGENTS.md file. Leave empty to add nothing.`}
          resetAction={
            settings.maestroInstructions !== "" ? (
              <SettingResetButton
                ariaLabel={gt`Reset Maestro instructions to default`}
                onClick={() => updateSettings({ maestroInstructions: "" })}
              />
            ) : null
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <Textarea
              key={`${scopeKey}:${mixedInstructions}:${settings.maestroInstructions}`}
              aria-label={gt`Maestro instructions`}
              maxLength={MAESTRO_INSTRUCTIONS_MAX_LENGTH}
              rows={6}
              onChange={() => {
                instructionsEdited.current = true;
              }}
              defaultValue={mixedInstructions ? "" : settings.maestroInstructions}
              placeholder={gt`Always launch threads in a worktree. Keep replies short.`}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (
                  instructionsEdited.current &&
                  (mixedInstructions || value !== settings.maestroInstructions)
                )
                  updateSettings({ maestroInstructions: value });
                instructionsEdited.current = false;
              }}
            />
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection id="maestro-memories" title={gt`Memories`}>
        {memoriesEnvironmentId === null ? (
          <SettingsRow
            title={gt`One environment at a time`}
            description={gt`Select one environment to see its memories.`}
          />
        ) : memories.status === "loading" ? (
          <SettingsRow title={gt`Loading`} description={gt`Loading memories…`} />
        ) : memories.status === "error" ? (
          <SettingsRow
            title={gt`Could not load`}
            description={gt`I couldn't load Maestro's memories.`}
          />
        ) : memories.entries.length === 0 ? (
          <SettingsRow
            title={gt`No memories yet`}
            description={gt`Maestro has no memories yet. It saves what it learns about your work as you chat.`}
          />
        ) : (
          memories.entries.map((entry) => (
            <SettingsRow
              key={entry.key}
              id={`maestro-memory-${entry.key}`}
              title={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate">{entry.key}</span>
                  <Badge size="sm" variant="outline">
                    {m(MEMORY_KIND_LABELS[entry.kind])}
                  </Badge>
                </span>
              }
              description={
                <span className="block whitespace-pre-wrap break-words">{entry.text}</span>
              }
              status={formatRelativeTimeLabel(entry.updatedAt, undefined, m)}
              control={
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Forget ${{ key: entry.key }}`}
                  disabled={!canForgetMemory}
                  onClick={() => void removeMemory(entry.key)}
                >
                  <Trash2Icon />
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection id="maestro-memory-suggestions" title={gt`Suggestions`}>
        {memoriesEnvironmentId === null ? (
          <SettingsRow
            title={gt`One environment at a time`}
            description={gt`Select one environment to see its memories.`}
          />
        ) : cleanupRuns.status === "loading" ? (
          <SettingsRow title={gt`Loading`} />
        ) : cleanupRuns.status === "error" ? (
          <SettingsRow title={gt`Could not load`} description={gt`I couldn't load cleanup runs.`} />
        ) : suggestionRuns.length === 0 ? (
          <SettingsRow
            title={gt`No suggestions yet`}
            description={gt`Cleanup proposals that need your OK will show here.`}
          />
        ) : (
          suggestionRuns.map((run) => (
            <SettingsRow
              key={run.runId}
              id={`maestro-cleanup-suggestion-${run.runId}`}
              title={run.localDate}
              description={gt`${{ applied: run.appliedCount }} applied · ${plural(
                { proposals: run.proposalCount },
                {
                  one: part`${{ proposals: run.proposalCount }} proposal`,
                  other: part`${{ proposals: run.proposalCount }} proposals`,
                },
              )} · ${{ dropped: run.droppedCount }} dropped`}
              status={m(MEMORY_RUN_STATE_LABELS[run.state])}
              control={
                <Button size="xs" variant="outline" onClick={() => setSelectedRunId(run.runId)}>
                  {gt`Review`}
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>

      <SettingsSection id="maestro-memory-journal" title={gt`Journal`}>
        {memoriesEnvironmentId === null ? (
          <SettingsRow
            title={gt`One environment at a time`}
            description={gt`Select one environment to see its memories.`}
          />
        ) : journal.status === "loading" ? (
          <SettingsRow title={gt`Loading`} />
        ) : journal.status === "error" ? (
          <SettingsRow title={gt`Could not load`} description={gt`I couldn't load the journal.`} />
        ) : journal.entries.length === 0 ? (
          <SettingsRow
            title={gt`No journal entries yet`}
            description={gt`Archived entries from cleanup runs will show here.`}
          />
        ) : (
          journal.entries.map((entry) => (
            <SettingsRow
              key={entry.archiveId}
              id={`maestro-journal-${entry.archiveId}`}
              title={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate">{entry.key}</span>
                  <Badge size="sm" variant="outline">
                    {m(MEMORY_KIND_LABELS[entry.kind])}
                  </Badge>
                </span>
              }
              description={
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="block whitespace-pre-wrap break-words">{entry.text}</span>
                  <span className="text-muted-foreground text-xs">{entry.reason}</span>
                </span>
              }
              status={formatRelativeTimeLabel(entry.archivedAt, undefined, m)}
              control={
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!canForgetMemory}
                  onClick={() => setEraseTarget(entry)}
                >
                  {gt`Erase`}
                </Button>
              }
            />
          ))
        )}
      </SettingsSection>

      {selectedRunId === null || memoriesEnvironmentId === null ? null : (
        <MemoryCleanupReviewDialog
          environmentId={memoriesEnvironmentId}
          runId={selectedRunId}
          onClose={() => setSelectedRunId(null)}
          onChanged={() => {
            reloadCleanup();
            reloadMemories();
          }}
        />
      )}

      <AlertDialog
        open={eraseTarget !== null}
        onOpenChange={(open) => {
          if (!open && !erasing) setEraseTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Erase this entry?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`This removes the archived text for good.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={erasing}
              render={<Button variant="outline" disabled={erasing} />}
            >
              {gt`Cancel`}
            </AlertDialogClose>
            <Button variant="destructive" disabled={erasing} onClick={() => void eraseEntry()}>
              {gt`Erase`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
