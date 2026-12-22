import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  ControlPlaneLease,
  ControlPlanePreflight,
  ControlPlaneScopeId,
  ControlPlaneTransfer,
  EnvironmentId,
} from "@kcode/contracts";
import { mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import { LockIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { controlPlaneCommands, useControlPlaneSnapshot } from "~/state/controlPlane";
import { useEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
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
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

export type MachineLabel = (environmentId: EnvironmentId, peerLabel?: string | null) => string;

/**
 * The machine's name as the user knows it: the peer's own label when a listing supplied one, else
 * the name the viewed server holds for its linked machines, else the saved environment label, else
 * its id. The owner of a Suite is usually linked server-to-server, so the client never saved it.
 */
export function useMachineLabel(viewedEnvironmentId: EnvironmentId): MachineLabel {
  const { environments } = useEnvironments();
  const machines = useControlPlaneSnapshot(viewedEnvironmentId).machines;
  const saved = new Map<string, string>();
  for (const environment of environments) {
    if (environment.label.length > 0) saved.set(environment.environmentId, environment.label);
  }
  const linked = new Map<string, string>();
  for (const machine of machines) {
    const label = machine.label.trim();
    if (label.length > 0) linked.set(machine.environmentId, label);
  }
  return (environmentId, peerLabel) => {
    const named = peerLabel?.trim();
    if (named !== undefined && named.length > 0) return named;
    return linked.get(environmentId) ?? saved.get(environmentId) ?? environmentId;
  };
}

/** The machine a move is heading to, or the owner when no move is under way. */
export function transferTargetEnvironmentId(lease: ControlPlaneLease): EnvironmentId {
  return lease.transferPeerEnvironmentId ?? lease.ownerEnvironmentId;
}

export function controlPlaneTransferStatusLabel(
  transfer: Pick<ControlPlaneTransfer, "status" | "error">,
  resolve: MessageResolver = mSource,
): string {
  switch (transfer.status) {
    case "preparing":
      return resolve(msg("Preparing"));
    case "waiting_for_turn":
      return resolve(msg("Waiting for the running turn"));
    case "sealing":
      return resolve(msg("Sealing"));
    case "exporting":
      return resolve(msg("Copying"));
    case "importing":
      return resolve(msg("Importing"));
    case "committing":
      return resolve(msg("Committing"));
    case "done":
      return resolve(msg("Done"));
    case "failed":
      return transfer.error === null || transfer.error.length === 0
        ? resolve(msg("Failed"))
        : resolve(msg`Failed: ${{ error: transfer.error }}`);
    case "aborted":
      return resolve(msg("Cancelled"));
  }
}

export interface TransplantRequest {
  /** The machine that runs the move and takes the Suite. */
  readonly environmentId: EnvironmentId;
  readonly scopeId: ControlPlaneScopeId;
  readonly suiteTitle: string;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceLabel: string;
}

export interface ForceUnlockRequest {
  readonly environmentId: EnvironmentId;
  readonly scopeId: ControlPlaneScopeId;
  readonly suiteTitle: string;
}

/**
 * The move dialog: asks the server whether this machine may take the Suite, names every blocker
 * it cannot fix, and starts the move. The Suite stays where it is until the source lets go.
 */
export function TransplantHereDialog({
  request,
  onClose,
  onStarted,
}: {
  readonly request: TransplantRequest | null;
  readonly onClose: () => void;
  readonly onStarted: () => void;
}) {
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {request ? (
        <TransplantHereDialogBody
          key={`${request.environmentId}:${request.scopeId}`}
          request={request}
          onClose={onClose}
          onStarted={onStarted}
        />
      ) : null}
    </Dialog>
  );
}

function TransplantHereDialogBody({
  request,
  onClose,
  onStarted,
}: {
  readonly request: TransplantRequest;
  readonly onClose: () => void;
  readonly onStarted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const preflightCommand = useAtomCommand(controlPlaneCommands.preflight, {
    reportFailure: false,
  });
  const transplant = useAtomCommand(controlPlaneCommands.transplantHere, {
    reportFailure: false,
  });
  const canTransplant = useAtomValue(
    controlPlaneCommands.transplantHere.permissionAtom(request.environmentId),
  );
  const [preflight, setPreflight] = useState<ControlPlanePreflight | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- asks the server whether the move can start when the dialog opens
  useEffect(() => {
    let active = true;
    void preflightCommand({
      environmentId: request.environmentId,
      input: {
        scopeId: request.scopeId,
        sourceEnvironmentId: request.sourceEnvironmentId,
      },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setPreflight(result.value);
        return;
      }
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not check whether the move can start.")),
      );
    });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The command handle is a new closure each render; the dialog asks once for its own move.
  }, [request.environmentId, request.scopeId, request.sourceEnvironmentId]);

  const confirm = async (): Promise<void> => {
    if (busy || preflight === null || !preflight.ok) return;
    setBusy(true);
    const result = await transplant({
      environmentId: request.environmentId,
      input: {
        scopeId: request.scopeId,
        sourceEnvironmentId: request.sourceEnvironmentId,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "info",
        title: gt`Move started`,
        description: gt`${{ title: request.suiteTitle }} stays read-only on ${{ machine: request.sourceLabel }} until the move finishes.`,
      });
      onStarted();
      onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not start the move.")),
    );
  };

  const ready = preflight !== null && preflight.ok && !busy && canTransplant;

  return (
    <DialogPopup className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{gt`Transplant here`}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <p className="text-sm text-foreground">
          <T>
            Move <Var>{request.suiteTitle}</Var> from <Var>{request.sourceLabel}</Var> to this
            machine.
          </T>
        </p>
        {preflight === null && failure === null ? (
          <p className="flex items-center gap-2 text-muted-foreground text-xs">
            <Spinner size="xs" />
            <T>Checking the move…</T>
          </p>
        ) : null}
        {preflight !== null ? <PreflightReport preflight={preflight} /> : null}
        {failure !== null ? <p className="text-destructive text-xs">{failure}</p> : null}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button disabled={!ready} onClick={() => void confirm()}>
          {busy ? <Spinner size="sm" /> : null}
          <T>Move here</T>
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}

function PreflightReport({ preflight }: { readonly preflight: ControlPlanePreflight }) {
  return (
    <div className="flex flex-col gap-2 text-xs">
      {preflight.runningTurn ? (
        <p className="text-muted-foreground">
          <T>A turn is running there. The move waits for it to finish.</T>
        </p>
      ) : null}
      {preflight.blockers.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {preflight.blockers.map((blocker) => (
            <li
              key={`${blocker.code}:${blocker.environmentId ?? ""}:${blocker.message}`}
              className="text-destructive"
            >
              {blocker.message}
            </li>
          ))}
        </ul>
      ) : null}
      {preflight.warnings.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {preflight.warnings.map((warning) => (
            <li key={warning} className="text-muted-foreground">
              {warning}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-muted-foreground">
        {preflight.ok ? (
          <T>Everything is ready. The move starts when you confirm.</T>
        ) : (
          <T>Fix what is listed above, then try again.</T>
        )}
      </p>
    </div>
  );
}

/**
 * Break-glass: the one way back from a Suite the leases left stuck. Only a person should take it,
 * so the dialog makes them name the Suite before this machine claims it at a new epoch.
 */
export function ForceUnlockDialog({
  request,
  onClose,
  onUnlocked,
}: {
  readonly request: ForceUnlockRequest | null;
  readonly onClose: () => void;
  readonly onUnlocked: () => void;
}) {
  return (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {request ? (
        <ForceUnlockDialogBody
          key={`${request.environmentId}:${request.scopeId}`}
          request={request}
          onClose={onClose}
          onUnlocked={onUnlocked}
        />
      ) : null}
    </AlertDialog>
  );
}

function ForceUnlockDialogBody({
  request,
  onClose,
  onUnlocked,
}: {
  readonly request: ForceUnlockRequest;
  readonly onClose: () => void;
  readonly onUnlocked: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const forceUnlock = useAtomCommand(controlPlaneCommands.forceUnlock, { reportFailure: false });
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(request.environmentId),
  );
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const confirmed = typed.trim() === request.suiteTitle && !busy && canForceUnlock;

  const confirm = async (): Promise<void> => {
    if (!confirmed) return;
    setBusy(true);
    const result = await forceUnlock({
      environmentId: request.environmentId,
      input: { scopeId: request.scopeId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`This machine owns the Suite again`,
        description: gt`It is writable here at epoch ${{ epoch: result.value.epoch }}.`,
      });
      onUnlocked();
      onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not unlock the Suite.")),
    );
  };

  return (
    <AlertDialogPopup>
      <AlertDialogHeader>
        <AlertDialogTitle>{gt`Force unlock ${{ title: request.suiteTitle }}?`}</AlertDialogTitle>
        <AlertDialogDescription>
          <T>
            Use this only when the Suite is stuck locked on every machine. This machine becomes the
            owner at a new epoch. Another machine that still thinks it owns this Suite is fenced out
            and its later changes are not applied.
          </T>
        </AlertDialogDescription>
        <div className="flex flex-col gap-1.5 pt-1">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              <T>Type the Suite title to confirm.</T>
            </span>
            <Input
              value={typed}
              disabled={busy}
              placeholder={request.suiteTitle}
              aria-label={gt`Suite title`}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          {failure !== null ? <p className="text-destructive text-xs">{failure}</p> : null}
        </div>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button variant="destructive" disabled={!confirmed} onClick={() => void confirm()}>
          {busy ? <Spinner size="sm" /> : <LockIcon />}
          <T>Force unlock</T>
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}
