import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteId, type ModelSelection } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { buildModelOptions } from "../../lib/modelOptions";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  suiteBackgroundModelOptions,
  suiteBackgroundModelSelection,
} from "./suiteBackgroundModelOptions";

export function SuiteBackgroundModelPickerScreen({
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
        title={gt`Background model`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteBackgroundModelPicker suite={suite} />
      )}
    </View>
  );
}

function SuiteBackgroundModelPicker(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const environmentId = suite.environmentId;
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(environmentId));
  const canEdit = canUpdate && suite.autonomy.enabled;
  const config = useEnvironmentServerConfig(environmentId);
  const chat = useQuietThreadShell(scopeThreadRef(environmentId, suite.coordinatorThreadId));
  const chatInstanceId = chat?.providerInstanceId ?? null;
  const current = suite.autonomy.backgroundModelSelection;
  const models =
    chatInstanceId === null
      ? []
      : suiteBackgroundModelOptions(
          buildModelOptions(config, current, chatInstanceId, null),
          chatInstanceId,
        );

  const rows: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly subtitle?: string;
    readonly selection: ModelSelection | null;
  }> = [
    { key: "__default__", title: gt`Suite chat's model`, selection: null },
    ...models.map((model) => ({
      key: model.key,
      title: model.label,
      subtitle: model.providerLabel,
      selection: suiteBackgroundModelSelection(model),
    })),
  ];
  const selectedKey = current === null ? "__default__" : `${current.instanceId}:${current.model}`;

  const choose = async (selection: ModelSelection | null) => {
    const result = await updateSuite({
      environmentId,
      input: {
        suiteId: suite.id,
        autonomy: { backgroundModelSelection: selection },
      },
    });
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not save background work`,
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
      );
      return;
    }
    navigation.goBack();
  };

  return (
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
          disabled={!canEdit}
          isFirst={index === 0}
          isLast={index === rows.length - 1}
          onPress={() => void choose(item.selection)}
        />
      )}
    />
  );
}
