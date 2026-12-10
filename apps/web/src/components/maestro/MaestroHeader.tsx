import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ScopedThreadRef,
  ThreadId,
} from "@kcode/contracts";
import { createModelSelection } from "@kcode/shared/model";
import { useGT, useMessages, T } from "gt-react";
import { memo, useState, type ReactNode } from "react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelRightCloseIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SquarePenIcon,
} from "lucide-react";

import { useComposerDraftStore, useComposerThreadDraft } from "~/composerDraftStore";
import { cn, isMacPlatform } from "~/lib/utils";
import { resolveAppModelSelectionForInstance } from "~/modelSelection";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { MaestroMonogram } from "./MaestroMonogram";
import {
  groupMaestroChats,
  resolveMaestroChatTitle,
  sortMaestroChatsNewestFirst,
  type MaestroChatEntry,
} from "./maestro.logic";
import { useMaestroProviderCatalog } from "./useMaestroProviderCatalog";
import type { MaestroPanelDragHandlers } from "./useMaestroPanelDrag";

export interface MaestroHeaderProps {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadTitle: string | null;
  readonly threadModelSelection: ModelSelection | null;
  readonly conversations: ReadonlyArray<MaestroChatEntry>;
  readonly archivedConversations: ReadonlyArray<MaestroChatEntry>;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly onSelectConversation: (threadId: ThreadId) => void;
  readonly onNewConversation: () => void;
  readonly onArchiveConversation: (threadId: ThreadId) => void;
  readonly onUnarchiveConversation: (threadId: ThreadId) => void;
  readonly onToggleFinder: () => void;
  readonly onOpenSpawn: () => void;
  readonly onCollapse?: (() => void) | undefined;
  readonly onHide?: (() => void) | undefined;
  readonly maximized?: boolean;
  readonly onMaximize?: (() => void) | undefined;
  readonly focusMode?: boolean;
  readonly onPopOut?: (() => void) | undefined;
  readonly onDock?: (() => void) | undefined;
  readonly hasCustomPosition?: boolean;
  readonly onResetPosition?: (() => void) | undefined;
  readonly dragHandlers?: MaestroPanelDragHandlers | undefined;
  readonly dragging?: boolean;
  readonly windowChrome?: boolean;
}

const HEADER_ICON_BUTTON = "size-7";
const MODEL_VALUE_SEPARATOR = "\u001f";

function encodeModelValue(instanceId: ProviderInstanceId, model: string): string {
  return `${instanceId}${MODEL_VALUE_SEPARATOR}${model}`;
}

function decodeModelValue(
  value: string,
): { readonly instanceId: ProviderInstanceId; readonly model: string } | null {
  const separator = value.indexOf(MODEL_VALUE_SEPARATOR);
  if (separator <= 0) return null;
  return {
    instanceId: value.slice(0, separator) as ProviderInstanceId,
    model: value.slice(separator + 1),
  };
}

/**
 * Model choice belongs to the panel, not to the Shakespeare-sized composer
 * inside it. The picker writes the same composer draft the chat surface reads,
 * so a pick applies to the next message either way.
 */
