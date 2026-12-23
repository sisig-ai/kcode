import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { orderSuiteMembers, visibleSuites } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId, SuiteThread, SuiteUpdateInput } from "@kcode/contracts";
import { SuiteColor } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { part, plural, T, useGT, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  MoreHorizontalIcon,
  PlusIcon,
  SquareKanbanIcon,
} from "lucide-react";
import { Fragment, type MouseEvent as ReactMouseEvent, type ReactNode, useState } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { isSuiteRoutePathname, openSuite } from "../../suiteRoutes";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  sidebarSuiteKey as suiteKey,
  sidebarSuiteMemberKey as memberRowKey,
} from "../Sidebar.logic";
import { SuiteIconDialog, SuiteMark } from "../suites/suiteIcons";
import { openNewSuiteDialog } from "../suites/newSuiteDialogState";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";
import { SidebarProviderFallbackIcon } from "./SidebarThreadRow";
import { SUITE_COLOR_OPTIONS } from "./suiteColors";

export const SIDEBAR_SUITES_EXPANDED_KEY = "kcode:sidebar:suites-expanded";
export const SIDEBAR_SUITES_SECTION_COLLAPSED_KEY = "kcode:sidebar:suites-section-collapsed";
export const SUITES_EXPANDED_SCHEMA = Schema.Array(Schema.String);
export const NO_EXPANDED_SUITES: ReadonlyArray<string> = [];

const isSuiteColor = Schema.is(SuiteColor);

function openSuiteWiki(
  router: ReturnType<typeof useRouter>,
  suite: Pick<ScopedSuite, "environmentId" | "id">,
): void {
  void router.navigate({
    to: "/suites/$environmentId/$suiteId/wiki",
    params: { environmentId: suite.environmentId, suiteId: suite.id },
  });
}

function openSuiteKanban(
  router: ReturnType<typeof useRouter>,
  suite: Pick<ScopedSuite, "environmentId" | "id">,
): void {
  void router.navigate({
    to: "/suites/$environmentId/$suiteId/kanban",
    params: { environmentId: suite.environmentId, suiteId: suite.id },
  });
}

