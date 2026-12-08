import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  SuiteColor,
  type ControlPlaneLease,
  type ControlPlanePeers,
  type ControlPlaneScope,
  type EnvironmentId,
  type SuiteColor as SuiteColorType,
} from "@kcode/contracts";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useEffect, useState } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { controlPlaneCommands, useControlPlaneSnapshot } from "~/state/controlPlane";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { suiteSwatchClassName } from "../sidebar/suiteColors";
import { useSettingsScope } from "./SettingsScopeContext";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import {
  controlPlaneTransferStatusLabel,
  ForceUnlockDialog,
  transferTargetEnvironmentId,
  TransplantHereDialog,
  useMachineLabel,
  type ForceUnlockRequest,
  type MachineLabel,
  type TransplantRequest,
} from "../suites/suiteLease";

/** The Suite palette is a closed set; a scope from an older server may name anything. */
function scopeColor(color: string | undefined): SuiteColorType {
  return SuiteColor.literals.find((candidate) => candidate === color) ?? "blue";
}

function ScopeDot({ color }: { readonly color: string | undefined }) {
  return (
    <span
      aria-hidden
      className={`size-2 shrink-0 rounded-full ${suiteSwatchClassName(scopeColor(color))}`}
    />
  );
}

export function ControlPlaneSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="control-plane" title={gt`Suites`}>
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>Connect a machine to see the Suites it shares with your other machines.</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return <ControlPlaneSettings key={environment.environmentId} environment={environment} />;
}