const MaestroModelMenu = memo(function MaestroModelMenu({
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

  const groups = entries.flatMap((entry) => {
    const options = modelOptionsByInstance.get(entry.instanceId) ?? [];
    return options.length === 0 ? [] : [{ entry, options }];
  });

  if (!selection || groups.length === 0) return null;

  const selectedLabel =
    modelOptionsByInstance
      .get(selection.instanceId)
      ?.find((option) => option.slug === selection.model)?.name ?? selection.model;

  const onValueChange = (value: string) => {
    const decoded = decodeModelValue(value);
    if (!decoded) return;
    const resolvedModel =
      resolveAppModelSelectionForInstance(decoded.instanceId, settings, providers, decoded.model) ??
      decoded.model;
    const next = createModelSelection(decoded.instanceId, resolvedModel);
    setComposerDraftModelSelection(threadRef, next, { explicit: true });
    setStickyComposerModelSelection(next);
  };

  return (
    <MenuSub>
      <MenuSubTrigger>
        <MenuItemLabel>
          <T>Model</T>
        </MenuItemLabel>
        <MenuItemDetail>{selectedLabel}</MenuItemDetail>
      </MenuSubTrigger>
      <MenuSubPopup className="min-w-56">
        <MenuRadioGroup
          value={encodeModelValue(selection.instanceId, selection.model)}
          onValueChange={onValueChange}
        >
          {groups.map(({ entry, options }) => (
            <MenuGroup key={entry.instanceId}>
              <MenuGroupLabel>{entry.displayName}</MenuGroupLabel>
              {options.map((option) => (
                <MenuRadioItem
                  key={`${entry.instanceId}:${option.slug}`}
                  value={encodeModelValue(entry.instanceId, option.slug)}
                  closeOnClick
                >
                  {option.name}
                </MenuRadioItem>
              ))}
            </MenuGroup>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
});

const MaestroEnvironmentMenu = memo(function MaestroEnvironmentMenu({
  environmentId,
  environments,
  environmentLabel,
  onEnvironmentChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly environmentLabel: string;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  return (
    <MenuSub>
      <MenuSubTrigger>
        <MenuItemLabel>
          <T>Environment</T>
        </MenuItemLabel>
        <MenuItemDetail>{environmentLabel}</MenuItemDetail>
      </MenuSubTrigger>
      <MenuSubPopup className="min-w-52">
        <MenuRadioGroup
          value={environmentId}
          onValueChange={(value) => {
            if (value !== environmentId) onEnvironmentChange(value as EnvironmentId);
          }}
        >
          {environments.map((environment) => (
            <MenuRadioItem
              key={environment.environmentId}
              value={environment.environmentId}
              closeOnClick
            >
              {environment.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
});

function MaestroChatGroup({
  label,
  chats,
  currentThreadId,
  archived = false,
  onSelect,
  onArchive,
  onUnarchive,
}: {
  readonly label: ReactNode;
  readonly chats: ReadonlyArray<MaestroChatEntry>;
  readonly currentThreadId: ThreadId | null;
  readonly archived?: boolean;
  readonly onSelect: (threadId: ThreadId) => void;
  readonly onArchive: (threadId: ThreadId) => void;
  readonly onUnarchive: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <section className="space-y-0.5">
      <p className="px-1 font-medium text-2xs text-muted-foreground uppercase tracking-wide">
        {label}
      </p>
      {chats.map((chat) => {
        const title = resolveMaestroChatTitle(chat.title, messages);
        const current = chat.threadId === currentThreadId;
        return (
          <div
            key={chat.threadId}
            className="group/chat flex items-center gap-0.5 rounded-md hover:bg-accent/60"
            data-maestro-chat-row={chat.threadId}
          >
            <button
              type="button"
              disabled={archived}
              aria-current={current ? "true" : undefined}
              onClick={() => onSelect(chat.threadId)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
            >
              {chat.running ? (
                <span
                  aria-label={gt`Running`}
                  className="size-1.5 shrink-0 rounded-full bg-primary"
                />
              ) : null}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {current ? (
                <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
              ) : null}
            </button>
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={archived ? gt`Unarchive ${{ title }}` : gt`Archive ${{ title }}`}
              onClick={() => (archived ? onUnarchive(chat.threadId) : onArchive(chat.threadId))}
            >
              {archived ? <ArchiveRestoreIcon aria-hidden /> : <ArchiveIcon aria-hidden />}
            </Button>
          </div>
        );
      })}
    </section>
  );
}

export const MaestroHeader = memo(function MaestroHeader({
  environmentId,
  environments,
  threadRef,
  threadTitle,
  threadModelSelection,
  conversations,
  archivedConversations,
  onEnvironmentChange,
  onSelectConversation,
  onNewConversation,
  onArchiveConversation,
  onUnarchiveConversation,
  onToggleFinder,
  onOpenSpawn,
  onCollapse,
  onHide,
  maximized = false,
  onMaximize,
  focusMode = false,
  onPopOut,
  onDock,
  hasCustomPosition = false,
  onResetPosition,
  dragHandlers,
  dragging = false,
  windowChrome = false,
}: MaestroHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const [chatListOpen, setChatListOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [listNowMs, setListNowMs] = useState(() => Date.now());

  const environmentLabel =
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    gt`Environment`;
  const currentTitle = resolveMaestroChatTitle(threadTitle, messages);
  const groups = groupMaestroChats({ chats: conversations, nowMs: listNowMs });
  const archivedChats = sortMaestroChatsNewestFirst(archivedConversations);
  const hasChats = groups.recent.length > 0 || groups.inactive.length > 0;
  const showPreferences = threadRef !== null || environments.length > 1;
  const showResetPosition = onResetPosition !== undefined && hasCustomPosition;
  const showDockSection = onHide !== undefined || showResetPosition;

  const selectChat = (threadId: ThreadId) => {
    onSelectConversation(threadId);
    setChatListOpen(false);
  };

  return (
    <div
      className={cn(
        "flex h-11 min-h-11 shrink-0 items-center gap-1.5 border-b border-border/60 px-2",
        windowChrome &&
          "drag-region h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)]",
        windowChrome &&
          (isMacPlatform(navigator.platform)
            ? "pl-(--desktop-window-controls-inset)"
            : "wco:pr-(--workspace-native-controls-inset)"),
        dragHandlers !== undefined && "cursor-grab touch-none select-none",
        dragHandlers !== undefined && dragging && "cursor-grabbing",
      )}
      data-maestro-header=""
      {...dragHandlers}
    >
      <MaestroMonogram className="size-6" />
      <Popover
        open={chatListOpen}
        onOpenChange={(open) => {
          setChatListOpen(open);
          if (open) setListNowMs(Date.now());
          else setShowArchived(false);
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={gt`Chats: ${{ title: currentTitle }}`}
              className="group/title flex min-w-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          <span className="min-w-0 truncate font-medium text-foreground text-sm leading-tight">
            {currentTitle}
          </span>
          <ChevronDownIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
          />
        </PopoverTrigger>
        <PopoverPopup align="start" side="bottom" padding="compact" width="md" className="w-72">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="font-medium text-muted-foreground text-xs">
                <T>Chats</T>
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                aria-pressed={showArchived}
                onClick={() => setShowArchived((current) => !current)}
              >
                <ArchiveIcon aria-hidden />
                {showArchived ? <T>Hide archived</T> : <T>Show archived</T>}
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {!hasChats && !showArchived ? (
                <p className="px-1 py-3 text-center text-muted-foreground text-xs">
                  <T>No chats yet</T>
                </p>
              ) : null}
              {groups.recent.length > 0 ? (
                <MaestroChatGroup
                  label={<T>Recent</T>}
                  chats={groups.recent}
                  currentThreadId={threadRef?.threadId ?? null}
                  onSelect={selectChat}
                  onArchive={onArchiveConversation}
                  onUnarchive={onUnarchiveConversation}
                />
              ) : null}
              {groups.inactive.length > 0 ? (
                <MaestroChatGroup
                  label={<T>Inactive</T>}
                  chats={groups.inactive}
                  currentThreadId={threadRef?.threadId ?? null}
                  onSelect={selectChat}
                  onArchive={onArchiveConversation}
                  onUnarchive={onUnarchiveConversation}
                />
              ) : null}
              {showArchived ? (
                archivedChats.length > 0 ? (
                  <MaestroChatGroup
                    label={<T>Archived</T>}
                    chats={archivedChats}
                    currentThreadId={threadRef?.threadId ?? null}
                    archived
                    onSelect={selectChat}
                    onArchive={onArchiveConversation}
                    onUnarchive={onUnarchiveConversation}
                  />
                ) : (
                  <p className="px-1 py-3 text-center text-muted-foreground text-xs">
                    <T>No archived chats</T>
                  </p>
                )
              ) : null}
            </div>
          </div>
        </PopoverPopup>
      </Popover>

      <div className="min-w-0 flex-1 self-stretch" aria-hidden />

      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                className={HEADER_ICON_BUTTON}
                aria-label={gt`New chat`}
                onClick={onNewConversation}
              />
            }
          >
            <PlusIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <T>New chat</T>
          </TooltipPopup>
        </Tooltip>
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-muted"
                className={HEADER_ICON_BUTTON}
                aria-label={gt`More Maestro actions`}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-56">
            <MenuItem onClick={onToggleFinder}>
              <SearchIcon aria-hidden />
              <MenuItemLabel>
                <T>Find or steer a thread</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuItem onClick={onOpenSpawn}>
              <SquarePenIcon aria-hidden />
              <MenuItemLabel>
                <T>Spawn a thread</T>
              </MenuItemLabel>
            </MenuItem>
            {showPreferences ? <MenuSeparator /> : null}
            {threadRef ? (
              <MaestroModelMenu threadRef={threadRef} threadModelSelection={threadModelSelection} />
            ) : null}
            {environments.length > 1 ? (
              <MaestroEnvironmentMenu
                environmentId={environmentId}
                environments={environments}
                environmentLabel={environmentLabel}
                onEnvironmentChange={onEnvironmentChange}
              />
            ) : null}
            {showPreferences && showDockSection ? <MenuSeparator /> : null}
            {onHide ? (
              <MenuItem onClick={onHide}>
                <EyeOffIcon aria-hidden />
                <MenuItemLabel>
                  <T>Hide Maestro</T>
                </MenuItemLabel>
              </MenuItem>
            ) : null}
            {showResetPosition ? (
              <MenuItem onClick={onResetPosition}>
                <RotateCcwIcon aria-hidden />
                <MenuItemLabel>
                  <T>Reset Maestro position</T>
                </MenuItemLabel>
              </MenuItem>
            ) : null}
          </MenuPopup>
        </Menu>
        {onPopOut ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  className={HEADER_ICON_BUTTON}
                  aria-label={gt`Pop out Maestro`}
                  onClick={onPopOut}
                />
              }
            >
              <ExternalLinkIcon />
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <T>Pop out</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {onMaximize ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  className={HEADER_ICON_BUTTON}
                  aria-label={
                    focusMode
                      ? maximized
                        ? gt`Exit focus`
                        : gt`Focus Maestro`
                      : maximized
                        ? gt`Shrink Maestro`
                        : gt`Expand Maestro`
                  }
                  aria-pressed={maximized}
                  onClick={onMaximize}
                />
              }
            >
              {maximized ? <Minimize2Icon /> : <Maximize2Icon />}
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {focusMode ? (
                maximized ? (
                  <T>Exit focus</T>
                ) : (
                  <T>Focus Maestro</T>
                )
              ) : maximized ? (
                <T>Shrink</T>
              ) : (
                <T>Expand</T>
              )}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {onCollapse ? (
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
        ) : null}
        {onDock ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  className={HEADER_ICON_BUTTON}
                  aria-label={gt`Dock Maestro back`}
                  onClick={onDock}
                />
              }
            >
              <PanelRightCloseIcon />
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <T>Dock back</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
});
