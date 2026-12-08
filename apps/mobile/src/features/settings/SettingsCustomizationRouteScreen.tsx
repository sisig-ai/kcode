import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT } from "gt-react-native";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  AuthOrchestrationOperateScope,
  resolveEnvironmentMachineKind,
  type AgentInstructionsUpdateInput,
  type EnvironmentId,
  type GlobalSkill,
} from "@kcode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useState } from "react";
import { Pressable, TextInput as RNTextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { readEnvironmentScope } from "../../state/session";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deriveSkillSlug,
  draftFromSkill,
  emptySkillDraft,
  skillCreateInput,
  skillDraftProblem,
  skillUpdateInput,
  type SkillDraftProblem,
  type SkillEditorDraft,
} from "./customization-skill-editor-state";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";

type CustomizationRoutes = {
  SettingsCustomizationSkillEditor: {
    readonly environmentId: EnvironmentId;
    readonly slug: string | null;
  };
};

export function SettingsCustomizationRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<CustomizationRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );
  const environment = visibleEnvironments[0] ?? null;
  const openEditor = (environmentId: EnvironmentId, slug: string | null) =>
    navigation.navigate("SettingsCustomizationSkillEditor", { environmentId, slug });

  return (
    <SettingsScreen
      title={gt`Customization`}
      actions={[
        {
          accessibilityLabel: gt`New skill`,
          icon: "plus",
          disabled: environment === null,
          onPress: () => {
            if (environment !== null) openEditor(environment.environmentId, null);
          },
        },
      ]}
      menus={[environmentMenu]}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environment === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to view and create Global Skills.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        ) : (
          <>
            <AgentInstructionsSection environment={environment} />
            <SkillsSection
              environment={environment}
              onEdit={(slug) => openEditor(environment.environmentId, slug)}
              onNew={() => openEditor(environment.environmentId, null)}
            />
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function AgentInstructionsSection({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instructions = useEnvironmentQuery(
    serverEnvironment.agentInstructionsLive({ environmentId, input: {} }),
  );
  const canWrite = useAtomValue(
    serverEnvironment.updateAgentInstructions.permissionAtom(environmentId),
  );
  const update = useAtomCommand(serverEnvironment.updateAgentInstructions, {
    label: "agent instructions update",
    reportFailure: false,
  });

  const save = async (input: AgentInstructionsUpdateInput) => {
    const result = await update({ environmentId, input });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not save Agent Instructions`, String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <SettingsSection
      title={gt`Agent Instructions`}
      footer={gt`KCode gives these instructions to every agent it starts, on every provider. They sync to your linked environments.`}
    >
      {instructions.error ? (
        <Text className="p-4 text-base text-danger-foreground">{instructions.error}</Text>
      ) : !instructions.data ? (
        <Text className="p-4 text-base text-foreground-muted">
          <T>Loading instructions…</T>
        </Text>
      ) : (
        <AgentInstructionsEditor
          key={`${instructions.data.content}:${instructions.data.replaceGlobal}`}
          content={instructions.data.content}
          replaceGlobal={instructions.data.replaceGlobal}
          disabled={!canWrite}
          onSave={(input) => void save(input)}
        />
      )}
    </SettingsSection>
  );
}

function AgentInstructionsEditor(props: {
  readonly content: string;
  readonly replaceGlobal: boolean;
  readonly disabled: boolean;
  readonly onSave: (input: AgentInstructionsUpdateInput) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.content);

  const save = (next: AgentInstructionsUpdateInput) => {
    if (next.content === props.content && next.replaceGlobal === props.replaceGlobal) return;
    props.onSave(next);
  };

  return (
    <>
      <View className="px-4 py-3">
        <AppTextInput
          accessibilityLabel={gt`Agent Instructions`}
          value={draft}
          onChangeText={setDraft}
          onEndEditing={() => save({ content: draft.trim(), replaceGlobal: props.replaceGlobal })}
          editable={!props.disabled}
          multiline
          textAlignVertical="top"
          maxLength={AGENT_INSTRUCTIONS_MAX_LENGTH}
          placeholder={gt`For example: Answer in plain English. Run the tests before you finish.`}
          className="min-h-40 rounded-xl px-3 py-2 font-sans text-base text-foreground"
        />
      </View>
      <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" className="text-foreground">
            {gt`Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers`}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {gt`On: agents ignore their own global file (such as ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md) and use these instructions instead. Off: agents get both. Instruction files in your projects always apply.`}
          </Text>
        </View>
        <ThemedSwitch
          accessibilityLabel={gt`Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers`}
          value={props.replaceGlobal}
          disabled={props.disabled}
          onValueChange={(checked) => save({ content: draft.trim(), replaceGlobal: checked })}
        />
      </View>
    </>
  );
}

function SkillsSection({
  environment,
  onEdit,
  onNew,
}: {
  readonly environment: SettingsTarget;
  readonly onEdit: (slug: string) => void;
  readonly onNew: () => void;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const skills = useEnvironmentQuery(
    serverEnvironment.globalSkillsLive({ environmentId, input: {} }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.updateGlobalSkill.permissionAtom(environmentId),
  );
  const updateSkill = useAtomCommand(serverEnvironment.updateGlobalSkill, {
    label: "global skill update",
    reportFailure: false,
  });
  const deleteSkill = useAtomCommand(serverEnvironment.deleteGlobalSkill, {
    label: "global skill delete",
    reportFailure: false,
  });

  const act = async (skill: GlobalSkill, action: "toggle" | "delete") => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const result =
      action === "toggle"
        ? await updateSkill({
            environmentId,
            input: { slug: skill.slug, enabled: !skill.enabled, expectedRevision: skill.revision },
          })
        : await deleteSkill({
            environmentId,
            input: { slug: skill.slug, expectedRevision: skill.revision },
          });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        action === "toggle" ? gt`Could not update skill` : gt`Could not delete skill`,
        String(squashAtomCommandFailure(result)),
      );
    }
  };

  return (
    <SettingsSection
      title={gt`Skills`}
      trailing={
        <View className="min-w-0 flex-row items-center gap-1.5 px-2">
          <EnvironmentMachineSymbol
            kind={resolveEnvironmentMachineKind(environment.serverConfig)}
            size={14}
            tintColorClassName="accent-foreground-muted"
          />
          <Text textRole="footnote" className="shrink text-foreground-muted" numberOfLines={1}>
            {environment.label}
          </Text>
        </View>
      }
      footer={gt`Global Skills are saved procedures any thread can run, on every linked machine.`}
    >
      {skills.error ? (
        <Text className="p-4 text-base text-danger-foreground">{skills.error}</Text>
      ) : !skills.data ? (
        <Text className="p-4 text-base text-foreground-muted">
          <T>Loading skills…</T>
        </Text>
      ) : skills.data.skills.length === 0 ? (
        <Text className="p-4 text-base text-foreground-muted">
          <T>No Global Skills yet.</T>
        </Text>
      ) : (
        skills.data.skills.map((skill, index) => (
          <SkillRow
            key={skill.slug}
            skill={skill}
            separated={index > 0}
            disabled={!canOperate}
            onEdit={() => onEdit(skill.slug)}
            onToggle={() => void act(skill, "toggle")}
            onDelete={() =>
              Dialog.confirm({
                title: gt`Delete skill?`,
                message: gt`“${{ name: skill.name }}” stops working in every thread.`,
                confirmText: gt`Delete`,
                destructive: true,
                onConfirm: () => void act(skill, "delete"),
              })
            }
          />
        ))
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`New skill`}
        disabled={!canOperate}
        onPress={onNew}
        className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70 disabled:opacity-50"
      >
        <Text textRole="body" className="min-w-0 flex-1 text-foreground">
          <T>New skill</T>
        </Text>
        <SymbolView name="plus" size={16} tintColorClassName="accent-icon" />
      </Pressable>
    </SettingsSection>
  );
}

function SkillRow({
  skill,
  separated,
  disabled,
  onEdit,
  onToggle,
  onDelete,
}: {
  readonly skill: GlobalSkill;
  readonly separated: boolean;
  readonly disabled: boolean;
  readonly onEdit: () => void;
  readonly onToggle: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  return (
    <View
      className={
        separated
          ? "flex-row items-center gap-2 border-t border-border-subtle px-4 py-3"
          : "flex-row items-center gap-2 px-4 py-3"
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit ${{ name: skill.name }}`}
        onPress={onEdit}
        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
      >
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {skill.name}
        </Text>
        <Text textRole="caption" className="text-foreground-muted" numberOfLines={1}>
          {skill.slug}
        </Text>
        {skill.description.trim() ? (
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {skill.description}
          </Text>
        ) : null}
        <Text textRole="caption" className="text-foreground-muted">
          {gt`${plural(
            { count: skill.useCount },
            {
              one: part`Used ${{ count: skill.useCount }} time`,
              other: part`Used ${{ count: skill.useCount }} times`,
            },
          )}`}
        </Text>
      </Pressable>
      <ThemedSwitch
        accessibilityLabel={gt`${{ name: skill.name }} enabled`}
        value={skill.enabled}
        disabled={disabled}
        onValueChange={onToggle}
      />
      <Menu
        actions={[
          { id: "edit", title: gt`Edit` },
          {
            id: "toggle",
            title: skill.enabled ? gt`Disable` : gt`Enable`,
            attributes: { disabled },
          },
          {
            id: "delete",
            title: gt`Delete`,
            attributes: { destructive: true, disabled },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "edit") onEdit();
          else if (nativeEvent.event === "toggle") onToggle();
          else if (nativeEvent.event === "delete") onDelete();
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ name: skill.name }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}

export function SettingsCustomizationSkillEditorRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly slug: string | null;
}>) {
  const gt = useGT();
  const { environmentId, slug } = route.params;
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const skills = useEnvironmentQuery(
    serverEnvironment.globalSkillsLive({ environmentId, input: {} }),
  );
  const canOperate = useAtomValue(
    serverEnvironment.updateGlobalSkill.permissionAtom(environmentId),
  );
  const createSkill = useAtomCommand(serverEnvironment.createGlobalSkill, {
    label: "global skill create",
    reportFailure: false,
  });
  const updateSkill = useAtomCommand(serverEnvironment.updateGlobalSkill, {
    label: "global skill update",
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const skill =
    slug === null ? null : (skills.data?.skills.find((entry) => entry.slug === slug) ?? null);

  const problemMessage = (problem: SkillDraftProblem) =>
    problem === "name"
      ? gt`Add a name.`
      : problem === "slug"
        ? gt`Use lowercase letters, numbers, and single hyphens for the slug.`
        : gt`Add instructions for the agent to follow.`;

  const save = async (draft: SkillEditorDraft, expectedRevision: number) => {
    const problem = skillDraftProblem(draft);
    if (problem !== null) {
      Dialog.alert(gt`Incomplete skill`, problemMessage(problem));
      return;
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) || saving) return;
    if (slug !== null && skill === null) return;
    setSaving(true);
    const result =
      skill === null
        ? await createSkill({ environmentId, input: skillCreateInput(draft) })
        : await updateSkill({ environmentId, input: skillUpdateInput(draft, expectedRevision) });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not save skill`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <SettingsScreen title={slug === null ? gt`New skill` : gt`Edit skill`}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {slug !== null && skills.error ? (
          <Text className="px-2 text-base text-danger-foreground">{skills.error}</Text>
        ) : slug !== null && !skills.data ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Loading skill…</T>
          </Text>
        ) : slug !== null && skill === null ? (
          <Text className="px-2 text-base text-danger-foreground">
            <T>This skill no longer exists.</T>
          </Text>
        ) : (
          <SkillForm
            key={skill?.slug ?? "new"}
            initial={skill}
            canOperate={canOperate}
            saving={saving}
            onSave={(draft, expectedRevision) => void save(draft, expectedRevision)}
          />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function SkillForm({
  initial,
  canOperate,
  saving,
  onSave,
}: {
  readonly initial: GlobalSkill | null;
  readonly canOperate: boolean;
  readonly saving: boolean;
  readonly onSave: (draft: SkillEditorDraft, expectedRevision: number) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<SkillEditorDraft>(() =>
    initial === null ? emptySkillDraft : draftFromSkill(initial),
  );
  // The revision this form opened with, so an edit made elsewhere fails the save instead of
  // being overwritten.
  const [expectedRevision] = useState(initial?.revision ?? 0);
  const [slugEdited, setSlugEdited] = useState(initial !== null);
  const update = (patch: Partial<SkillEditorDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const disabled = !canOperate || saving;

  return (
    <View className="gap-5">
      <View
        className="gap-5"
        pointerEvents={disabled ? "none" : "auto"}
        accessibilityElementsHidden={disabled}
        importantForAccessibility={disabled ? "no-hide-descendants" : "auto"}
      >
        <SettingsSection title={gt`Skill`}>
          <SkillField
            label={gt`Name`}
            value={draft.name}
            maxLength={120}
            placeholder={gt`Deploy check`}
            onChange={(name) =>
              setDraft((current) => ({
                ...current,
                name,
                ...(slugEdited ? {} : { slug: deriveSkillSlug(name) }),
              }))
            }
          />
          <SkillField
            label={gt`Slug`}
            value={draft.slug}
            maxLength={64}
            borderTop
            readOnly={initial !== null}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="deploy-check"
            onChange={(slug) => {
              setSlugEdited(true);
              update({ slug });
            }}
          />
          <SkillField
            label={gt`Description`}
            value={draft.description}
            maxLength={500}
            borderTop
            placeholder={gt`Checks that a deploy went out`}
            onChange={(description) => update({ description })}
          />
          <Text className="px-4 pb-3 text-sm text-foreground-muted">
            {initial === null
              ? gt`Agents run a skill by its slug, so keep it short and stable.`
              : gt`The slug stays as it is so prompts that already name this skill keep working.`}
          </Text>
        </SettingsSection>
        <SettingsSection title={gt`Instructions`}>
          <View className="px-4 py-3">
            <AppTextInput
              accessibilityLabel={gt`Instructions`}
              value={draft.content}
              onChangeText={(content) => update({ content })}
              multiline
              textAlignVertical="top"
              maxLength={64_000}
              placeholder={gt`Steps the agent follows…`}
              className="min-h-40 rounded-xl px-3 py-2 font-sans text-base text-foreground"
            />
          </View>
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {gt`Enabled`}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Skill enabled`}
              value={draft.enabled}
              onValueChange={(enabled) => update({ enabled })}
            />
          </View>
        </SettingsSection>
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={!canOperate}
        onPress={() => onSave(draft, expectedRevision)}
        label={saving ? gt`Saving…` : initial === null ? gt`Create skill` : gt`Save changes`}
      />
    </View>
  );
}

function SkillField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly maxLength: number;
  readonly readOnly?: boolean;
  readonly placeholder?: string;
  readonly borderTop?: boolean;
  readonly autoCapitalize?: "none" | "sentences" | "words" | "characters";
  readonly autoCorrect?: boolean;
}) {
  return (
    <View
      className={
        props.borderTop ? "gap-2 border-t border-border-subtle px-4 py-3" : "gap-2 px-4 py-3"
      }
    >
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <RNTextInput
        accessibilityLabel={props.label}
        value={props.value}
        readOnly={props.readOnly}
        onChangeText={props.onChange}
        maxLength={props.maxLength}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        textAlignVertical="center"
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        className={
          props.readOnly
            ? "min-h-8 font-sans text-base text-foreground-muted"
            : "min-h-8 font-sans text-base text-foreground"
        }
      />
    </View>
  );
}
