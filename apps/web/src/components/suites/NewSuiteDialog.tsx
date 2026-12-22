import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  SUITE_GOAL_MAX_LENGTH,
  SUITE_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type SuiteIcon,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSuite } from "../../suiteRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { SuiteIconGrid } from "./suiteIcons";

export function NewSuiteDialog({
  open,
  environmentId,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const titleId = useId();
  const goalId = useId();
  const createSuite = useAtomCommand(suiteCommands.createSuite, { reportFailure: false });
  const canCreate = useAtomValue(suiteCommands.createSuite.permissionAtom(environmentId));
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [icon, setIcon] = useState<SuiteIcon | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const trimmedTitle = title.trim();
  const canSubmit = environmentId !== null && canCreate && trimmedTitle.length > 0 && !pending;

  const submit = async () => {
    if (!canSubmit || environmentId === null) return;
    setPending(true);
    setError(null);
    const result = await createSuite({
      environmentId,
      input: { title: trimmedTitle, goal: goal.trim(), ...(icon === null ? {} : { icon }) },
    });
    setPending(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not create the Suite`,
      );
      return;
    }
    setTitle("");
    setGoal("");
    setIcon(null);
    onOpenChange(false);
    openSuite(router, { environmentId, id: result.value.id });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Create a Suite</T>
          </DialogTitle>
          <DialogDescription>
            <T>A Suite is a goal with its own agent, threads, memory and shared artifacts.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-1.5">
            <label className="text-muted-foreground text-xs" htmlFor={titleId}>
              <T>Title</T>
            </label>
            <Input
              id={titleId}
              value={title}
              maxLength={SUITE_TITLE_MAX_LENGTH}
              onChange={(event) => setTitle(event.currentTarget.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-muted-foreground text-xs" htmlFor={goalId}>
              <T>Goal</T>
            </label>
            <Textarea
              id={goalId}
              value={goal}
              rows={4}
              maxLength={SUITE_GOAL_MAX_LENGTH}
              placeholder={gt`What should this Suite get done?`}
              onChange={(event) => setGoal(event.currentTarget.value)}
            />
          </div>
          <SuiteIconGrid color="blue" value={icon} onChange={setIcon} />
          {error === null ? null : (
            <p role="alert" className="text-destructive-foreground text-sm">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() => {
              void submit();
            }}
          >
            <T>Create</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
