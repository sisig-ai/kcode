import { AuthSettingsWriteScope } from "@kcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentsWithScope } from "../../state/session";
import { useEnvironmentServerConfig } from "../../state/entities";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  SettingsModelSelectionRow,
  settingsModelSelectionLabel,
} from "./SettingsModelSelectionRow";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useSuitePreferences } from "../suites/use-suite-preferences";

export function SettingsSuitesRouteScreen() {
  const gt = useGT();
  const m = useMessages();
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
  const suiteModel = reference?.settings.suiteModelSelection ?? null;
  const launchModel = reference?.settings.suiteLaunchModelSelection ?? null;
  const mixed = (key: "suiteModelSelection" | "suiteLaunchModelSelection") =>
    reference !== null &&
    targets.some((target) => target.settings[key] !== reference.settings[key]);
  const {
    loaded,
    showArchived,
    showSettled,
    showTraces,
    setShowArchived,
    setShowSettled,
    setShowTraces,
  } = useSuitePreferences();
  const valueFor = (selection: typeof suiteModel, isMixed: boolean) =>
    isMixed
      ? gt({ context: "values differ across environments" })`Mixed`
      : settingsModelSelectionLabel(config, selection, m);

  if (targets.length === 0) {
    return (
      <SettingsScreen title={gt`Suites`} menus={[environmentMenu]}>
        <Text className="px-5 pt-4 text-base text-foreground-muted">
          {projectSelected
            ? gt`Select an environment to change Suite settings.`
            : gt`Use the filter above to select a connected environment.`}
        </Text>
      </SettingsScreen>
    );
  }

  return (
    <SettingsScreen title={gt`Suites`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Models`}
          footer={
            projectSelected
              ? gt`Suite models belong to the whole environment. Clear the project filter to change them.`
              : gt`A model named when a thread is launched still wins.`
          }
        >
          {reference === null ? null : (
            <>
              <SettingsModelSelectionRow
                icon="text.bubble"
                label={gt`Suite agent model`}
                disabled={!canWrite}
                environmentId={reference.environment.environmentId}
                environmentIds={targetEnvironmentIds}
                setting="suiteModelSelection"
                selection={suiteModel}
                value={valueFor(suiteModel, mixed("suiteModelSelection"))}
                defaultDescription={gt`Use the Suite default`}
              />
              <SettingsModelSelectionRow
                icon="square.on.square"
                label={gt`Model for launched threads`}
                disabled={!canWrite}
                environmentId={reference.environment.environmentId}
                environmentIds={targetEnvironmentIds}
                setting="suiteLaunchModelSelection"
                selection={launchModel}
                value={valueFor(launchModel, mixed("suiteLaunchModelSelection"))}
                defaultDescription={gt`Use the Suite default`}
              />
            </>
          )}
        </SettingsSection>
        <SettingsSection title={gt`Chat`}>
          <SettingsSwitchRow
            icon="brain"
            label={gt`Show thinking and tool calls`}
            subtitle={gt`Show Suite agents' full thinking and tool calls. When off, Suite chats show a short status while working and a summary when done.`}
            value={showTraces}
            disabled={!loaded}
            onValueChange={setShowTraces}
          />
        </SettingsSection>
        <SettingsSection title={gt`Home`}>
          <SettingsSwitchRow
            icon="archivebox"
            label={gt`Show archived suites`}
            subtitle={gt`Also list archived Suites in the Suites section.`}
            value={showArchived}
            disabled={!loaded}
            onValueChange={setShowArchived}
          />
          <SettingsSwitchRow
            icon="checkmark.circle"
            label={gt`Show settled threads in a suite`}
            subtitle={gt`Also list settled threads in a Suite's thread list.`}
            value={showSettled}
            disabled={!loaded}
            onValueChange={setShowSettled}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
