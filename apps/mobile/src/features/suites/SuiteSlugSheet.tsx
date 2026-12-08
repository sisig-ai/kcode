import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { SUITE_SLUG_MAX_LENGTH } from "@kcode/contracts";
import { isValidSuiteSlug } from "@kcode/shared/suiteSlug";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

/** Renames a Suite's slug. A title edit never moves the slug; the old one stays an alias. */
export function SuiteSlugSheet({
  suite,
  onClose,
}: {
  readonly suite: ScopedSuite;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const [draft, setDraft] = useState(suite.slug);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = draft.trim();
  const valid = isValidSuiteSlug(trimmed);

  const save = async () => {
    if (!valid || busy) {
      setError(
        gt`Use lowercase letters and numbers joined by single hyphens, 1-48 characters. Maestro, suites, new and all are taken.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    const result = await updateSuite({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, slug: trimmed },
    });
    setBusy(false);
    if (result._tag === "Success") {
      onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't rename the slug.`,
    );
  };

  return (
    <Sheet title={gt`Rename slug`} onClose={onClose} dismissDisabled={busy}>
      <View className="flex-1 gap-4 px-5 pt-4">
        <Text className="text-sm text-foreground-muted">
          <T>
            Lowercase letters and numbers joined by single hyphens. Old slug keeps working as an
            alias.
          </T>
        </Text>
        <View className="gap-1.5">
          <Text className="text-xs text-foreground-muted">
            <T>Slug</T>
          </Text>
          <TextInput
            accessibilityLabel={gt`Suite slug`}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={SUITE_SLUG_MAX_LENGTH}
            value={draft}
            onChangeText={setDraft}
            onSubmitEditing={() => void save()}
          />
        </View>
        {error !== null ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        ) : null}
        <View className="flex-row justify-end gap-3">
          <Button label={gt`Cancel`} tone="secondary" disabled={busy} onPress={onClose} />
          <Button
            label={busy ? gt`Saving…` : gt`Save slug`}
            loading={busy}
            disabled={!valid}
            onPress={() => void save()}
          />
        </View>
      </View>
    </Sheet>
  );
}
