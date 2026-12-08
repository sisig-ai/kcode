import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, LockIcon, MonitorUpIcon } from "lucide-react";
import { useState } from "react";

import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  isStandby,
  isTransferUnfinished,
  scopeOfSuite,
  useControlPlaneSnapshot,
} from "~/state/controlPlane";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { controlPlaneCommands } from "~/state/controlPlane";
import { useSuites } from "~/state/suites";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  controlPlaneTransferStatusLabel,
  ForceUnlockDialog,
  transferTargetEnvironmentId,
  TransplantHereDialog,
  useMachineLabel,
  type ForceUnlockRequest,
  type TransplantRequest,
} from "../suites/suiteLease";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type LeaseShell = Pick<EnvironmentThreadShell, "environmentId" | "id" | "handoff">;

/**
 * The Suite coordinator chat as the lease leaves it on this machine: a read-only standby that
 * follows the owner, a copy frozen mid-move, or the source waiting for this turn to end. Null on
 * an active lease, where the generic thread handoff banner still applies.
 */
export function useSuiteLeaseBannerItem(
  shell: LeaseShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const suites = useSuites();
  const environmentId = shell?.environmentId ?? ("" as LeaseShell["environmentId"]);
  const machineLabel = useMachineLabel(environmentId);
  const connected = useConnectedEnvironmentIds();
  const suite =
    shell === null || shell === undefined
      ? null
      : (suites.find(
          (candidate) =>
            candidate.environmentId === shell.environmentId &&
            candidate.coordinatorThreadId === shell.id,
        ) ?? null);
  const snapshot = useControlPlaneSnapshot(environmentId);
  const scope = suite === null ? null : scopeOfSuite(snapshot, suite.id);
  const lease = scope?.lease ?? null;
  const incomingTransfer = scope?.incomingTransfer ?? null;
  const incoming = isTransferUnfinished(incomingTransfer) ? incomingTransfer : null;
  const resolveWait = useAtomCommand(controlPlaneCommands.resolveWait, { reportFailure: false });
  const canResolveWait = useAtomValue(
    controlPlaneCommands.resolveWait.permissionAtom(environmentId),
  );
  const canTransplant = useAtomValue(
    controlPlaneCommands.transplantHere.permissionAtom(environmentId),
  );
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState<"move_now" | "keep_here" | null>(null);
  const [transplantRequest, setTransplantRequest] = useState<TransplantRequest | null>(null);
  const [forceUnlockRequest, setForceUnlockRequest] = useState<ForceUnlockRequest | null>(null);

  if (shell == null || suite === null || lease === null) return null;
  if (lease.state === "active") return null;

  const ownerLabel = machineLabel(lease.ownerEnvironmentId);
  const targetLabel = machineLabel(transferTargetEnvironmentId(lease));
  const handoff = shell.handoff?.state === "departed" ? shell.handoff : null;

  const openThere = () => {
    if (handoff === null) return;
    const there = scopeThreadRef(handoff.environmentId, handoff.threadId);
    // Without a connection to that machine, this one reads the thread over its link.
    void (connected.includes(handoff.environmentId)
      ? navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(there),
        })
      : navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams({
            viaEnvironmentId: shell.environmentId,
            ...there,
          }),
        }));
  };

  const resolve = async (action: "move_now" | "keep_here"): Promise<void> => {
    setBusy(action);
    const result = await resolveWait({
      environmentId: shell.environmentId,
      input: { scopeId: lease.scopeId, action },
    });
    setBusy(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title:
        action === "move_now"
          ? gt`Could not move the Suite now.`
          : gt`Could not keep the Suite here.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again in a moment.")),
    });
  };

  const openTransplant = () =>
    setTransplantRequest({
      environmentId: shell.environmentId,
      scopeId: lease.scopeId,
      suiteTitle: suite.title,
      sourceEnvironmentId: lease.ownerEnvironmentId,
      sourceLabel: ownerLabel,
    });
  const openForceUnlock = () =>
    setForceUnlockRequest({
      environmentId: shell.environmentId,
      scopeId: lease.scopeId,
      suiteTitle: suite.title,
    });

  const dialogs = (
    <>
      <TransplantHereDialog
        request={transplantRequest}
        onClose={() => setTransplantRequest(null)}
        onStarted={() => undefined}
      />
      <ForceUnlockDialog
        request={forceUnlockRequest}
        onClose={() => setForceUnlockRequest(null)}
        onUnlocked={() => undefined}
      />
    </>
  );
  const id = `suite-lease:${suite.environmentId}:${suite.id}:${lease.state}`;
  const moveNow = (
    <Button
      size="xs"
      variant="ghost"
      disabled={!canResolveWait || busy !== null}
      onClick={() => void resolve("move_now")}
    >
      {busy === "move_now" ? <Spinner size="xs" /> : null}
      {gt`Move now`}
    </Button>
  );
  const keepHere = (
    <Button
      size="xs"
      variant="ghost"
      disabled={!canResolveWait || busy !== null}
      onClick={() => void resolve("keep_here")}
    >
      {busy === "keep_here" ? <Spinner size="xs" /> : null}
      {gt`Keep it here`}
    </Button>
  );
  const forceUnlock = (
    <Button size="xs" variant="ghost" disabled={!canForceUnlock} onClick={openForceUnlock}>
      {gt`Force unlock`}
    </Button>
  );

  if (lease.state === "draining") {
    return {
      id,
      variant: "info",
      icon: <MonitorUpIcon />,
      title: gt`Moving to ${{ machine: targetLabel }} when this turn ends.`,
      actions: (
        <>
          {moveNow}
          {keepHere}
          {dialogs}
        </>
      ),
    };
  }
  if (lease.state === "sealed") {
    return {
      id,
      variant: "warning",
      icon: <LockIcon />,
      title: gt`Locked while moving to ${{ machine: targetLabel }}.`,
      actions: (
        <>
          {forceUnlock}
          {dialogs}
        </>
      ),
    };
  }
  if (!isStandby(lease)) return null;
  return {
    id,
    variant: "info",
    icon: <MonitorUpIcon />,
    title: gt`Active on ${{ machine: ownerLabel }}. Read-only here.`,
    description: incoming
      ? gt`Moving here: ${{ status: controlPlaneTransferStatusLabel(incoming, m) }}`
      : undefined,
    actions: (
      <>
        {handoff !== null ? (
          <Button size="xs" variant="ghost" onClick={openThere}>
            {gt`Open on ${{ machine: ownerLabel }}`}
            <ArrowUpRightIcon />
          </Button>
        ) : null}
        {incoming ? null : (
          <Button size="xs" variant="ghost" disabled={!canTransplant} onClick={openTransplant}>
            {gt`Transplant back`}
          </Button>
        )}
        {incomingTransfer?.status === "waiting_for_turn" ? (
          <>
            {moveNow}
            {keepHere}
          </>
        ) : null}
        {forceUnlock}
        {dialogs}
      </>
    ),
  };
}
