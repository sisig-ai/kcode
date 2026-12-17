import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@kcode/client-runtime/environment";
import { groupIconFallbacks } from "@kcode/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@kcode/contracts";
import { BookOpenIcon, ChevronDownIcon, FolderIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
  SIDEBAR_FOLDER_DOT_CLASS_NAME,
} from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder header. The chevron and the name toggle the folder.
 * The status dot and the hidden count give way to the new-thread button on hover.
 * A null group is the trailing folder for threads in no project: it has no
 * favicon, no new-thread button, and no context menu.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot | null;
  displayName: string;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot | null) => void;
  onNewThread?: ((group: SidebarProjectSnapshot) => void) | undefined;
  onProjectKnowledge?: ((group: SidebarProjectSnapshot) => void) | undefined;
  onContextMenu?:
    | ((
        group: SidebarProjectSnapshot,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  const displayName = group?.displayName ?? props.displayName;
  const rowId = sidebarFolderRowId(group?.projectKey ?? "other");
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const hasHiddenThreads = hiddenThreads.length > 0;
  const dot = hasHiddenThreads
    ? resolveSidebarFolderDot(
        hiddenThreads
          .filter((thread) => thread.settledOverride !== "settled")
          .map((thread) => ({
            ...thread,
            lastVisitedAt: resolveThreadLastVisitedAt(
              thread.lastVisitedAt,
              localLastVisitedAtById[
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
              ],
            ),
          })),
      )
    : null;
  const hasCount = collapsed && hiddenThreads.length > 0;
  const onContextMenu = props.onContextMenu;
  const handleContextMenu =
    group !== null && onContextMenu !== undefined
      ? (event: ReactMouseEvent<HTMLElement>) => {
          event.preventDefault();
          onContextMenu(group, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }
      : undefined;
  const onNewThread = props.onNewThread;
  const onProjectKnowledge = props.onProjectKnowledge;
  return (
    <li data-testid="sidebar-project-folder" className="list-none">
      <div
        className="group/project-folder relative flex h-8 items-center gap-0.5 rounded-md pe-1"
        onContextMenu={handleContextMenu}
      >
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          aria-expanded={!collapsed}
          aria-label={gt`Toggle ${{ title: displayName }}`}
          onClick={() => props.onToggle(group)}
          className="shrink-0"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", collapsed && "-rotate-90")}
          />
        </Button>
        <button
          type="button"
          data-sidebar-row={rowId}
          aria-expanded={!collapsed}
          onClick={() => props.onToggle(group)}
          className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm ps-1 text-start text-sm font-medium text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          {group !== null ? (
            <ProjectFavicon
              project={group}
              fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
              className="size-3.5 shrink-0"
            />
          ) : (
            <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
          )}
          <span className="min-w-0 truncate" dir={textDirection(displayName)}>
            {displayName}
          </span>
        </button>
        {dot || hasCount ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 pe-1",
              group !== null &&
                "group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:me-6",
            )}
          >
            {dot ? (
              <span
                className={cn("size-1.5 shrink-0 rounded-full", SIDEBAR_FOLDER_DOT_CLASS_NAME[dot])}
              >
                <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
              </span>
            ) : null}
            {hasCount ? (
              <span className="text-xs tabular-nums text-sidebar-muted-foreground">
                {hiddenThreads.length}
              </span>
            ) : null}
          </span>
        ) : null}
        {group !== null && (onNewThread !== undefined || onProjectKnowledge !== undefined) ? (
          <span className="absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
            {onProjectKnowledge === undefined ? null : (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    data-sidebar-action-for={rowId}
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Project knowledge`}
                    onClick={() => onProjectKnowledge(group)}
                  />
                }
                label={
                  <>
                    <T>Project knowledge</T>
                  </>
                }
              >
                <BookOpenIcon aria-hidden className="size-3.5" />
              </SharedTooltipTrigger>
            )}
            {onNewThread === undefined ? null : (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    data-sidebar-action-for={rowId}
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`New thread in ${{ project: group.displayName }}`}
                    onClick={() => onNewThread(group)}
                  />
                }
                label={
                  <>
                    <T>
                      New thread in <Var>{group.displayName}</Var>
                    </T>
                  </>
                }
              >
                <PlusIcon aria-hidden className="size-3.5" />
              </SharedTooltipTrigger>
            )}
          </span>
        ) : null}
      </div>
    </li>
  );
});
