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
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { Fragment, type MouseEvent as ReactMouseEvent, type ReactNode, useState } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { isSuiteRoutePathname, openSuite } from "../../suiteRoutes";
import {
  sidebarSuiteKey as suiteKey,
  sidebarSuiteMemberKey as memberRowKey,
} from "../Sidebar.logic";
import { SuiteIconDialog, SuiteMark } from "../suites/suiteIcons";
import { openNewSuiteDialog } from "../suites/newSuiteDialogState";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";
import { SUITE_COLOR_OPTIONS } from "./suiteColors";

export const SIDEBAR_SUITES_EXPANDED_KEY = "kcode:sidebar:suites-expanded";
export const SUITES_EXPANDED_SCHEMA = Schema.Array(Schema.String);
export const NO_EXPANDED_SUITES: ReadonlyArray<string> = [];

const isSuiteColor = Schema.is(SuiteColor);

export function SidebarSuitesSection({
  environmentId,
  suites,
  expandedSuiteKeys,
  onToggleSuite,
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
        className="relative mx-0.5 flex h-8 items-center gap-1"
        data-testid="sidebar-suites-header"
      >
        <span className="min-w-0 truncate ps-2 text-xs font-medium text-sidebar-muted-foreground">
          <T>Suites</T>
        </span>
        <span aria-hidden className="h-px min-w-2 flex-1 bg-sidebar-border/50" />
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
      </li>
      {visible.map((suite) => {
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
            {!isExpanded ? null : suite.members.length === 0 ? (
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
          </Fragment>
        );
      })}
      {visible.length === 0 ? null : (
        // Shelf sections mark their own group; a Suite's rows need the gap their header gives them.
        <li aria-hidden className="h-1 list-none" />
      )}
    </>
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
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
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
            "group/suite-row flex h-8 items-center gap-0.5 rounded-md pe-1",
            archived && "opacity-60",
            active &&
              "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
          )}
          onContextMenu={handleContextMenu}
        >
          <button
            type="button"
            aria-current={active ? "page" : undefined}
            onClick={() => openSuite(router, suite)}
            className={cn(
              "flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm ps-2 text-start text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              active
                ? "text-sidebar-foreground"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover group-hover/suite-row:text-sidebar-foreground",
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
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            aria-expanded={expanded}
            aria-label={gt`Toggle ${{ title: suite.title }}`}
            onClick={onToggle}
          >
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3.5 transition-transform", !expanded && "-rotate-90")}
            />
          </Button>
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
  const className =
    "flex h-7 w-full items-center truncate rounded-sm px-2.5 text-start text-sm text-secondary-label";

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
    <li className="list-none py-0.5 ps-5.5" onContextMenu={handleContextMenu}>
      {member.environmentId === suiteEnvironmentId ? (
        <span className={className}>{member.title}</span>
      ) : (
        <button
          type="button"
          className={cn(
            className,
            "cursor-pointer hover:bg-sidebar-row-hover hover:text-foreground",
          )}
          onClick={() =>
            void navigate({
              to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
              params: linkedThreadRouteParams({
                viaEnvironmentId: suiteEnvironmentId,
                environmentId: member.environmentId,
                threadId: member.threadId,
              }),
            })
          }
        >
          {member.title}
        </button>
      )}
    </li>
  );
}
