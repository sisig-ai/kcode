import type { StaticScreenProps } from "@react-navigation/native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { EnvironmentId, SUITE_GOAL_MAX_LENGTH, SUITE_TITLE_MAX_LENGTH } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

export function NewSuiteSheet({ route }: StaticScreenProps<{ readonly environmentId: string }>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const createSuite = useAtomCommand(suiteCommands.createSuite, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmedTitle = title.trim();
  const canSubmit = trimmedTitle.length > 0 && !pending;

  const submit = async () => {
    if (!canSubmit) return;
    setPending(true);
    setError(null);
    const result = await createSuite({
      environmentId,
      input: { title: trimmedTitle, goal: goal.trim() },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not create the Suite`,
      );
      return;
    }
    navigation.dispatch(
      StackActions.replace("Suite", {
        environmentId: route.params.environmentId,
        suiteId: String(result.value.id),
      }),
    );
  };

  return (
    <FitSheet
      avoidsKeyboard
      header={
        <SheetHeader
          title={gt`New Suite`}
          onCancel={() => navigation.goBack()}
          dismissDisabled={pending}
          confirm={{
            label: gt`Create`,
            onPress: () => void submit(),
            disabled: !canSubmit,
            loading: pending,
          }}
        />
      }
    >
      <View className="gap-1.5">
        <Text className="px-1 text-xs text-foreground-muted">
          <T>Title</T>
        </Text>
        <TextInput
          accessibilityLabel={gt`Suite title`}
          autoFocus
          maxLength={SUITE_TITLE_MAX_LENGTH}
          value={title}
          onChangeText={setTitle}
        />
      </View>
      <View className="gap-1.5">
        <Text className="px-1 text-xs text-foreground-muted">
          <T>Goal</T>
        </Text>
        <TextInput
          accessibilityLabel={gt`Suite goal`}
          className="min-h-28"
          maxLength={SUITE_GOAL_MAX_LENGTH}
          multiline
          placeholder={gt`What should this Suite get done?`}
          textAlignVertical="top"
          value={goal}
          onChangeText={setGoal}
        />
      </View>
      <Text className="px-1 text-xs text-foreground-muted">
        <T>A Suite is a goal with its own agent, threads and shared artifacts.</T>
      </Text>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </FitSheet>
  );
}
