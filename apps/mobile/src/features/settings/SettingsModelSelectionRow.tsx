import { LegendList } from "@legendapp/list/react-native";
import { EnvironmentId, type ModelSelection, type ServerConfig } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ComponentProps } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import type { MessageResolver } from "../../i18n/messages";
import { buildModelOptions } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";

export type SettingsModelSelectionKey =
  | "suiteModelSelection"
  | "suiteLaunchModelSelection"
  | "maestroModelSelection"
  | "maestroLaunchModelSelection"
  | "dailyRolloverModelSelection";

export function settingsModelSelectionPatch(
  key: SettingsModelSelectionKey,
  value: ModelSelection | null,
) {
  switch (key) {
    case "suiteModelSelection":
      return { suiteModelSelection: value };
    case "suiteLaunchModelSelection":
      return { suiteLaunchModelSelection: value };
    case "maestroModelSelection":
      return { maestroModelSelection: value };
    case "maestroLaunchModelSelection":
      return { maestroLaunchModelSelection: value };
    case "dailyRolloverModelSelection":
      return { dailyRollover: { modelSelection: value } };
  }
}

export function settingsModelSelectionLabel(
  config: ServerConfig | null,
  selection: ModelSelection | null,
  resolve: MessageResolver,
): string {
  if (selection === null) return resolve(msg({ context: "default model" })`Default`);
  const model = config?.providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((candidate) => candidate.slug === selection.model);
  return model?.name ?? selection.model;
}

export function SettingsModelSelectionRow(props: {
  readonly icon: ComponentProps<typeof SettingsRow>["icon"];
  readonly label: string;
  readonly disabled?: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly setting: SettingsModelSelectionKey;
  readonly selection: ModelSelection | null;
  readonly value: string;
  readonly defaultDescription?: string;
  readonly defaultTitle?: string;
}) {
  const navigation = useNavigation();
  return (
    <SettingsRow
      icon={props.icon}
      label={props.label}
      value={props.value}
      disabled={props.disabled}
      onPress={() =>
        navigation.navigate("SettingsModelPicker", {
          environmentId: String(props.environmentId),
          environmentIds: props.environmentIds.map(String),
          setting: props.setting,
          selection: props.selection,
          title: props.label,
          defaultDescription: props.defaultDescription,
          defaultTitle: props.defaultTitle,
        })
      }
    />
  );
}

export function SettingsModelPickerRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: string;
  readonly environmentIds: ReadonlyArray<string>;
  readonly setting: SettingsModelSelectionKey;
  readonly selection: ModelSelection | null;
  readonly title: string;
  readonly defaultDescription?: string;
  readonly defaultTitle?: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const config = useEnvironmentServerConfig(environmentId);
  const models = buildModelOptions(config, route.params.selection, undefined, null);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "model setting update",
    reportFailure: false,
  });
  const current = route.params.selection;

  const choose = async (selection: ModelSelection | null) => {
    const patch = settingsModelSelectionPatch(route.params.setting, selection);
    const failures = await Promise.all(
      route.params.environmentIds.map(async (id) => {
        const result = await updateSettings({
          environmentId: EnvironmentId.make(id),
          input: { patch },
        });
        return result._tag === "Failure" ? id : null;
      }),
    );
    if (failures.some((id) => id !== null)) {
      Dialog.alert(gt`Could not save the model`, gt`Try again in a moment.`);
      return;
    }
    navigation.goBack();
  };

  const rows: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly subtitle: string;
    readonly selection: ModelSelection | null;
  }> = [
    {
      key: "__default__",
      title: route.params.defaultTitle ?? m(msg({ context: "default model" })`Default`),
      subtitle:
        route.params.defaultDescription ??
        m(msg({ context: "default model" })`Use the default model`),
      selection: null,
    },
    ...models.map((model) => ({
      key: model.key,
      title: model.label,
      subtitle: model.providerLabel,
      selection: {
        instanceId: model.selection.instanceId,
        model: model.selection.model,
      } satisfies ModelSelection,
    })),
  ];
  const selectedKey = current === null ? "__default__" : `${current.instanceId}:${current.model}`;

  return (
    <SettingsScreen title={route.params.title}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        keyExtractor={(row) => row.key}
        extraData={selectedKey}
        estimatedItemSize={64}
        recycleItems
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24 }}
        renderItem={({ item, index }) => (
          <SelectionRow
            title={item.title}
            subtitle={item.subtitle}
            selected={item.key === selectedKey}
            isFirst={index === 0}
            isLast={index === rows.length - 1}
            onPress={() => void choose(item.selection)}
          />
        )}
      />
    </SettingsScreen>
  );
}
