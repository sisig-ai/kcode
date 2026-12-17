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
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";

export function ArtifactEditorSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly mode: "create" | "edit";
  readonly initialName: string;
  readonly initialContent: string;
  readonly expectedRevision?: number;
  readonly existingNames?: ReadonlyArray<string>;
  readonly note?: string | null;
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
  const [name, setName] = useState(props.initialName);
  const [content, setContent] = useState(props.initialContent);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        ...(creating || props.expectedRevision === undefined
          ? {}
          : { expectedRevision: props.expectedRevision }),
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
    <FitSheet
      avoidsKeyboard
      header={
        <SheetHeader
          title={creating ? gt`New artifact` : gt`Edit artifact`}
          subtitle={creating ? undefined : props.initialName}
          onCancel={props.onClose}
          dismissDisabled={pending}
          confirm={{
            label: gt`Save`,
            onPress: () => void save(),
            disabled: pending,
            loading: pending,
          }}
        />
      }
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
      {props.note ? (
        <Text className="px-1 text-xs text-warning-foreground">{props.note}</Text>
      ) : null}
      {error === null ? null : (
        <View className="gap-2">
          <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
            {error}
          </Text>
          {props.onReload ? (
            <Button label={gt`Reload`} tone="secondary" size="compact" onPress={props.onReload} />
          ) : null}
        </View>
      )}
    </FitSheet>
  );
}
