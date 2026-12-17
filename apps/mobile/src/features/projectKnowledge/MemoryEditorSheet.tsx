import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MaestroMemoryKind,
  ProjectId,
  ProjectMemoryEntry,
} from "@kcode/contracts";
import { T, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";

const MEMORY_KEY_MAX_LENGTH = 64;
const MEMORY_TEXT_MAX_LENGTH = 600;

const MEMORY_KIND_LABELS: Record<MaestroMemoryKind, string | Msg> = {
  preference: msg("Preference"),
  project: msg({ context: "memory kind, shared across the project" })`Project`,
  thread: msg({ context: "noun, a conversation thread" })`Thread`,
  fact: msg("Fact"),
};

const MEMORY_KINDS: ReadonlyArray<MaestroMemoryKind> = ["preference", "project", "thread", "fact"];

export function MemoryEditorSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly entry: ProjectMemoryEntry | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const writeMemory = useAtomCommand(projectKnowledgeCommands.writeProjectMemory, {
    reportFailure: false,
  });
  const editing = props.entry !== null;
  const [key, setKey] = useState("");
  const [text, setText] = useState(props.entry?.text ?? "");
  const [kind, setKind] = useState<MaestroMemoryKind>(props.entry?.kind ?? "fact");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (pending) return;
    const nextKey = editing ? props.entry.key : key.trim();
    const nextText = text.trim();
    if (nextKey.length === 0 || nextText.length === 0) {
      setError(gt`A memory needs a key and text.`);
      return;
    }
    setPending(true);
    setError(null);
    const result = await writeMemory({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        key: nextKey,
        text: nextText,
        kind: editing ? props.entry.kind : kind,
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      props.onSaved();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't save that memory.`,
    );
  };

  return (
    <Sheet
      title={editing ? gt`Edit memory` : gt`New memory`}
      onClose={props.onClose}
      dismissDisabled={pending}
    >
      <KeyboardSheetBody
        toolbar={
          <>
            <Button
              label={gt`Cancel`}
              tone="secondary"
              disabled={pending}
              onPress={props.onClose}
            />
            <View className="flex-1" />
            <Button
              label={gt`Save`}
              loading={pending}
              disabled={pending}
              onPress={() => void save()}
            />
          </>
        }
      >
        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerClassName="gap-4 pb-4"
        >
          <View className="gap-1.5">
            <Text className="px-1 text-xs text-foreground-muted">
              <T>Key</T>
            </Text>
            {editing ? (
              <Text className="px-1 text-base text-foreground">{props.entry.key}</Text>
            ) : (
              <TextInput
                accessibilityLabel={gt`Memory key`}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={MEMORY_KEY_MAX_LENGTH}
                value={key}
                onChangeText={setKey}
              />
            )}
          </View>
          <View className="gap-1.5">
            <Text className="px-1 text-xs text-foreground-muted">
              <T>Content</T>
            </Text>
            <TextInput
              accessibilityLabel={gt`Memory content`}
              className="min-h-32"
              maxLength={MEMORY_TEXT_MAX_LENGTH}
              multiline
              textAlignVertical="top"
              value={text}
              onChangeText={setText}
            />
          </View>
          {editing ? null : (
            <View className="gap-1.5">
              <Text className="px-1 text-xs text-foreground-muted">
                <T>Kind</T>
              </Text>
              <SegmentedControl
                options={MEMORY_KINDS.map((value) => ({
                  value,
                  label: m(MEMORY_KIND_LABELS[value]),
                }))}
                selected={kind}
                onSelect={setKind}
                size="compact"
              />
            </View>
          )}
          {error === null ? null : (
            <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
              {error}
            </Text>
          )}
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