export function SidebarSuitesSection({
  environmentId,
  suites,
  expandedSuiteKeys,
  onToggleSuite,
  sectionCollapsed,
  onToggleSection,
  openThreadKey,
  memberThreadByKey,
  renderMemberThread,
}: {
  /** Where a new Suite goes: the same environment new threads default to. */
  readonly environmentId: EnvironmentId | null;
  readonly suites: ReadonlyArray<ScopedSuite>;
  /** Lifted to the sidebar, which orders its rows and keyboard traversal the same way. */
  readonly expandedSuiteKeys: ReadonlyArray<string>;
  readonly onToggleSuite: (suiteKey: string) => void;
  readonly sectionCollapsed: boolean;
  readonly onToggleSection: () => void;
  /** The open thread, so a collapsed Suite row can show that it holds it. */
  readonly openThreadKey: string | null;
  readonly memberThreadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly renderMemberThread: (thread: EnvironmentThreadShell, suite: ScopedSuite) => ReactNode;
}) {
  const gt = useGT();
  const showArchived = useClientSettings((settings) => settings.showArchivedSuites);
  const showSettled = useClientSettings((settings) => settings.showSettledSuiteThreads);
  const expanded = new Set(expandedSuiteKeys);
  const visible = visibleSuites(suites, { showArchived });
  const canCreate = useAtomValue(suiteCommands.createSuite.permissionAtom(environmentId));

  return (
    <>
      <li
        className="group/suites-header relative mx-0.5 mt-3 flex h-8 items-center gap-1"
        data-testid="sidebar-suites-header"
      >
        <button
          type="button"
          aria-expanded={!sectionCollapsed}
          onClick={onToggleSection}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md ps-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              sectionCollapsed && "-rotate-90",
            )}
          />
          <span className="min-w-0 truncate text-xs font-medium text-sidebar-muted-foreground">
            <T>Suites</T>
          </span>
        </button>
        <span className="flex shrink-0 items-center gap-1 opacity-0 focus-within:opacity-100 group-hover/suites-header:opacity-100 pointer-coarse:opacity-100">
          <SidebarHeaderIconButton
            label={gt`New Suite`}
            disabled={!canCreate}
            onClick={openNewSuiteDialog}
            className="size-6"
          >
            <PlusIcon />
          </SidebarHeaderIconButton>
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-micro" variant="ghost-muted" aria-label={gt`Suite options`} />
              }
            >
              <MoreHorizontalIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuCheckboxItem
                checked={showArchived}
                onCheckedChange={(next) => {
                  void updateClientSettings({ showArchivedSuites: next === true });
                }}
              >
                <T>Show archived suites</T>
              </MenuCheckboxItem>
              <MenuCheckboxItem
                checked={showSettled}
                onCheckedChange={(next) => {
                  void updateClientSettings({ showSettledSuiteThreads: next === true });
                }}
              >
                <T>Show settled threads in a suite</T>
              </MenuCheckboxItem>
            </MenuPopup>
          </Menu>
        </span>
      </li>
      {sectionCollapsed
        ? null
        : visible.map((suite) => {
            const isExpanded = expanded.has(suiteKey(suite));
            const members = isExpanded
              ? orderSuiteMembers(suite.members, memberThreadByKey, { showSettled })
              : [];
            return (
              <Fragment key={suiteKey(suite)}>
                <SuiteRow
                  suite={suite}
                  expanded={isExpanded}
                  openThreadKey={openThreadKey}
                  onToggle={() => onToggleSuite(suiteKey(suite))}
                />
                {!isExpanded ? null : (
                  <>
                    {suite.kanban !== undefined ? <SuiteKanbanRow suite={suite} /> : null}
                    {suite.wiki?.enabled === true ? <SuiteWikiRow suite={suite} /> : null}
                    {suite.members.length === 0 ? (
                      <li className="list-none py-0.5 ps-5.5 text-xs text-sidebar-muted-foreground">
                        <T>No threads yet</T>
                      </li>
                    ) : members.length === 0 ? (
                      <li className="list-none py-0.5 ps-5.5 text-xs text-sidebar-muted-foreground">
                        <T>No active threads</T>
                      </li>
                    ) : (
                      members.map((member) => {
                        const key = memberRowKey(member);
                        const thread = memberThreadByKey.get(key);
                        return thread === undefined ? (
                          <SuiteMemberFallbackRow
                            key={key}
                            member={member}
                            suiteId={suite.id}
                            suiteEnvironmentId={suite.environmentId}
                          />
                        ) : (
                          <Fragment key={key}>{renderMemberThread(thread, suite)}</Fragment>
                        );
                      })
                    )}
                  </>
                )}
              </Fragment>
            );
          })}
      {sectionCollapsed || visible.length === 0 ? null : (
        // Shelf sections mark their own group; a Suite's rows need the gap their header gives them.
        <li aria-hidden className="h-1 list-none" />
      )}
    </>
  );
}

function SuiteWikiRow({ suite }: { readonly suite: ScopedSuite }) {
  const router = useRouter();
  const wikiPath = `/suites/${encodeURIComponent(suite.environmentId)}/${encodeURIComponent(suite.id)}/wiki`;
  const isCurrent = useRouterState({
    select: (state) => state.location.pathname.startsWith(wikiPath),
  });
  const pageCount = suite.wiki?.pageCount ?? 0;

  return (
    <li className="list-none py-0.5 ps-5.5" data-testid="sidebar-suite-wiki-row">
      <button
        type="button"
        aria-current={isCurrent ? "page" : undefined}
        onClick={() => openSuiteWiki(router, suite)}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          isCurrent
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <BookOpenIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <T>Wiki</T>
        </span>
        <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
          {pageCount}
        </span>
      </button>
    </li>
  );
}

