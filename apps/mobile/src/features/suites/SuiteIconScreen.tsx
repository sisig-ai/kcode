import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteIcon, SuiteId, type SuiteColor } from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppBar } from "../../components/ui/AppBar";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { suiteCommands, useSuite } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { suiteColorDotClassName, suiteColorTextClassName } from "./suiteColors";
import { knownSuiteIcon, SUITE_ICON_COMPONENTS, suiteIconLabel } from "./suiteIcons";

export function SuiteIconScreen({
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
        title={gt`Suite icon`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      {suite === null ? (
        <EmptyState title={gt`Suite not found`} detail={gt`It may have been deleted.`} />
      ) : (
        <SuiteIconGrid suite={suite} />
      )}
    </View>
  );
}

function SuiteIconGrid(props: { readonly suite: ScopedSuite }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { suite } = props;
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const current = knownSuiteIcon(suite.icon);

  const choose = async (icon: SuiteIcon | null) => {
    const result = await updateSuite({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, icon },
    });
    if (result._tag === "Success") {
      if (navigation.canGoBack()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not update the Suite`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  return (
    <ScreenScrollView contentContainerClassName="px-4 pt-3 pb-6">
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
        <IconOption
          accessibilityLabel={gt`Dot (default)`}
          color={suite.color}
          disabled={!canUpdate}
          selected={current === null}
          onPress={() => void choose(null)}
        />
        {SuiteIcon.literals.map((name) => (
          <IconOption
            key={name}
            accessibilityLabel={suiteIconLabel(name)}
            color={suite.color}
            disabled={!canUpdate}
            selected={current === name}
            onPress={() => void choose(name)}
          >
            <SuiteIconGlyph name={name} color={suite.color} size={20} />
          </IconOption>
        ))}
      </View>
    </ScreenScrollView>
  );
}

function SuiteIconGlyph(props: {
  readonly name: SuiteIcon;
  readonly color: SuiteColor;
  readonly size: number;
}) {
  const color = useResolveClassNames(suiteColorTextClassName(props.color)).color;
  const Icon = SUITE_ICON_COMPONENTS[props.name];
  return (
    <Icon color={typeof color === "string" ? color : undefined} size={props.size} strokeWidth={2} />
  );
}

function IconOption(props: {
  readonly accessibilityLabel: string;
  readonly color: SuiteColor;
  readonly disabled: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly children?: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      className={cn(
        "size-12 items-center justify-center rounded-xl border active:bg-subtle",
        props.selected ? "border-primary bg-subtle" : "border-border-subtle",
        props.disabled && "opacity-40",
      )}
      onPress={props.onPress}
    >
      {props.children ?? (
        <View className={cn("size-2.5 rounded-full", suiteColorDotClassName(props.color))} />
      )}
    </Pressable>
  );
}
