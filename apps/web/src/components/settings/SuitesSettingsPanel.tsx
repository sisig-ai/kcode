import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { visibleSuites, type ScopedSuite } from "@kcode/client-runtime/state/suites";
import { createModelSelection, pickModelSelection } from "@kcode/shared/model";
import type { ModelSelection } from "@kcode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@kcode/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { suiteCommands, useSuites } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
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

const suiteRoute = (suite: ScopedSuite) =>
  ({
    to: "/suites/$environmentId/$suiteId",
    params: { environmentId: suite.environmentId, suiteId: suite.id },
  }) as const;

function SuiteRow({ suite }: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const [pending, setPending] = useState(false);
  const archived = suite.archivedAt !== null;
  const openSuite = () => {
    void navigate(suiteRoute(suite));
  };
  const threadCount = gt`${plural(
    { count: suite.members.length },
    {
      one: part`${{ count: suite.members.length }} thread`,
      other: part`${{ count: suite.members.length }} threads`,
    },
  )}`;
  const artifactCount = gt`${plural(
    { count: suite.artifacts.length },
    {
      one: part`${{ count: suite.artifacts.length }} artifact`,
      other: part`${{ count: suite.artifacts.length }} artifacts`,
    },
  )}`;

  const setArchived = async (next: boolean) => {
    if (pending) return;
    setPending(true);
    const result = await updateSuite({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, archived: next },
    });
    setPending(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: next ? gt`Couldn't archive that Suite.` : gt`Couldn't unarchive that Suite.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <SettingsRow
      id={`suite-${suite.environmentId}-${suite.id}`}
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate">{suite.title}</span>
          {archived ? (
            <Badge size="sm" variant="outline">
              {gt`Archived`}
            </Badge>
          ) : null}
        </span>
      }
      description={
        suite.goal === "" && suite.slug === "" ? undefined : (
          <span className="flex min-w-0 flex-col gap-0.5">
            {suite.slug === "" ? null : (
              <code className="truncate font-mono text-2xs text-muted-foreground">
                {suite.slug}
              </code>
            )}
            {suite.goal === "" ? null : <span className="block truncate">{suite.goal}</span>}
          </span>
        )
      }
      status={gt`${{ threads: threadCount }} · ${{ artifacts: artifactCount }}`}
      control={
        <div className="flex shrink-0 items-center gap-2">
          <Button size="xs" variant="ghost" onClick={openSuite}>
            {gt`Open`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={!canUpdate || pending}
            onClick={() => void setArchived(!archived)}
          >
            {archived ? gt`Unarchive` : gt`Archive`}
          </Button>
        </div>
      }
    />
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
    if (result._tag === "Success") return;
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
        <Switch
          checked={enabled}
          disabled={!canWrite || pending}
          onCheckedChange={(checked) => void toggle(Boolean(checked))}
          aria-label={gt`Wiki for ${{ suite: suite.title }}`}
        />
      }
    />
  );
}

export function SuitesSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const { target, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const showArchivedSuites = useClientSettings((current) => current.showArchivedSuites);
  const showSettledSuiteThreads = useClientSettings((current) => current.showSettledSuiteThreads);
  const showSuiteTraces = useClientSettings((current) => current.showSuiteTraces);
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
  const mixedModel = useScopedSettingsMixed(["suiteModelSelection"]);
  const mixedLaunchModel = useScopedSettingsMixed(["suiteLaunchModelSelection"]);
  const modelDisabledReason = useScopedModelDisabledReason(settings, entries);

  const suiteSelection = settings.suiteModelSelection ?? defaultSelection;
  const suiteActiveEntry = entries.find((entry) => entry.instanceId === suiteSelection?.instanceId);
  const suiteModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    suiteSelection?.instanceId,
    suiteSelection?.model,
  );
  const suiteEffortDisabledReason = suiteSelection
    ? modelDisabledReason(suiteSelection.instanceId, suiteSelection.model)
    : null;

  const launchSelection = settings.suiteLaunchModelSelection ?? suiteSelection;
  const launchActiveEntry = entries.find(
    (entry) => entry.instanceId === launchSelection?.instanceId,
  );
  const launchModelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    launchSelection?.instanceId,
    launchSelection?.model,
  );

  const setSuiteModel = (value: ModelSelection | null) => {
    const reason = value ? modelDisabledReason(value.instanceId, value.model) : null;
    if (reason) {
      toastManager.add({ type: "error", title: gt`Suite model not saved`, description: reason });
      return;
    }
    updateSettings({ suiteModelSelection: value });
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
    updateSettings({ suiteLaunchModelSelection: value });
  };

  // Suites belong to a server, so the list follows the page's environment scope, like Maestro's memories.
  const listEnvironmentId = targets.length === 1 ? targets[0]!.environmentId : null;
  const suites = useSuites();
  const listedSuites =
    listEnvironmentId === null
      ? []
      : visibleSuites(
          suites.filter((suite) => suite.environmentId === listEnvironmentId),
          { showArchived: true },
        );

  const modelRow = (
    <SettingsRow
      {...setting("suites-model")}
      serverScoped
      settingKeys={["suiteModelSelection"]}
      mixed={mixedModel}
      description={gt`Default model and effort for new Suite agents.`}
      resetAction={
        settings.suiteModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset Suite agent model to default`}
            onClick={() => setSuiteModel(null)}
          />
        ) : null
      }
      control={
        suiteSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              disabled={!canWriteSettings}
              activeInstanceId={suiteSelection.instanceId}
              model={suiteSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={suiteModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Suite agent model`}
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
                setSuiteModel(pickModelSelection(settings.suiteModelSelection, instanceId, model))
              }
            />
            {!mixedModel && !suiteEffortDisabledReason && suiteActiveEntry ? (
              <TraitsPicker
                disabled={!canWriteSettings}
                provider={suiteActiveEntry.driverKind}
                models={suiteActiveEntry.models}
                model={suiteSelection.model}
                modelOptions={suiteSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setSuiteModel(
                    createModelSelection(suiteSelection.instanceId, suiteSelection.model, options),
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
      {...setting("suites-launch-model")}
      serverScoped
      settingKeys={["suiteLaunchModelSelection"]}
      mixed={mixedLaunchModel}
      description={gt`Model and effort for threads a Suite agent launches. A model named in the launch still wins.`}
      resetAction={
        settings.suiteLaunchModelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset thread model to default`}
            onClick={() => setLaunchModel(null)}
          />
        ) : null
      }
      control={
        launchSelection ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={representative?.environmentId ?? null}
              disabled={!canWriteSettings}
              activeInstanceId={launchSelection.instanceId}
              model={launchSelection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={launchModelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Thread model`}
              {...(mixedLaunchModel
                ? { triggerLabel: gt({ context: "values differ across targets" })`Mixed` }
                : settings.suiteLaunchModelSelection === null
                  ? {
                      triggerLabel: gt({
                        context: "inherit the Suite agent's model",
                      })`Same as the Suite agent`,
                    }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) =>
                setLaunchModel(
                  pickModelSelection(settings.suiteLaunchModelSelection, instanceId, model),
                )
              }
            />
            {settings.suiteLaunchModelSelection !== null &&
            !mixedLaunchModel &&
            launchActiveEntry ? (
              <TraitsPicker
                disabled={!canWriteSettings}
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
      <SettingsSection id="suites-model-settings" title={gt`Models`}>
        {modelRow}
        {launchModelRow}
      </SettingsSection>

      <SettingsSection id="suites-chat-settings" title={gt`Chat`}>
        <SettingsRow
          {...setting("suites-show-traces")}
          description={gt`Show Suite agents' full thinking and tool calls. When off, Suite chats show a short status while working and a summary when done.`}
          resetAction={
            showSuiteTraces !== DEFAULT_CLIENT_SETTINGS.showSuiteTraces ? (
              <SettingResetButton
                ariaLabel={gt`Reset Suite trace display to default`}
                onClick={() =>
                  updateSettings({ showSuiteTraces: DEFAULT_CLIENT_SETTINGS.showSuiteTraces })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={showSuiteTraces}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) => updateSettings({ showSuiteTraces: Boolean(checked) })}
              aria-label={gt`Show Suite thinking and tool calls`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="suites-sidebar-settings" title={gt`Sidebar`}>
        <SettingsRow
          {...setting("suites-show-archived")}
          description={gt`Also list archived Suites and their threads in the sidebar.`}
          resetAction={
            showArchivedSuites !== DEFAULT_CLIENT_SETTINGS.showArchivedSuites ? (
              <SettingResetButton
                ariaLabel={gt`Reset archived Suites to default`}
                onClick={() =>
                  updateSettings({
                    showArchivedSuites: DEFAULT_CLIENT_SETTINGS.showArchivedSuites,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={showArchivedSuites}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) =>
                updateSettings({ showArchivedSuites: Boolean(checked) })
              }
              aria-label={gt`Show archived suites`}
            />
          }
        />
        <SettingsRow
          {...setting("suites-show-settled-threads")}
          description={gt`Also list settled threads in a Suite's thread lists.`}
          resetAction={
            showSettledSuiteThreads !== DEFAULT_CLIENT_SETTINGS.showSettledSuiteThreads ? (
              <SettingResetButton
                ariaLabel={gt`Reset settled Suite threads to default`}
                onClick={() =>
                  updateSettings({
                    showSettledSuiteThreads: DEFAULT_CLIENT_SETTINGS.showSettledSuiteThreads,
                  })
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={showSettledSuiteThreads}
              disabled={!canWriteSettings}
              onCheckedChange={(checked) =>
                updateSettings({ showSettledSuiteThreads: Boolean(checked) })
              }
              aria-label={gt`Show settled threads in a suite`}
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="suites-wiki-settings" title={gt`Wiki`}>
        <SettingsRow
          title={gt`Compiled wiki`}
          description={gt`Off by default. KCode compiles a cited wiki from this Suite's memory, Artifacts and finished thread reports only when you ask, and nothing changes until you review it.`}
        />
        {listedSuites
          .filter((suite) => suite.wiki !== undefined)
          .map((suite) => (
            <SuiteWikiSettingsRow key={`${suite.environmentId}:${suite.id}`} suite={suite} />
          ))}
      </SettingsSection>

      <SettingsSection id="suites-list" title={setting("suites-list").title}>
        {listEnvironmentId === null ? (
          <SettingsRow
            title={gt`One environment at a time`}
            description={gt`Select one environment to see its Suites.`}
          />
        ) : listedSuites.length === 0 ? (
          <SettingsRow
            title={gt`No Suites yet`}
            description={gt`Create one with + in the sidebar.`}
          />
        ) : (
          listedSuites.map((suite) => (
            <SuiteRow key={`${suite.environmentId}:${suite.id}`} suite={suite} />
          ))
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