function SuiteKanbanRow({ suite }: { readonly suite: ScopedSuite }) {
  const router = useRouter();
  const kanbanPath = `/suites/${encodeURIComponent(suite.environmentId)}/${encodeURIComponent(suite.id)}/kanban`;
  const isCurrent = useRouterState({
    select: (state) => state.location.pathname.startsWith(kanbanPath),
  });
  const counts = suite.kanban?.counts;
  const openCount = counts === undefined ? 0 : counts.todo + counts.in_progress + counts.blocked;

  return (
    <li className="list-none py-0.5 ps-5.5" data-testid="sidebar-suite-kanban-row">
      <button
        type="button"
        aria-current={isCurrent ? "page" : undefined}
        onClick={() => openSuiteKanban(router, suite)}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          isCurrent
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <SquareKanbanIcon aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <T>Kanban</T>
        </span>
        <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
          {openCount}
        </span>
      </button>
    </li>
  );
}

function SuiteRow({
  suite,
  expanded,
  openThreadKey,
  onToggle,
}: {
  readonly suite: ScopedSuite;
  readonly expanded: boolean;
  readonly openThreadKey: string | null;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(suite.environmentId));
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const suiteRouteActive = useRouterState({
    select: (state) => isSuiteRoutePathname(state.location.pathname, suite),
  });
  // Collapsing a Suite hides its member rows; its row still says where the open thread lives.
  const containsOpenThread =
    !expanded &&
    openThreadKey !== null &&
    suite.members.some((member) => memberRowKey(member) === openThreadKey);
  const active = suiteRouteActive || containsOpenThread;
  const archived = suite.archivedAt !== null;
  const needsYouCount = suite.needsYou.length;
  const needsYouLabel =
    needsYouCount > 0
      ? gt`${plural(
          { count: needsYouCount },
          {
            one: part`${{ count: needsYouCount }} needs your input`,
            other: part`${{ count: needsYouCount }} need your input`,
          },
        )}`
      : null;
  const [iconDialogOpen, setIconDialogOpen] = useState(false);

  const applyUpdate = async (input: Pick<SuiteUpdateInput, "archived" | "color" | "icon">) => {
    const result = await updateSuite({
      environmentId: suite.environmentId,
      input: { suiteId: suite.id, ...input },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Failed to update the Suite`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? gt`An error occurred.`,
      });
    }
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api || !canUpdate) return;
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            archived
              ? { id: "unarchive", label: gt`Unarchive suite` }
              : { id: "archive", label: gt`Archive suite`, icon: "archive" as const },
            {
              id: "color",
              label: gt`Color`,
              children: SUITE_COLOR_OPTIONS.map((option) => ({
                id: `color:${option.value}`,
                label: messages(option.label),
                checked: suite.color === option.value,
              })),
            },
            { id: "icon", label: gt`Icon…` },
          ],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (clicked.value === "archive" || clicked.value === "unarchive") {
        await applyUpdate({ archived: clicked.value === "archive" });
        return;
      }
      if (clicked.value === "icon") {
        setIconDialogOpen(true);
        return;
      }
      const color = clicked.value.startsWith("color:")
        ? clicked.value.slice("color:".length)
        : undefined;
      if (color !== undefined && isSuiteColor(color)) {
        await applyUpdate({ color });
      }
    })();
  };

  return (
    <>
      <li className="list-none" data-testid="sidebar-suite-row">
        <div
          className={cn(
            "group/suite-row relative flex h-8 items-center gap-0.5 rounded-md pe-1",
            archived && "opacity-60",
            active &&
              "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
          )}
          onContextMenu={handleContextMenu}
        >
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            aria-expanded={expanded}
            aria-label={gt`Toggle ${{ title: suite.title }}`}
            onClick={onToggle}
            className="shrink-0"
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => openSuite(router, suite)}
            className={cn(
              "flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm ps-1 text-start text-sm font-medium text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              !active && "hover:bg-sidebar-row-hover",
            )}
          >
            <SuiteMark suite={suite} attention={suite.needsYou.length > 0} />
            <span className="min-w-0 truncate">{suite.title}</span>
            {archived ? (
              <span className="shrink-0 text-2xs font-normal text-sidebar-muted-foreground">
                <T>Archived</T>
              </span>
            ) : null}
          </button>
          {needsYouLabel !== null ? (
            <span className="inline-flex shrink-0 items-center pe-1 group-hover/suite-row:invisible group-focus-within/suite-row:invisible pointer-coarse:invisible">
              <span
                aria-hidden
                className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning/20 px-1 text-2xs font-medium text-warning-foreground tabular-nums"
              >
                {needsYouCount}
              </span>
              <span className="sr-only">{needsYouLabel}</span>
            </span>
          ) : null}
          <span className="absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover/suite-row:opacity-100 pointer-coarse:opacity-100">
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ title: suite.title }}`}
              onClick={() => openSuite(router, suite)}
            >
              <PlusIcon aria-hidden className="size-3.5" />
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Suite actions`}
                  />
                }
              >
                <MoreHorizontalIcon aria-hidden className="size-3.5" />
              </MenuTrigger>
              <MenuPopup align="end">
                {suite.wiki !== undefined ? (
                  <MenuItem onClick={() => openSuiteWiki(router, suite)}>{gt`Open Wiki`}</MenuItem>
                ) : null}
                <MenuItem
                  disabled={!canUpdate}
                  onClick={() => void applyUpdate({ archived: !archived })}
                >
                  {archived ? gt`Unarchive suite` : gt`Archive suite`}
                </MenuItem>
                <MenuSub>
                  <MenuSubTrigger disabled={!canUpdate}>{gt`Color`}</MenuSubTrigger>
                  <MenuSubPopup>
                    <MenuRadioGroup
                      value={suite.color}
                      onValueChange={(value) => {
                        if (isSuiteColor(value)) void applyUpdate({ color: value });
                      }}
                    >
                      {SUITE_COLOR_OPTIONS.map((option) => (
                        <MenuRadioItem
                          key={option.value}
                          value={option.value}
                          disabled={!canUpdate}
                        >
                          {messages(option.label)}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                  </MenuSubPopup>
                </MenuSub>
                <MenuItem disabled={!canUpdate} onClick={() => setIconDialogOpen(true)}>
                  {gt`Icon…`}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </span>
        </div>
      </li>
      {iconDialogOpen ? (
        <SuiteIconDialog
          suite={suite}
          open
          onOpenChange={setIconDialogOpen}
          onSelect={(icon) => void applyUpdate({ icon })}
        />
      ) : null}
    </>
  );
}

/** A member on a machine this client cannot read yet: its title is all the Suite stored. */
function SuiteMemberFallbackRow({
  member,
  suiteId,
  suiteEnvironmentId,
}: {
  readonly member: SuiteThread;
  readonly suiteId: SuiteId;
  readonly suiteEnvironmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const removeThread = useAtomCommand(suiteCommands.removeSuiteThread, { reportFailure: false });
  const canRemove = useAtomValue(
    suiteCommands.removeSuiteThread.permissionAtom(suiteEnvironmentId),
  );
  const className = cn(
    "flex h-7 w-full cursor-pointer items-center gap-1.5 truncate rounded-sm px-2 text-start text-sm text-secondary-label hover:bg-sidebar-row-hover hover:text-foreground",
    member.settled === true && "opacity-70",
  );

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    const api = readLocalApi();
    if (!api) return;
    void (async () => {
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            {
              id: "remove-from-suite",
              label: gt`Remove from Suite`,
              disabled: !canRemove,
            },
          ],
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      const result = await removeThread({
        environmentId: suiteEnvironmentId,
        input: {
          suiteId,
          environmentId: member.environmentId,
          threadId: member.threadId,
        },
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt`Couldn't remove that thread from this Suite.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
    })();
  };

  return (
    <li
      className="list-none py-0.5 ps-5.5"
      data-thread-item={memberRowKey(member)}
      onContextMenu={handleContextMenu}
    >
      <button
        type="button"
        className={className}
        onClick={() => {
          if (member.environmentId === suiteEnvironmentId) {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(member),
            });
            return;
          }
          void navigate({
            to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
            params: linkedThreadRouteParams({
              viaEnvironmentId: suiteEnvironmentId,
              environmentId: member.environmentId,
              threadId: member.threadId,
            }),
          });
        }}
      >
        <span aria-hidden className="pointer-events-none inline-flex shrink-0 items-center">
          <SidebarProviderFallbackIcon />
        </span>
        <span className="min-w-0 truncate">{member.title}</span>
      </button>
    </li>
  );
}
