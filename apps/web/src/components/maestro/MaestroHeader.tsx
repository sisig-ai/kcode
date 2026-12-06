import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ScopedThreadRef,
  ThreadId,
} from "@kcode/contracts";
import { useGT, T } from "gt-react";
import { memo } from "react";
import { ChevronDownIcon, ClockIcon, PlusIcon, SearchIcon, SquarePenIcon } from "lucide-react";

import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useComposerThreadDraft, useComposerDraftStore } from "~/composerDraftStore";
import { createModelSelection } from "@kcode/shared/model";
import { resolveAppModelSelectionForInstance } from "~/modelSelection";
import { cn } from "~/lib/utils";
import { MaestroMonogram } from "./MaestroMonogram";
import { maestroThreadLabel } from "./maestro.logic";
import { useMaestroProviderCatalog } from "./useMaestroProviderCatalog";

export interface MaestroConversationEntry {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly updatedAt: string | null;
  readonly running: boolean;
}

export interface MaestroHeaderProps {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadTitle: string | null;
  readonly threadModelSelection: ModelSelection | null;
  readonly conversations: ReadonlyArray<MaestroConversationEntry>;
  readonly running: boolean;
  readonly finderOpen: boolean;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly onSelectConversation: (threadId: ThreadId) => void;
  readonly onNewConversation: () => void;
  readonly onToggleFinder: () => void;
  readonly onOpenSpawn: () => void;
  readonly onCollapse: () => void;
  readonly onHide: () => void;
}

const HEADER_ICON_BUTTON = "size-7";

/**
 * Model choice belongs to the panel, not to the Shakespeare-sized composer
 * inside it. The picker writes the same composer draft the chat surface reads,
 * so a pick applies to the next message either way.
 */
const MaestroModelPicker = memo(function MaestroModelPicker({
  threadRef,
  threadModelSelection,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly threadModelSelection: ModelSelection | null;
}) {
  const { entries, modelOptionsByInstance, settings, providers, defaultSelection } =
    useMaestroProviderCatalog(threadRef.environmentId);
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const draft = useComposerThreadDraft(threadRef);
  const draftSelection = draft.activeProvider
    ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null)
    : null;

  const selection: ModelSelection | null = (() => {
    const candidate = draftSelection ?? threadModelSelection ?? defaultSelection;
    if (!candidate) return null;
    const resolvedModel =
      resolveAppModelSelectionForInstance(
        candidate.instanceId,
        settings,
        providers,
        candidate.model,
      ) ?? candidate.model;
    return createModelSelection(candidate.instanceId, resolvedModel, candidate.options);
  })();

  const activeEntry = entries.find((entry) => entry.instanceId === selection?.instanceId) ?? null;

  const onInstanceModelChange = (instanceId: ProviderInstanceId, model: string) => {
    const resolvedModel =
      resolveAppModelSelectionForInstance(instanceId, settings, providers, model) ?? model;
    const next = createModelSelection(instanceId, resolvedModel);
    setComposerDraftModelSelection(threadRef, next, { explicit: true });
    setStickyComposerModelSelection(next);
  };

  if (!selection || !activeEntry) return null;

  return (
    <ProviderModelPicker
      environmentId={threadRef.environmentId}
      activeInstanceId={selection.instanceId}
      model={selection.model}
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={modelOptionsByInstance}
      size="xs"
      triggerClassName="max-w-40 shrink"
      onInstanceModelChange={onInstanceModelChange}
    />
  );
});

