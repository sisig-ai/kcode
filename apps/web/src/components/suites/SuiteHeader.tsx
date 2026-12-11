import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import {
  SUITE_GOAL_MAX_LENGTH,
  SUITE_INSTRUCTIONS_MAX_LENGTH,
  SUITE_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type SuiteIcon,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { BotIcon, MoreHorizontalIcon, PanelRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { isStandby, useSuiteLease } from "../../state/controlPlane";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SuiteAutonomyDialog } from "./SuiteAutonomyDialog";
import { useMachineLabel } from "./suiteLease";
import { SuiteBackgroundCheckControl } from "./SuiteBackgroundCheckControl";
import { SuiteSlugField } from "./SuiteSlugField";
import { knownSuiteIcon, SuiteIconGrid, SuiteMark } from "./suiteIcons";

export function SuiteHeader({
  environmentId,
  suite,
  detailsOpen,
  onToggleDetails,
  viewActions,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  /** null: the details pane follows the width (inline when wide, closed when narrow). */
  readonly detailsOpen: boolean | null;
  readonly onToggleDetails?: (() => void) | undefined;
  readonly viewActions?: ReactNode | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(environmentId));
  const [editing, setEditing] = useState(false);
  const [autonomyOpen, setAutonomyOpen] = useState(false);
  const archived = suite.archivedAt !== null;
  const lease = useSuiteLease(environmentId, suite.id);
  const machineLabel = useMachineLabel(environmentId);
  // A standby or sealed copy is read-only here; the server refuses these writes anyway.
  const readOnly = lease !== null && isStandby(lease);
  const canWrite = canUpdate && !readOnly;
  // An older server sends no wiki or kanban field, so it gets no view switch for that view.
  const wikiEnabled = suite.wiki !== undefined;
  const kanbanEnabled = suite.kanban !== undefined;
  const view = /\/kanban(?:\/|$)/u.test(pathname)
    ? "kanban"
    : /\/wiki(?:\/|$)/u.test(pathname)
      ? "wiki"
      : "chat";
  const openView = (next: "chat" | "kanban" | "wiki") => {
    if (next === "chat") {
      void navigate({
        to: "/suites/$environmentId/$suiteId",
        params: { environmentId, suiteId: suite.id },
      });
      return;
    }
    if (next === "kanban") {
      void navigate({
        to: "/suites/$environmentId/$suiteId/kanban",
        params: { environmentId, suiteId: suite.id },
      });
      return;
    }
    void navigate({
      to: "/suites/$environmentId/$suiteId/wiki",
      params: { environmentId, suiteId: suite.id },
    });
  };
  const ownership =
    lease === null || lease.state === "active"
      ? null
      : lease.state === "standby"
        ? {
            label: gt`Active on ${{ machine: machineLabel(lease.ownerEnvironmentId) }}`,
            variant: "outline" as const,
          }
        : lease.state === "draining"
          ? { label: gt`Moving`, variant: "warning" as const }
          : { label: gt`Locked`, variant: "error" as const };
  // A Suite from an older server may not carry autonomy yet.
  const autonomy = suite.autonomy;
  const autonomyStatus = !autonomy.enabled
    ? gt`Background: off`
    : autonomy.paused
      ? gt`Background: paused`
      : gt`Background: on · ${{ turns: autonomy.turnsToday }} of ${{ limit: autonomy.dailyLimit }} today`;

  const setAutonomyPaused = async (paused: boolean) => {
    const result = await updateSuite({
      environmentId,
      input: { suiteId: suite.id, autonomy: { paused } },
    });
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: paused
        ? gt`Couldn't pause this Suite's background work.`
        : gt`Couldn't resume this Suite's background work.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  const setArchived = async (next: boolean) => {
    const result = await updateSuite({
      environmentId,
      input: { suiteId: suite.id, archived: next },
    });
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: next ? gt`Couldn't archive this Suite.` : gt`Couldn't unarchive this Suite.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={false}
      className={cn(
        "relative gap-3 bg-background",
        // The details pane holds the window's top-right corner whenever it is inline.
        isElectron &&
          (detailsOpen === false
            ? "wco:pr-(--workspace-native-controls-inset)"
            : "@max-[899px]/suite:wco:pr-(--workspace-native-controls-inset)"),
      )}
    >
      <div className="flex min-w-24 flex-1 flex-col justify-center">
        <div className="flex min-w-0 items-center gap-2">
          <WorkspaceBreadcrumb ariaLabel={gt`Suite breadcrumb`}>
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>
                <T>Suites</T>
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current={view === "chat"}>
              <h1 className="flex min-w-0 items-center gap-1.5">
                <SuiteMark suite={suite} />
                <WorkspaceBreadcrumbText>{suite.title}</WorkspaceBreadcrumbText>
              </h1>
            </WorkspaceBreadcrumbItem>
            {view === "wiki" || view === "kanban" ? (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current>
                  <WorkspaceBreadcrumbText>
                    {view === "wiki" ? <T>Wiki</T> : <T>Kanban</T>}
                  </WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbItem>
              </>
            ) : null}
          </WorkspaceBreadcrumb>
          {archived ? (
            <Badge size="sm" variant="outline">
              <T>Archived</T>
            </Badge>
          ) : null}
          {ownership !== null ? (
            <Badge size="sm" variant={ownership.variant}>
              {ownership.label}
            </Badge>
          ) : null}
        </div>
        {suite.goal.length > 0 ? (
          <SharedTooltipTrigger
            render={<p className="min-w-0 max-w-xl truncate text-muted-foreground text-xs" />}
            label={suite.goal}
            side="bottom"
            align="start"
          >
            {suite.goal}
          </SharedTooltipTrigger>
        ) : (
          <p className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs">
            <T>No goal yet</T>
            <InlineButton
              tone="muted"
              disabled={!canWrite}
              onClick={() => setEditing(true)}
              aria-label={gt`Add goal`}
            >
              <T>Add goal</T>
            </InlineButton>
          </p>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 [-webkit-app-region:no-drag]">
        {wikiEnabled || kanbanEnabled ? (
          <ToggleGroup
            aria-label={gt`Suite view`}
            variant="segmented"
            value={[view]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "chat" || value === "kanban" || value === "wiki") openView(value);
            }}
          >
            <Toggle value="chat">
              <T>Chat</T>
            </Toggle>
            {kanbanEnabled ? (
              <Toggle value="kanban">
                <T>Kanban</T>
              </Toggle>
            ) : null}
            {wikiEnabled ? (
              <Toggle value="wiki">
                <T>Wiki</T>
              </Toggle>
            ) : null}
          </ToggleGroup>
        ) : null}
        {viewActions}
        <SharedTooltipTrigger
          render={<div className="flex h-6 shrink-0 items-center gap-2 px-1.5" />}
          label={autonomyStatus}
          side="bottom"
        >
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              !autonomy.enabled
                ? "bg-muted-foreground/40"
                : autonomy.paused
                  ? "bg-warning"
                  : "bg-success",
            )}
            data-suite-autonomy-dot={!autonomy.enabled ? "off" : autonomy.paused ? "paused" : "on"}
          />
          <span
            className="hidden text-muted-foreground text-xs tabular-nums @min-[680px]/suite-main:inline"
            data-suite-autonomy-status
          >
            {autonomyStatus}
          </span>
        </SharedTooltipTrigger>
        <SuiteBackgroundCheckControl environmentId={environmentId} suite={suite} />
        {autonomy.enabled ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={!canWrite}
            onClick={() => void setAutonomyPaused(!autonomy.paused)}
          >
            {autonomy.paused ? <T>Resume</T> : <T>Pause</T>}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="xs"
          disabled={!canWrite}
          aria-haspopup="dialog"
          onClick={() => setAutonomyOpen(true)}
        >
          <BotIcon />
          <T>Autonomy</T>
        </Button>
        <Separator orientation="vertical" className="mx-1 h-4" />
        {onToggleDetails === undefined ? null : (
          <div className="relative flex">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Details`}
              aria-expanded={detailsOpen ?? undefined}
              onClick={onToggleDetails}
            >
              <PanelRightIcon />
            </Button>
            {suite.needsYou.length > 0 ? (
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-warning ring-2 ring-background",
                  detailsOpen === null
                    ? "@min-[900px]/suite:hidden"
                    : detailsOpen
                      ? "hidden"
                      : null,
                )}
                data-suite-needs-you-cue=""
              />
            ) : null}
          </div>
        )}
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label={gt`Suite actions`} />}
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end" width="content">
            <MenuItem disabled={!canWrite} onClick={() => setEditing(true)}>
              <MenuItemLabel>
                <T>Edit suite</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuItem disabled={!canWrite} onClick={() => void setArchived(!archived)}>
              <MenuItemLabel>
                {archived ? <T>Unarchive suite</T> : <T>Archive suite</T>}
              </MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>

      {editing ? (
        <SuiteEditDialog
          environmentId={environmentId}
          suite={suite}
          onClose={() => setEditing(false)}
        />
      ) : null}
      {autonomyOpen ? (
        <SuiteAutonomyDialog
          environmentId={environmentId}
          suite={suite}
          onClose={() => setAutonomyOpen(false)}
        />
      ) : null}
    </WorkspacePageHeader>
  );
}

function SuiteEditDialog({
  environmentId,
  suite,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const [title, setTitle] = useState(suite.title);
  const [goal, setGoal] = useState(suite.goal);
  const [instructions, setInstructions] = useState(suite.instructions);
  const [icon, setIcon] = useState<SuiteIcon | null>(knownSuiteIcon(suite.icon));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const initialIcon = knownSuiteIcon(suite.icon);
  const trimmedTitle = title.trim();
  const canSave = trimmedTitle.length > 0 && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    const result = await updateSuite({
      environmentId,
      input: {
        suiteId: suite.id,
        title: trimmedTitle,
        goal: goal.trim(),
        instructions: instructions.trim(),
        ...(icon !== initialIcon ? { icon } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      onClose();
      return;
    }
    const error = squashAtomCommandFailure(result);
    setFailure(thrownErrorMessage(error, m) ?? m(msg("I couldn't save this Suite.")));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Edit suite</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5">
            <span className="font-medium text-sm text-foreground">
              <T>Title</T>
            </span>
            <Input
              value={title}
              maxLength={SUITE_TITLE_MAX_LENGTH}
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <SuiteSlugField environmentId={environmentId} suite={suite} disabled={busy} />
          <SuiteIconGrid color={suite.color} value={icon} onChange={setIcon} />
          <label className="flex flex-col gap-1.5">
            <span className="font-medium text-sm text-foreground">
              <T>Goal</T>
            </span>
            <Textarea
              value={goal}
              rows={5}
              maxLength={SUITE_GOAL_MAX_LENGTH}
              placeholder={gt`What should this Suite get done?`}
              onChange={(event) => setGoal(event.target.value)}
            />
          </label>
          <div className="flex flex-col gap-1.5">
            <label className="flex flex-col gap-1.5">
              <span className="font-medium text-sm text-foreground">
                <T>Instructions</T>
              </span>
              <Textarea
                value={instructions}
                rows={6}
                maxLength={SUITE_INSTRUCTIONS_MAX_LENGTH}
                placeholder={gt`Rules this Suite's agent always follows, such as "Never merge on Fridays."`}
                onChange={(event) => setInstructions(event.target.value)}
              />
            </label>
            <p className="text-muted-foreground text-xs">
              <T>The Suite's agent reads these in every turn. Facts it learns stay in Memories.</T>
            </p>
          </div>
          {failure !== null ? <p className="text-destructive text-xs">{failure}</p> : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={!canSave} onClick={() => void save()}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
