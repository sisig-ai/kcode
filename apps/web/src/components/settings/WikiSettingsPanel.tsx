import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { visibleSuites, type ScopedSuite } from "@kcode/client-runtime/state/suites";
import { WIKI_SETTINGS_LIMITS, type ModelSelection } from "@kcode/contracts";
import { pickModelSelection } from "@kcode/shared/model";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { suiteCommands, useSuites } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const BATCH_PRESETS = [12_000, WIKI_SETTINGS_LIMITS.extractBatchMaxChars.default, 48_000] as const;

function BoundedNumberInput({
  value,
  min,
  max,
  disabled,
  ariaLabel,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  ariaLabel: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value));
  const [stored, setStored] = useState(value);
  if (stored !== value) {
    setStored(value);
    setDraft(String(value));
  }
  const commit = () => {
    const parsed = Number.parseInt(draft, 10);
    const next = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <Input
      size="sm"
      type="number"
      min={min}
      max={max}
      disabled={disabled}
      className="w-full sm:w-24"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") commit();
        if (event.key === "Escape" && draft !== String(value)) {
          event.preventDefault();
          event.stopPropagation();
          setDraft(String(value));
        }
      }}
      aria-label={ariaLabel}
    />
  );
}

function WikiInstructionsTextarea({
  value,
  maxLength,
  disabled,
  onCommit,
}: {
  value: string;
  maxLength: number;
  disabled?: boolean;
  onCommit: (value: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(value);
  const [stored, setStored] = useState(value);
  if (stored !== value) {
    setStored(value);
    setDraft(value);
  }
  const edited = useRef(false);
  return (
    <div className="mt-3 max-w-2xl pb-3.5">
      <Textarea
        aria-label={gt`Custom synthesis instructions`}
        maxLength={maxLength}
        rows={6}
        disabled={disabled}
        value={draft}
        onChange={(event) => {
          edited.current = true;
          setDraft(event.target.value);
        }}
        onBlur={() => {
          if (edited.current && draft !== value) onCommit(draft);
          edited.current = false;
        }}
      />
      <p className="pt-1.5 text-xs text-muted-foreground tabular-nums">
        {gt`${{ count: draft.length }} / ${{ maxLength }}`}
      </p>
    </div>
  );
}

function SuiteWikiSettingsRow({ suite }: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const setEnabled = useAtomCommand(suiteCommands.wikiSetEnabled, { reportFailure: false });
  const canWrite = useAtomValue(suiteCommands.wikiSetEnabled.permissionAtom(suite.environmentId));
  const [pending, setPending] = useState(false);
  const enabled = suite.wiki?.enabled === true;
  const pageCount = suite.wiki?.pageCount ?? 0;

  const toggle = async (next: boolean) => {
    if (pending) return;
    setPending(true);
    const result = await setEnabled({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, enabled: next },
    });
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: next ? gt`Couldn't turn on the wiki.` : gt`Couldn't turn off the wiki.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <SettingsRow
      id={`suite-wiki-${suite.environmentId}-${suite.id}`}
      title={suite.title}
      description={
        enabled
          ? gt`On · ${{ pages: pageCount }} pages. Turning it off keeps them.`
          : gt`Off. Nothing is compiled until you ask.`
      }
      control={
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="xs"
            variant="ghost"
            render={
              <Link
                to="/suites/$environmentId/$suiteId/wiki"
                params={{ environmentId: suite.environmentId, suiteId: suite.id }}
              />
            }
          >
            {gt`Open wiki`}
          </Button>
          <Switch
            checked={enabled}
            disabled={!canWrite || pending}
            onCheckedChange={(checked) => void toggle(Boolean(checked))}
            aria-label={gt`Wiki for ${{ suite: suite.title }}`}
          />
        </div>
      }
    />
  );
}

export function WikiSettingsPanel() {
  const gt = useGT();
  const locale = useLocale();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { target, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const mixedWiki = useScopedSettingsMixed(["wiki"]);
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();

  const wiki = settings.wiki;
  const patchWiki = (patch: Partial<typeof wiki>) =>
    updateSettings({ wiki: { ...wiki, ...patch } });

  const savedCustomSelection: ModelSelection | null =
    wiki.synthesisModel.mode === "custom" ? wiki.synthesisModel.modelSelection : null;
  const [customPending, setCustomPending] = useState(false);
  const isCustom = wiki.synthesisModel.mode === "custom" || customPending;

  const representative = target
    ? environments.find((environment) => environment.environmentId === target.environmentId)
    : undefined;
  const providers =
    (representative?.serverConfig
      ? providersByEnvironment.get(representative.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const savedEntry = savedCustomSelection
    ? entries.find((entry) => entry.instanceId === savedCustomSelection.instanceId)
    : undefined;
  const customProviderOff =
    savedCustomSelection !== null &&
    (savedEntry === undefined || !savedEntry.enabled || !savedEntry.isAvailable);
  const fallbackEntry =
    entries.find((entry) => entry.enabled && entry.isAvailable) ?? entries[0] ?? null;
  const activeInstanceId = savedCustomSelection?.instanceId ?? fallbackEntry?.instanceId ?? null;
  const wikiModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    savedCustomSelection?.instanceId ?? activeInstanceId,
    savedCustomSelection?.model ?? null,
  );
  const fallbackModel =
    activeInstanceId === null
      ? ""
      : (wikiModelOptions.get(activeInstanceId)?.[0]?.slug ?? fallbackEntry?.models[0]?.slug ?? "");
  const activeModel = savedCustomSelection?.model ?? fallbackModel;

  const chooseChatModel = () => {
    setCustomPending(false);
    if (wiki.synthesisModel.mode !== "chat") patchWiki({ synthesisModel: { mode: "chat" } });
  };
  const chooseCustomModel = () => {
    setCustomPending(true);
  };
  const setCustomModel = (instanceId: ModelSelection["instanceId"], model: string) => {
    patchWiki({
      synthesisModel: {
        mode: "custom",
        modelSelection: pickModelSelection(savedCustomSelection, instanceId, model),
      },
    });
  };

  const timeoutLimits = WIKI_SETTINGS_LIMITS.callTimeoutSeconds;
  const dailyCapLimits = WIKI_SETTINGS_LIMITS.unattendedDailyCallCap;
  const revisedLimits = WIKI_SETTINGS_LIMITS.unattendedMaxRevisedPages;
  const createdLimits = WIKI_SETTINGS_LIMITS.unattendedMaxCreatedPages;

  const batchLabel = (value: number) => {
    const count = new Intl.NumberFormat(locale).format(value);
    if (value === BATCH_PRESETS[0]) return gt`Small (${{ count }} characters)`;
    if (value === BATCH_PRESETS[1]) return gt`Balanced (${{ count }} characters)`;
    if (value === BATCH_PRESETS[2]) return gt`Large (${{ count }} characters)`;
    return gt`Custom (${{ count }} characters)`;
  };
  const batchIsPreset = (BATCH_PRESETS as ReadonlyArray<number>).includes(
    wiki.extractBatchMaxChars,
  );

  const listEnvironmentId = targets.length === 1 ? targets[0]!.environmentId : null;
  const suites = useSuites();
  const listedSuites =
    listEnvironmentId === null
      ? []
      : visibleSuites(
          suites.filter((suite) => suite.environmentId === listEnvironmentId),
          { showArchived: true },
        );
  const wikiSuites = listedSuites.filter((suite) => suite.wiki !== undefined);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="wiki-synthesis-model"
        title={gt`Synthesis model`}
        description={gt`KCode never switches to another model on its own. If this model is unavailable, the build stops and tells you.`}
      >
        <SettingsRow
          {...setting("wiki-model")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          description={gt`Model KCode uses to build and update Suite wikis.`}
          resetAction={
            wiki.synthesisModel.mode !== "chat" ? (
              <SettingResetButton
                ariaLabel={gt`Reset wiki model to default`}
                onClick={chooseChatModel}
              />
            ) : null
          }
          control={
            <ToggleGroup
              aria-label={gt`Model for wiki builds`}
              variant="segmented"
              value={[isCustom ? "custom" : "chat"]}
              onValueChange={(next) => {
                if (next[0] === "custom") chooseCustomModel();
                else if (next[0] === "chat") chooseChatModel();
              }}
            >
              <Toggle value="chat" disabled={!canWriteSettings}>
                {gt`Use each Suite chat's model`}
              </Toggle>
              <Toggle value="custom" disabled={!canWriteSettings}>
                {gt`Custom model`}
              </Toggle>
            </ToggleGroup>
          }
        />
        {isCustom ? (
          <SettingsRow
            serverScoped
            settingKeys={["wiki"]}
            mixed={mixedWiki}
            id="wiki-custom-model"
            title={gt`Custom model`}
            status={
              customProviderOff
                ? gt`This model's provider is off. Wiki builds fail until you pick another model.`
                : undefined
            }
            control={
              activeInstanceId === null || (activeModel === "" && savedCustomSelection === null) ? (
                <span className="text-sm text-muted-foreground">{gt`No providers available`}</span>
              ) : (
                <ProviderModelPicker
                  environmentId={representative?.environmentId ?? null}
                  disabled={!canWriteSettings}
                  activeInstanceId={activeInstanceId}
                  model={activeModel}
                  lockedProvider={null}
                  instanceEntries={entries}
                  modelOptionsByInstance={wikiModelOptions}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel={gt`Wiki synthesis model`}
                  {...(mixedWiki
                    ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                    : savedCustomSelection === null
                      ? { triggerLabel: gt`Choose a model` }
                      : {})}
                  onOpenProviderSetup={(instanceId) => {
                    if (representative)
                      void navigate({
                        to: "/settings/providers",
                        search: { environmentId: representative.environmentId, instanceId },
                      });
                  }}
                  onInstanceModelChange={(instanceId, model) => setCustomModel(instanceId, model)}
                />
              )
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection id="wiki-performance" title={gt`Performance and batching`}>
        <SettingsRow
          {...setting("wiki-timeout")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          description={gt`How long one model call may run, from ${{ min: timeoutLimits.min }} to ${{ max: timeoutLimits.max }} seconds.`}
          resetAction={
            wiki.callTimeoutSeconds !== timeoutLimits.default ? (
              <SettingResetButton
                ariaLabel={gt`Reset model call timeout to default`}
                onClick={() => patchWiki({ callTimeoutSeconds: timeoutLimits.default })}
              />
            ) : null
          }
          control={
            <BoundedNumberInput
              value={wiki.callTimeoutSeconds}
              min={timeoutLimits.min}
              max={timeoutLimits.max}
              disabled={!canWriteSettings}
              ariaLabel={gt`Model call timeout`}
              onCommit={(callTimeoutSeconds) => patchWiki({ callTimeoutSeconds })}
            />
          }
        />
        <SettingsRow
          {...setting("wiki-batch-size")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          description={gt`Smaller batches mean more, shorter model calls. Larger batches mean fewer, longer calls.`}
          resetAction={
            wiki.extractBatchMaxChars !== WIKI_SETTINGS_LIMITS.extractBatchMaxChars.default ? (
              <SettingResetButton
                ariaLabel={gt`Reset extract batch size to default`}
                onClick={() =>
                  patchWiki({
                    extractBatchMaxChars: WIKI_SETTINGS_LIMITS.extractBatchMaxChars.default,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              disabled={!canWriteSettings}
              value={String(wiki.extractBatchMaxChars)}
              onValueChange={(value) => {
                if (value === null) return;
                const extractBatchMaxChars = Number.parseInt(value, 10);
                if (Number.isFinite(extractBatchMaxChars)) patchWiki({ extractBatchMaxChars });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-64"
                aria-label={gt`Extract batch size`}
              >
                <SelectValue>{batchLabel(wiki.extractBatchMaxChars)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {BATCH_PRESETS.map((preset) => (
                  <SelectItem key={preset} hideIndicator value={String(preset)}>
                    {batchLabel(preset)}
                  </SelectItem>
                ))}
                {batchIsPreset ? null : (
                  <SelectItem hideIndicator value={String(wiki.extractBatchMaxChars)}>
                    {batchLabel(wiki.extractBatchMaxChars)}
                  </SelectItem>
                )}
              </SelectPopup>
            </Select>
          }
        />
      </SettingsSection>

      <SettingsSection id="wiki-style-guidance" title={gt`Style guidance`}>
        <SettingsRow
          {...setting("wiki-custom-instructions")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          description={gt`Optional style and focus guidance added to wiki prompts. Verbatim citations and your owner entries always apply.`}
          resetAction={
            wiki.customInstructions !== "" ? (
              <SettingResetButton
                ariaLabel={gt`Reset custom synthesis instructions to default`}
                onClick={() => patchWiki({ customInstructions: "" })}
              />
            ) : null
          }
        >
          <WikiInstructionsTextarea
            value={mixedWiki ? "" : wiki.customInstructions}
            maxLength={WIKI_SETTINGS_LIMITS.customInstructionsMaxChars}
            disabled={!canWriteSettings}
            onCommit={(customInstructions) => patchWiki({ customInstructions })}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        id="wiki-defaults-limits"
        title={gt`Defaults and unattended limits`}
        description={gt`These limits apply only to scheduled, unattended runs. Manual builds you trigger yourself have no limit.`}
      >
        <SettingsRow
          {...setting("wiki-enable-new-suites")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          description={gt`Existing Suites keep their own setting.`}
          resetAction={
            wiki.enableForNewSuites ? (
              <SettingResetButton
                ariaLabel={gt`Reset new Suites wiki default to default`}
                onClick={() => patchWiki({ enableForNewSuites: false })}
              />
            ) : null
          }
          control={
            <ScopedSwitch
              settingKeys={["wiki"]}
              checked={wiki.enableForNewSuites}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) => patchWiki({ enableForNewSuites: Boolean(checked) })}
              aria-label={gt`Turn on the wiki for new Suites`}
            />
          }
        />
        <SettingsRow
          {...setting("wiki-daily-call-cap")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          resetAction={
            wiki.unattendedDailyCallCap !== dailyCapLimits.default ? (
              <SettingResetButton
                ariaLabel={gt`Reset unattended daily call cap to default`}
                onClick={() => patchWiki({ unattendedDailyCallCap: dailyCapLimits.default })}
              />
            ) : null
          }
          control={
            <BoundedNumberInput
              value={wiki.unattendedDailyCallCap}
              min={dailyCapLimits.min}
              max={dailyCapLimits.max}
              disabled={!canWriteSettings}
              ariaLabel={gt`Unattended daily call cap`}
              onCommit={(unattendedDailyCallCap) => patchWiki({ unattendedDailyCallCap })}
            />
          }
        />
        <SettingsRow
          {...setting("wiki-revised-pages")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          resetAction={
            wiki.unattendedMaxRevisedPages !== revisedLimits.default ? (
              <SettingResetButton
                ariaLabel={gt`Reset unattended revised pages per run to default`}
                onClick={() => patchWiki({ unattendedMaxRevisedPages: revisedLimits.default })}
              />
            ) : null
          }
          control={
            <BoundedNumberInput
              value={wiki.unattendedMaxRevisedPages}
              min={revisedLimits.min}
              max={revisedLimits.max}
              disabled={!canWriteSettings}
              ariaLabel={gt`Unattended revised pages per run`}
              onCommit={(unattendedMaxRevisedPages) => patchWiki({ unattendedMaxRevisedPages })}
            />
          }
        />
        <SettingsRow
          {...setting("wiki-created-pages")}
          serverScoped
          settingKeys={["wiki"]}
          mixed={mixedWiki}
          resetAction={
            wiki.unattendedMaxCreatedPages !== createdLimits.default ? (
              <SettingResetButton
                ariaLabel={gt`Reset unattended new pages per run to default`}
                onClick={() => patchWiki({ unattendedMaxCreatedPages: createdLimits.default })}
              />
            ) : null
          }
          control={
            <BoundedNumberInput
              value={wiki.unattendedMaxCreatedPages}
              min={createdLimits.min}
              max={createdLimits.max}
              disabled={!canWriteSettings}
              ariaLabel={gt`Unattended new pages per run`}
              onCommit={(unattendedMaxCreatedPages) => patchWiki({ unattendedMaxCreatedPages })}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="wiki-suites" title={gt`Suites`}>
        <SettingsRow
          title={gt`Compiled wiki`}
          description={gt`KCode compiles a cited wiki from a Suite's memory, Artifacts and finished thread reports only when you ask, and nothing changes until you review it.`}
        />
        {listEnvironmentId === null ? (
          <SettingsRow
            title={gt`One environment at a time`}
            description={gt`Select one environment to see its Suites.`}
          />
        ) : wikiSuites.length === 0 ? (
          <SettingsRow
            title={gt`No Suites yet`}
            description={gt`Create one with + in the sidebar.`}
          />
        ) : (
          wikiSuites.map((suite) => (
            <SuiteWikiSettingsRow key={`${suite.environmentId}:${suite.id}`} suite={suite} />
          ))
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
