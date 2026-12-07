import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import {
  SUITE_GOAL_MAX_LENGTH,
  SUITE_INSTRUCTIONS_MAX_LENGTH,
  SUITE_TITLE_MAX_LENGTH,
  type EnvironmentId,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { BotIcon, MoreHorizontalIcon, PanelRightIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "~/env";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SuiteAutonomyDialog } from "./SuiteAutonomyDialog";

export function SuiteHeader({
  environmentId,
  suite,
  detailsOpen,
  onToggleDetails,
  detailsTabs,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly detailsOpen: boolean;
  readonly onToggleDetails: () => void;
  readonly detailsTabs: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuite.permissionAtom(environmentId));
  const [editing, setEditing] = useState(false);
  const [autonomyOpen, setAutonomyOpen] = useState(false);
  const archived = suite.archivedAt !== null;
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
    <WorkspacePageHeader electron={isElectron} className="relative gap-2 bg-background">
      <div className="flex min-w-40 flex-1 flex-col justify-center">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="min-w-0 truncate font-medium text-sm text-foreground">{suite.title}</h1>
          {archived ? (
            <Badge size="sm" variant="outline">
              <T>Archived</T>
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
              disabled={!canUpdate}
              onClick={() => setEditing(true)}
              aria-label={gt`Add goal`}
            >
              <T>Add goal</T>
            </InlineButton>
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
        <span
          className="hidden shrink-0 text-muted-foreground text-xs @min-[1280px]/suite:inline"
          data-suite-autonomy-status
        >
          {autonomyStatus}
        </span>
        {autonomy.enabled ? (
          <Button
            variant="ghost"
            size="xs"
            disabled={!canUpdate}
            onClick={() => void setAutonomyPaused(!autonomy.paused)}
          >
            {autonomy.paused ? <T>Resume</T> : <T>Pause</T>}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="xs"
          disabled={!canUpdate}
          aria-haspopup="dialog"
          onClick={() => setAutonomyOpen(true)}
        >
          <BotIcon />
          <T>Autonomy</T>
        </Button>
        {detailsTabs}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Details`}
          aria-pressed={detailsOpen}
          className="hidden @max-[899px]/suite:inline-flex"
          onClick={onToggleDetails}
        >
          <PanelRightIcon />
        </Button>
        <Menu>
          <MenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label={gt`Suite actions`} />}
          >
            <MoreHorizontalIcon />
          </MenuTrigger>
          <MenuPopup align="end" width="content">
            <MenuItem disabled={!canUpdate} onClick={() => setEditing(true)}>
              <MenuItemLabel>
                <T>Edit suite</T>
              </MenuItemLabel>
            </MenuItem>
            <MenuItem disabled={!canUpdate} onClick={() => void setArchived(!archived)}>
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
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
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