function ControlPlaneSettings({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const snapshot = useControlPlaneSnapshot(environmentId);
  const machineLabel = useMachineLabel(environmentId);
  const describePeers = useAtomCommand(controlPlaneCommands.describePeers, {
    reportFailure: false,
  });
  const canTransplant = useAtomValue(
    controlPlaneCommands.transplantHere.permissionAtom(environmentId),
  );
  const [peers, setPeers] = useState<ControlPlanePeers | null>(null);
  const [loadingPeers, setLoadingPeers] = useState(false);
  const [peersFailure, setPeersFailure] = useState<string | null>(null);
  const [transplantRequest, setTransplantRequest] = useState<TransplantRequest | null>(null);
  const [forceUnlockRequest, setForceUnlockRequest] = useState<ForceUnlockRequest | null>(null);

  const loadPeers = async (): Promise<void> => {
    setLoadingPeers(true);
    const result = await describePeers({ environmentId, input: {} });
    setLoadingPeers(false);
    if (result._tag === "Success") {
      setPeers(result.value);
      setPeersFailure(null);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setPeersFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not list the linked machines.")),
    );
  };

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- lists the linked machines once when the page opens
  useEffect(() => {
    if (!connected) return;
    let active = true;
    void describePeers({ environmentId, input: {} }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") setPeers(result.value);
    });
    return () => {
      active = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The command handle is a new closure each render; the page asks once per connected machine.
  }, [environmentId, connected]);

  const peerLabels = new Map<string, string>();
  for (const peer of peers?.peers ?? []) peerLabels.set(peer.environmentId, peer.label);
  const labelOf = (target: EnvironmentId) => machineLabel(target, peerLabels.get(target));

  const owned = snapshot.scopes.filter(
    (scope) => scope.lease.ownerEnvironmentId === environmentId && scope.lease.state !== "standby",
  ).length;
  const standby = snapshot.scopes.length - owned;
  const myScopesByScopeId = new Map(snapshot.scopes.map((scope) => [scope.scopeId, scope]));

  const openTransplant = (
    scope: { readonly scopeId: ControlPlaneScope["scopeId"]; readonly title: string },
    sourceEnvironmentId: EnvironmentId,
  ) =>
    setTransplantRequest({
      environmentId,
      scopeId: scope.scopeId,
      suiteTitle: scope.title,
      sourceEnvironmentId,
      sourceLabel: labelOf(sourceEnvironmentId),
    });
  const openForceUnlock = (scope: ControlPlaneScope) =>
    setForceUnlockRequest({ environmentId, scopeId: scope.scopeId, suiteTitle: scope.title });

  return (
    <SettingsPageContainer>
      {!connected ? (
        <SettingsSection id="control-plane" title={gt`Suites`}>
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>
              Connect this machine to see and move the Suites it shares with your other machines.
            </T>
          </p>
        </SettingsSection>
      ) : (
        <>
          <p className="px-3 text-sm text-muted-foreground sm:px-4">
            {gt`This machine owns ${plural(
              { owned },
              {
                one: part`${{ owned }} Suite`,
                other: part`${{ owned }} Suites`,
              },
            )} and holds ${plural(
              { standby },
              {
                one: part`${{ standby }} standby copy`,
                other: part`${{ standby }} standby copies`,
              },
            )}.`}
          </p>

          <SettingsSection id="control-plane" title={gt`Suites`}>
            {snapshot.scopes.length === 0 ? (
              <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
                <T>No Suites have an ownership lease on this machine yet.</T>
              </p>
            ) : (
              snapshot.scopes.map((scope) => (
                <SuiteOwnershipRow
                  key={scope.scopeId}
                  environmentId={environmentId}
                  scope={scope}
                  labelOf={labelOf}
                  canTransplant={canTransplant}
                  onTransplant={() => openTransplant(scope, scope.lease.ownerEnvironmentId)}
                  onForceUnlock={() => openForceUnlock(scope)}
                  onChanged={() => void loadPeers()}
                />
              ))
            )}
          </SettingsSection>

          <SettingsSection
            id="control-plane-machines"
            title={gt`Linked machines`}
            headerAction={
              <Button
                size="xs"
                variant="ghost"
                disabled={loadingPeers}
                aria-label={gt`Refresh linked machines`}
                onClick={() => void loadPeers()}
              >
                <RefreshIcon size="xs" refreshing={loadingPeers} />
                <T>Refresh</T>
              </Button>
            }
          >
            {peers === null && peersFailure === null ? (
              <p className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground sm:px-4">
                <Spinner size="sm" />
                <T>Looking for linked machines…</T>
              </p>
            ) : null}
            {peersFailure !== null ? (
              <p className="px-3 py-3 text-destructive text-sm sm:px-4">{peersFailure}</p>
            ) : null}
            {peers !== null && peers.peers.length === 0 ? (
              <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
                <T>
                  No other machines are linked here yet. Link one under Settings → Environments to
                  move Suites between them.
                </T>
              </p>
            ) : null}
            {peers?.peers.map((peer) => {
              const peerScopes = peer.scopes.filter((scope) => {
                const mine = myScopesByScopeId.get(scope.scopeId);
                return (
                  mine === undefined ||
                  mine.lease.ownerEnvironmentId !== environmentId ||
                  mine.lease.state === "standby"
                );
              });
              return (
                <div key={peer.environmentId} className={ITEM_ROW_CLASSNAME}>
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{peer.label}</span>
                      <span className="text-muted-foreground text-xs">
                        {peer.serverVersion ?? <T>Version unknown</T>}
                      </span>
                      {peer.reachable ? (
                        <Badge size="sm" variant={peer.controlPlane ? "success" : "warning"}>
                          {peer.controlPlane ? (
                            <T>Control plane ready</T>
                          ) : (
                            <T>
                              Update KCode on <Var>{peer.label}</Var>
                            </T>
                          )}
                        </Badge>
                      ) : null}
                      {!peer.reachable ? (
                        <Badge size="sm" variant="outline">
                          <T>Offline</T>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
                      <span>
                        {peer.linkHereFullAccess ? (
                          <T>Full access here</T>
                        ) : (
                          <T>Limited access here</T>
                        )}
                      </span>
                      <span>
                        {peer.linkBackFullAccess === true ? (
                          <T>Full access back</T>
                        ) : peer.linkBackFullAccess === false ? (
                          <T>Limited access back</T>
                        ) : (
                          <T>Link back unknown</T>
                        )}
                      </span>
                      {peer.error !== null ? (
                        <span className="text-destructive">{peer.error}</span>
                      ) : null}
                    </div>
                    {peerScopes.length > 0 ? (
                      <ul className="flex flex-col gap-1.5">
                        {peerScopes.map((scope) => (
                          <li key={scope.scopeId} className="flex items-center gap-2">
                            <ScopeDot color={scope.color} />
                            <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                              {scope.title}
                            </span>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={!canTransplant}
                              onClick={() =>
                                openTransplant(
                                  { scopeId: scope.scopeId, title: scope.title },
                                  peer.environmentId,
                                )
                              }
                            >
                              <T>Transplant here</T>
                            </Button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </SettingsSection>
        </>
      )}
      <TransplantHereDialog
        request={transplantRequest}
        onClose={() => setTransplantRequest(null)}
        onStarted={() => void loadPeers()}
      />
      <ForceUnlockDialog
        request={forceUnlockRequest}
        onClose={() => setForceUnlockRequest(null)}
        onUnlocked={() => void loadPeers()}
      />
    </SettingsPageContainer>
  );
}

function SuiteOwnershipRow({
  environmentId,
  scope,
  labelOf,
  canTransplant,
  onTransplant,
  onForceUnlock,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: ControlPlaneScope;
  readonly labelOf: MachineLabel;
  readonly canTransplant: boolean;
  readonly onTransplant: () => void;
  readonly onForceUnlock: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const resolveWait = useAtomCommand(controlPlaneCommands.resolveWait, { reportFailure: false });
  const canResolveWait = useAtomValue(
    controlPlaneCommands.resolveWait.permissionAtom(environmentId),
  );
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(environmentId),
  );
  const [busyAction, setBusyAction] = useState<"move_now" | "keep_here" | null>(null);
  const lease = scope.lease;
  const transfer = scope.incomingTransfer;
  const target = transferTargetEnvironmentId(lease);
  const targetLabel = labelOf(target);
  const ownership = ownershipBadge(lease, targetLabel, m);

  const resolve = async (action: "move_now" | "keep_here"): Promise<void> => {
    setBusyAction(action);
    const result = await resolveWait({
      environmentId,
      input: { scopeId: scope.scopeId, action },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      onChanged();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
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

  const showTransplant = lease.state === "standby" && transfer === null;
  const showWait = lease.state === "draining" || transfer?.status === "waiting_for_turn";
  const showForceUnlock = lease.state === "standby" || lease.state === "sealed";

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="flex min-w-0 items-center gap-2">
              <ScopeDot color={scope.color} />
              <span className="truncate text-sm font-medium text-foreground">{scope.title}</span>
            </span>
            <Badge size="sm" variant={ownership.variant}>
              {ownership.label}
            </Badge>
            <span className="text-muted-foreground text-xs tabular-nums">
              {gt`Epoch ${{ epoch: lease.epoch }}`}
            </span>
          </div>
          {transfer !== null ? (
            <p className="text-muted-foreground text-xs">
              {controlPlaneTransferStatusLabel(transfer, m)}
            </p>
          ) : null}
          {scope.epochs.length > 0 ? <OwnershipHistory scope={scope} labelOf={labelOf} /> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showTransplant ? (
            <Button size="xs" variant="outline" disabled={!canTransplant} onClick={onTransplant}>
              <T>Transplant here</T>
            </Button>
          ) : null}
          {showWait ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={!canResolveWait || busyAction !== null}
                onClick={() => void resolve("move_now")}
              >
                {busyAction === "move_now" ? <Spinner size="xs" /> : null}
                <T>Move now</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!canResolveWait || busyAction !== null}
                onClick={() => void resolve("keep_here")}
              >
                {busyAction === "keep_here" ? <Spinner size="xs" /> : null}
                <T>Keep it here</T>
              </Button>
            </>
          ) : null}
          {showForceUnlock ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canForceUnlock}
              onClick={onForceUnlock}
            >
              <T>Force unlock</T>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ownershipBadge(
  lease: ControlPlaneLease,
  targetLabel: string,
  resolve: MessageResolver,
): {
  readonly label: string;
  readonly variant: "success" | "outline" | "warning" | "error";
} {
  switch (lease.state) {
    case "active":
      return { label: resolve(msg("Active here")), variant: "success" };
    case "standby":
      return { label: resolve(msg`Active on ${{ machine: targetLabel }}`), variant: "outline" };
    case "draining":
      return { label: resolve(msg`Moving to ${{ machine: targetLabel }}`), variant: "warning" };
    case "sealed":
      return { label: resolve(msg("Locked mid-move")), variant: "error" };
  }
}

function OwnershipHistory({
  scope,
  labelOf,
}: {
  readonly scope: ControlPlaneScope;
  readonly labelOf: MachineLabel;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const epochs = [...scope.epochs].sort((left, right) => right.epoch - left.epoch);
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={
          <Button
            size="micro"
            variant="ghost-muted"
            className="-ms-1.5"
            aria-label={gt`Ownership history`}
          />
        }
      >
        <T>Ownership history</T>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <ul className="flex flex-col gap-0.5 py-1 ps-4 text-muted-foreground text-xs">
          {epochs.map((epoch) => (
            <li key={`${epoch.epoch}:${epoch.ownerEnvironmentId}`}>
              {epoch.forced
                ? resolve(
                    msg`Epoch ${{ epoch: epoch.epoch }}: ${{ machine: labelOf(epoch.ownerEnvironmentId) }}, forced`,
                  )
                : resolve(
                    msg`Epoch ${{ epoch: epoch.epoch }}: ${{ machine: labelOf(epoch.ownerEnvironmentId) }}`,
                  )}
            </li>
          ))}
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  );
}