export const MaestroHeader = memo(function MaestroHeader({
  environmentId,
  environments,
  threadRef,
  threadTitle,
  threadModelSelection,
  conversations,
  running,
  finderOpen,
  onEnvironmentChange,
  onSelectConversation,
  onNewConversation,
  onToggleFinder,
  onOpenSpawn,
  onCollapse,
  onHide,
}: MaestroHeaderProps) {
  const gt = useGT();
  const environmentLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    gt`Environment`;
  const title = threadTitle === null ? "Maestro" : maestroThreadLabel(threadTitle);
  // A brand-new conversation is titled "Maestro" too; one line is enough until
  // the title says something, or while there is work to report.
  const subtitle = title === "Maestro" ? (running ? gt`working` : null) : title;

  return (
    <div
      className="flex h-11 min-h-11 shrink-0 items-center gap-1.5 border-b border-border/60 px-2"
      data-maestro-header=""
    >
      <MaestroMonogram className="size-6" />
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={gt`Maestro conversations: ${{ title }}`}
              aria-haspopup="menu"
              className="group/title flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="min-w-0">
            <span className="block truncate font-medium text-foreground text-sm leading-tight">
              <T>Maestro</T>
            </span>
            {subtitle === null ? null : (
              <span className="block truncate text-2xs text-muted-foreground/80 leading-tight">
                {subtitle}
                {title !== "Maestro" && running ? gt` · working` : ""}
              </span>
            )}
          </span>
          <ChevronDownIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
          />
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-64">
          <MenuGroup>
            <MenuGroupLabel>
              <T>Conversations</T>
            </MenuGroupLabel>
            {conversations.length === 0 ? (
              <MenuItem disabled>
                <MenuItemLabel>
                  <T>No conversations yet</T>
                </MenuItemLabel>
              </MenuItem>
            ) : (
              conversations.map((conversation) => (
                <MenuItem
                  key={conversation.threadId}
                  onClick={() => onSelectConversation(conversation.threadId)}
                >
                  <ClockIcon
                    className={cn("size-3.5", conversation.running && "text-primary")}
                    aria-hidden
                  />
                  <MenuItemLabel className="flex-1">
                    {maestroThreadLabel(conversation.title)}
                  </MenuItemLabel>
                  {conversation.running ? (
                    <span aria-label={gt`Running`} className="size-1.5 rounded-full bg-primary" />
                  ) : null}
                </MenuItem>
              ))
            )}
          </MenuGroup>
          <MenuItem onClick={onNewConversation}>
            <SquarePenIcon className="size-3.5" aria-hidden />
            <MenuItemLabel>
              <T>New conversation</T>
            </MenuItemLabel>
          </MenuItem>
          <MenuItem onClick={onCollapse}>
            <ChevronDownIcon className="size-3.5" aria-hidden />
            <MenuItemLabel>
              <T>Collapse panel</T>
            </MenuItemLabel>
          </MenuItem>
          <MenuItem onClick={onHide}>
            <ChevronDownIcon className="size-3.5 rotate-90" aria-hidden />
            <MenuItemLabel>
              <T>Hide Maestro</T>
            </MenuItemLabel>
          </MenuItem>
        </MenuPopup>
      </Menu>

      {environments.length > 1 ? (
        <Select
          value={environmentId}
          onValueChange={(value) => {
            if (value !== environmentId) onEnvironmentChange(value as EnvironmentId);
          }}
        >
          <SelectTrigger
            size="xs"
            variant="ghost"
            aria-label={gt`Maestro environment: ${{ environmentLabel }}`}
            className="max-w-24 shrink-0"
          >
            <SelectValue>{environmentLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {environments.map((environment) => (
              <SelectItem key={environment.environmentId} value={environment.environmentId}>
                {environment.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}

      {threadRef ? (
        <MaestroModelPicker threadRef={threadRef} threadModelSelection={threadModelSelection} />
      ) : null}

      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant={finderOpen ? "secondary" : "ghost-muted"}
                className={HEADER_ICON_BUTTON}
                aria-label={gt`Find or steer a thread`}
                aria-pressed={finderOpen}
                onClick={onToggleFinder}
              />
            }
          >
            <SearchIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>Find or steer a thread</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                className={HEADER_ICON_BUTTON}
                aria-label={gt`Spawn a thread`}
                onClick={onOpenSpawn}
              />
            }
          >
            <PlusIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>Spawn a thread</T>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                className={HEADER_ICON_BUTTON}
                aria-label={gt`Collapse Maestro`}
                onClick={onCollapse}
              />
            }
          >
            <ChevronDownIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>Collapse</T>
          </TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
});
