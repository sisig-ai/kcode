import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  GlobalSkillError,
  type AgentInstructionsUpdateInput,
  type EnvironmentId,
  type GlobalSkill,
  type GlobalSkillCreateInput,
} from "@kcode/contracts";
import { Cause, Option } from "effect";
import * as Schema from "effect/Schema";
import {
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  ScrollTextIcon,
} from "lucide-react";
import { useState } from "react";
import { plural, part, T, useGT, useMessages, Var } from "gt-react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isGlobalSkillError = Schema.is(GlobalSkillError);
const SKELETON_ROWS = [0, 1] as const;

function slugFromName(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

/** Skills sync across linked machines, so one environment's list stands for all of them. */
export function CustomizationSettings({
  environmentId: requestedEnvironmentId,
}: {
  readonly environmentId?: EnvironmentId | undefined;
} = {}) {
  const { target: scopedTarget, targets } = useSettingsScope();
  const environmentId =
    requestedEnvironmentId ?? scopedTarget?.environmentId ?? targets[0]?.environmentId;
  return (
    <SettingsPageContainer>
      <AgentInstructionsSection environmentId={environmentId} />
      <GlobalSkillsSection environmentId={environmentId} />
    </SettingsPageContainer>
  );
}

function AgentInstructionsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const canWrite = useAtomValue(
    serverEnvironment.updateAgentInstructions.permissionAtom(environmentId ?? null),
  );
  const instructionsQuery = useEnvironmentQuery(
    environmentId === undefined
      ? null
      : serverEnvironment.agentInstructionsLive({ environmentId, input: {} }),
    messages,
  );
  const instructions = instructionsQuery.data;
  const update = useAtomCommand(serverEnvironment.updateAgentInstructions, {
    label: "agent instructions update",
  });

  const save = async (input: AgentInstructionsUpdateInput) => {
    if (environmentId === undefined) return;
    const result = await update({ environmentId, input });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save Agent Instructions`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <SettingsSection
      {...setting("customization-agent-instructions")}
      title={gt`Agent Instructions`}
      description={
        <T>
          KCode gives these instructions to every agent it starts, on every provider. They sync to
          your linked environments.
        </T>
      }
    >
      {environmentId === undefined ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ScrollTextIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No environment available</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect an environment to manage Agent Instructions.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : instructionsQuery.error !== null ? (
        <SettingsRow
          title={gt`Could not load Agent Instructions`}
          description={instructionsQuery.error}
          role="status"
        />
      ) : instructions === null ? (
        <SettingsRow
          title={gt`Loading Agent Instructions`}
          description={gt`Reading the instructions every agent gets…`}
        />
      ) : (
        <AgentInstructionsEditor
          key={`${environmentId}:${instructions.content}:${instructions.replaceGlobal}`}
          content={instructions.content}
          replaceGlobal={instructions.replaceGlobal}
          disabled={!canWrite}
          onSave={(input) => void save(input)}
        />
      )}
    </SettingsSection>
  );
}

function AgentInstructionsEditor({
  content,
  replaceGlobal,
  disabled,
  onSave,
}: {
  readonly content: string;
  readonly replaceGlobal: boolean;
  readonly disabled: boolean;
  readonly onSave: (input: AgentInstructionsUpdateInput) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [draft, setDraft] = useState(content);

  const save = (next: AgentInstructionsUpdateInput) => {
    if (next.content === content && next.replaceGlobal === replaceGlobal) return;
    onSave(next);
  };

  return (
    <>
      <div className="px-3 py-3 sm:px-4">
        <Textarea
          aria-label={gt`Agent Instructions`}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => save({ content: draft.trim(), replaceGlobal })}
          rows={10}
          maxLength={AGENT_INSTRUCTIONS_MAX_LENGTH}
          disabled={disabled}
          placeholder={gt`For example: Answer in plain English. Run the tests before you finish.`}
          className="[&_textarea]:max-h-none [&_textarea]:resize-y"
        />
      </div>
      <SettingsRow
        {...setting("customization-agent-instructions-replace-global")}
        title={
          <T>
            Replace global <Var>CLAUDE.md/AGENTS.md/GEMINI.md</Var> for all providers
          </T>
        }
        description={
          <T>
            On: agents ignore their own global file (such as <Var>~/.claude/CLAUDE.md</Var> or{" "}
            <Var>~/.codex/AGENTS.md</Var>) and use these instructions instead. Off: agents get both.
            Instruction files in your projects always apply.
          </T>
        }
        control={
          <Checkbox
            checked={replaceGlobal}
            disabled={disabled}
            aria-label={gt`Replace global CLAUDE.md/AGENTS.md/GEMINI.md for all providers`}
            onCheckedChange={(checked) =>
              save({ content: draft.trim(), replaceGlobal: Boolean(checked) })
            }
          />
        }
      />
    </>
  );
}

function GlobalSkillsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<{ readonly skill: GlobalSkill | null } | null>(null);
  const canCreate = useAtomValue(
    serverEnvironment.createGlobalSkill.permissionAtom(environmentId ?? null),
  );
  const skillsQuery = useEnvironmentQuery(
    environmentId === undefined
      ? null
      : serverEnvironment.globalSkillsLive({ environmentId, input: {} }),
    messages,
  );
  const skills = skillsQuery.data?.skills ?? null;
  const skillCount = skills?.length ?? 0;
  const needle = query.trim().toLocaleLowerCase();
  const visibleSkills =
    skills?.filter(
      (skill) =>
        needle.length === 0 ||
        skill.name.toLocaleLowerCase().includes(needle) ||
        skill.slug.includes(needle) ||
        skill.description.toLocaleLowerCase().includes(needle),
    ) ?? null;
  const openNewSkill = () => setEditor({ skill: null });

  return (
    <SettingsSection
      {...setting("customization-skills")}
      title={gt`Skills`}
      description={
        <T>
          Global Skills are saved procedures any thread can run, on every linked machine. Agents use
          them through KCode tools.
        </T>
      }
    >
      {environmentId === undefined ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ScrollTextIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No environment available</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect an environment to manage Global Skills.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4">
            <InputGroup className="min-w-0 flex-1 **:[input]:h-9 sm:**:[input]:h-8">
              <InputGroupAddon>
                <SearchIcon aria-hidden className="size-3.5" />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                role="searchbox"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                placeholder={gt`Search Global Skills`}
                aria-label={gt`Search Global Skills`}
              />
            </InputGroup>
            {skillCount === 0 && skills !== null ? null : (
              <Button size="sm" variant="outline" disabled={!canCreate} onClick={openNewSkill}>
                <PlusIcon aria-hidden className="size-3.5" />
                <T>New skill</T>
              </Button>
            )}
          </div>
          {skillsQuery.error !== null ? (
            <SettingsRow
              title={gt`Could not load Global Skills`}
              description={skillsQuery.error}
              role="status"
            />
          ) : visibleSkills === null ? (
            <GlobalSkillRowsSkeleton />
          ) : visibleSkills.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ScrollTextIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {skillCount === 0 ? (
                    <T>No Global Skills yet.</T>
                  ) : (
                    <T>No Global Skills match your search.</T>
                  )}
                </EmptyTitle>
                <EmptyDescription>
                  {skillCount === 0 ? (
                    <T>Create a procedure any thread can run by name.</T>
                  ) : (
                    <T>Try a different name, slug, or description.</T>
                  )}
                </EmptyDescription>
              </EmptyHeader>
              {skillCount === 0 ? (
                <Button size="sm" variant="outline" disabled={!canCreate} onClick={openNewSkill}>
                  <PlusIcon aria-hidden className="size-3.5" />
                  <T>New skill</T>
                </Button>
              ) : null}
            </Empty>
          ) : (
            visibleSkills.map((skill) => (
              <GlobalSkillRow
                key={skill.slug}
                environmentId={environmentId}
                skill={skill}
                onEdit={() => setEditor({ skill })}
              />
            ))
          )}
        </>
      )}
      {editor !== null && environmentId !== undefined ? (
        <GlobalSkillEditorDialog
          key={editor.skill?.slug ?? "new"}
          environmentId={environmentId}
          skill={editor.skill}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

function GlobalSkillRowsSkeleton() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading Global Skills…`}>
      {SKELETON_ROWS.map((row) => (
        <div
          key={row}
          aria-hidden
          className="flex items-center justify-between gap-3 border-t border-border/50 px-3 py-3 sm:px-4"
        >
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton shape="pill" className="h-4 w-40" />
            <Skeleton shape="pill" className="h-3 w-full max-w-sm" />
            <Skeleton shape="pill" className="h-3 w-48" />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Skeleton shape="pill" className="h-5 w-9" />
            <Skeleton className="size-7" />
          </div>
        </div>
      ))}
    </div>
  );
}

