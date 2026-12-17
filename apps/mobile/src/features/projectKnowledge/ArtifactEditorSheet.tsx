import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type EnvironmentId,
  type ProjectArtifact,
  type ProjectId,
} from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Sheet } from "../../components/ui/Sheet";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { artifactDraftIsStale } from "./artifactDraft";

export function ArtifactEditorSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly mode: "create" | "edit";
  readonly initialName: string;
  readonly initialContent: string;
  readonly expectedRevision?: number;
  readonly loadedRevision?: number | null;
  readonly existingNames?: ReadonlyArray<string>;
  readonly onClose: () => void;
  readonly onSaved: (artifact: ProjectArtifact) => void;
  readonly onReload?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const writeArtifact = useAtomCommand(projectKnowledgeCommands.writeProjectArtifact, {
    reportFailure: false,
  });
  const creating = props.mode === "create";
  const [draftRevision] = useState<number | undefined>(props.expectedRevision);
  const [name, setName] = useState(props.initialName);
  const [content, setContent] = useState(props.initialContent);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = artifactDraftIsStale(draftRevision, props.loadedRevision);

  const save = async () => {
    if (pending) return;
    const trimmedName = name.trim();
    if (creating && trimmedName.length === 0) {
      setError(gt`Give the artifact a name.`);
      return;
    }
    if (creating && props.existingNames?.includes(trimmedName) === true) {
      setError(gt`An artifact with this name already exists.`);
      return;
    }
    setPending(true);
    setError(null);
    const artifactName = creating ? trimmedName : props.initialName;
    const result = await writeArtifact({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        name: artifactName,
        content,
        ...(creating || draftRevision === undefined ? {} : { expectedRevision: draftRevision }),
      },
    });
    setPending(false);
    if (result._tag === "Success") {
      props.onSaved(result.value);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`I couldn't save that artifact.`,
    );
  };

  return (
    <Sheet
      title={creating ? gt`New artifact` : gt`Edit artifact`}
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
          {creating ? (
            <View className="gap-1.5">
              <Text className="px-1 text-xs text-foreground-muted">
                <T>Name</T>
              </Text>
              <TextInput
                accessibilityLabel={gt`Artifact name`}
                placeholder={gt`Artifact name`}
                maxLength={SUITE_ARTIFACT_NAME_MAX_LENGTH}
                value={name}
                onChangeText={setName}
              />
            </View>
          ) : null}
          <View className="gap-1.5">
            <Text className="px-1 text-xs text-foreground-muted">
              <T>Content</T>
            </Text>
            <TextInput
              accessibilityLabel={gt`Artifact content`}
              className="min-h-56"
              placeholder={gt`Write in Markdown…`}
              maxLength={SUITE_ARTIFACT_CONTENT_MAX_LENGTH}
              multiline
              textAlignVertical="top"
              value={content}
              onChangeText={setContent}
            />
          </View>
          {stale ? (
            <Text className="px-1 text-xs text-warning-foreground">
              {gt`This artifact changed. Reload to see the new version.`}
            </Text>
          ) : null}
          {error === null ? null : (
            <View className="gap-2">
              <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
                {error}
              </Text>
              {props.onReload ? (
                <Button
                  label={gt`Reload`}
                  tone="secondary"
                  size="compact"
                  onPress={props.onReload}
                />
              ) : null}
            </View>
          )}
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