function GlobalSkillRow({
  environmentId,
  skill,
  onEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: GlobalSkill;
  readonly onEdit: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const nowMinute = useNowMinute();
  const canOperate = useAtomValue(
    serverEnvironment.updateGlobalSkill.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateGlobalSkill, {
    label: "global skill update",
  });
  const remove = useAtomCommand(serverEnvironment.deleteGlobalSkill, {
    label: "global skill delete",
  });
  const updatedLabel = formatRelativeTimeLabel(
    skill.updatedAt,
    Date.parse(`${nowMinute}:00.000Z`),
    messages,
  );

  const setEnabled = async (enabled: boolean) => {
    if (busy || !canOperate) return;
    setBusy(true);
    const result = await update({
      environmentId,
      input: { slug: skill.slug, enabled, expectedRevision: skill.revision },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update Global Skill`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  const deleteSkill = async () => {
    if (busy || !canOperate) return;
    const message = `${gt`Delete "${{ name: skill.name }}"?`}\n${gt`This cannot be undone.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await remove({
      environmentId,
      input: { slug: skill.slug, expectedRevision: skill.revision },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete Global Skill`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="truncate font-semibold">{skill.name}</span>
          <span className="font-mono text-xs font-normal text-muted-foreground">{skill.slug}</span>
        </span>
      }
      description={
        skill.description.length > 0 ? (
          <span className="line-clamp-1">{skill.description}</span>
        ) : null
      }
      status={
        <div className="flex flex-wrap items-center gap-x-2">
          <span>{gt`Updated ${{ time: updatedLabel }}`}</span>
          <span>
            {gt`${plural(
              { count: skill.useCount },
              {
                one: part`Used ${{ count: skill.useCount }} time`,
                other: part`Used ${{ count: skill.useCount }} times`,
              },
            )}`}
          </span>
        </div>
      }
      control={
        <div className="flex items-center gap-2">
          <Switch
            checked={skill.enabled}
            disabled={busy || !canOperate}
            aria-label={gt`Enable ${{ name: skill.name }}`}
            onCheckedChange={(enabled) => void setEnabled(enabled)}
          />
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy || !canOperate}
                  aria-label={gt`Actions for ${{ name: skill.name }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={onEdit}>
                <PencilIcon />
                <T>Edit</T>
              </MenuItem>
              <MenuSeparator />
              <MenuItem onClick={() => void deleteSkill()}>
                <Trash2Icon />
                <T context="verb, delete the Global Skill">Delete</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      }
    />
  );
}

function GlobalSkillEditorDialog({
  environmentId,
  skill,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly skill: GlobalSkill | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(skill?.name ?? "");
  const [slug, setSlug] = useState(skill?.slug ?? "");
  const [slugEdited, setSlugEdited] = useState(skill !== null);
  const [description, setDescription] = useState(skill?.description ?? "");
  const [content, setContent] = useState(skill?.content ?? "");
  const [enabled, setEnabled] = useState(skill?.enabled ?? true);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const create = useAtomCommand(serverEnvironment.createGlobalSkill, {
    label: "global skill create",
  });
  const update = useAtomCommand(serverEnvironment.updateGlobalSkill, {
    label: "global skill update",
  });

  const effectiveSlug = slugEdited ? slug : slugFromName(name);
  const nameError = submitted && name.trim().length === 0 ? gt`Enter a name.` : undefined;
  const slugError =
    submitted && !SLUG_PATTERN.test(effectiveSlug)
      ? gt`Use lowercase letters, numbers, and single hyphens.`
      : undefined;
  const contentError =
    submitted && content.trim().length === 0 ? gt`Enter instructions.` : undefined;
  const invalid = nameError || slugError || contentError;

  const changeName = (next: string) => {
    setName(next);
    if (!slugEdited) setSlug(slugFromName(next));
  };
  const changeSlug = (next: string) => {
    setSlugEdited(true);
    setSlug(next);
  };

  const save = async () => {
    setSubmitted(true);
    setSaveError(null);
    if (name.trim().length === 0 || !SLUG_PATTERN.test(effectiveSlug)) return;
    if (content.trim().length === 0) return;
    setSaving(true);
    const input: GlobalSkillCreateInput = {
      slug: effectiveSlug,
      name: name.trim(),
      description: description.trim(),
      content,
      enabled,
    };
    const result =
      skill === null
        ? await create({ environmentId, input })
        : await update({
            environmentId,
            input: { ...input, expectedRevision: skill.revision },
          });
    setSaving(false);
    if (result._tag === "Success") {
      onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = Option.getOrNull(Cause.findErrorOption(result.cause));
    if (isGlobalSkillError(failure) && failure.code === "revision_conflict") {
      setSaveError(failure.message);
      return;
    }
    toastManager.add({
      type: "error",
      title: skill === null ? gt`Could not create Global Skill` : gt`Could not save Global Skill`,
      description: String(squashAtomCommandFailure(result)),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {skill === null ? <T>New Global Skill</T> : <T>Edit Global Skill</T>}
          </DialogTitle>
          <DialogDescription>
            <T>Agents run a Global Skill by its slug, from any thread on every linked machine.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="global-skill-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="global-skill-name">
                <T>Name</T>
              </Label>
              <Input
                id="global-skill-name"
                value={name}
                onChange={(event) => changeName(event.currentTarget.value)}
                maxLength={120}
                aria-invalid={nameError !== undefined}
                aria-describedby={nameError !== undefined ? "global-skill-name-error" : undefined}
                autoFocus={skill === null}
              />
              {nameError !== undefined ? (
                <p id="global-skill-name-error" role="alert" className="text-xs text-destructive">
                  {nameError}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="global-skill-slug">
                <T>Slug</T>
              </Label>
              <Input
                id="global-skill-slug"
                value={effectiveSlug}
                readOnly={skill !== null}
                onChange={(event) => changeSlug(event.currentTarget.value)}
                maxLength={64}
                spellCheck={false}
                aria-invalid={slugError !== undefined}
                aria-describedby={slugError !== undefined ? "global-skill-slug-error" : undefined}
              />
              {slugError !== undefined ? (
                <p id="global-skill-slug-error" role="alert" className="text-xs text-destructive">
                  {slugError}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Lowercase words joined by single hyphens, such as deploy-check.</T>
                </p>
              )}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="global-skill-description">
                <T>Description</T>
              </Label>
              <Input
                id="global-skill-description"
                value={description}
                onChange={(event) => setDescription(event.currentTarget.value)}
                maxLength={500}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="global-skill-content">
                <T>Instructions</T>
              </Label>
              <Textarea
                id="global-skill-content"
                value={content}
                onChange={(event) => setContent(event.currentTarget.value)}
                placeholder={gt`Steps the agent follows, in markdown.`}
                className="min-h-48"
                maxLength={64_000}
                aria-invalid={contentError !== undefined}
                aria-describedby={
                  contentError !== undefined ? "global-skill-content-error" : undefined
                }
              />
              {contentError !== undefined ? (
                <p
                  id="global-skill-content-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {contentError}
                </p>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="global-skill-enabled">
                <T>Enabled</T>
              </Label>
              <Switch
                id="global-skill-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                aria-label={gt`Enable ${{ name: name || effectiveSlug }}`}
              />
            </div>
            {saveError !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {saveError}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="global-skill-form"
            disabled={saving || (submitted && invalid !== undefined)}
          >
            {skill === null ? <T>Create skill</T> : <T>Save skill</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
