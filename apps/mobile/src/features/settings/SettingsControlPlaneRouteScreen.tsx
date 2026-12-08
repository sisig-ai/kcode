import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  SuiteColor,
  type ControlPlanePeer,
  type ControlPlanePeers,
  type ControlPlaneScope,
  type EnvironmentId,
  type SuiteColor as SuiteColorType,
} from "@kcode/contracts";
import { msg, plural, part, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { controlPlaneCommands, useControlPlaneSnapshot } from "../../state/controlPlane";
import { useAtomCommand } from "../../state/use-atom-command";
import { suiteColorDotClassName } from "../suites/suiteColors";
import {
  controlPlaneTransferStatusLabel,
  ForceUnlockSheet,
  SuiteOwnershipBadge,
  SuiteTransferWaitActions,
  TransplantHereSheet,
  transferTargetEnvironmentId,
  useMachineLabel,
  type ForceUnlockRequest,
  type MachineLabel,
  type TransplantRequest,
} from "../suites/suiteLease";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

/** The Suite palette is a closed set; a scope from an older server may name anything. */
function scopeColor(color: string | undefined): SuiteColorType {
  return SuiteColor.literals.find((candidate) => candidate === color) ?? "blue";
}

function ScopeDot(props: { readonly color: string | undefined }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no"
      className={cn(
        "size-2 shrink-0 rounded-full",
        suiteColorDotClassName(scopeColor(props.color)),
      )}
    />
  );
}

export function SettingsControlPlaneRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Control plane`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-base text-foreground-muted">
            <T>Use the filter above to select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <ControlPlaneEnvironmentSection
              key={environment.environmentId}
              environment={environment}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function ControlPlaneEnvironmentSection(props: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = props.environment.environmentId;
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

  /* oxlint-disable kcode/no-unreasoned-state-sync, react/exhaustive-effect-dependencies -- lists the linked machines when the page opens on another environment; the command is stable per render */
  useEffect(() => {
    let active = true;
    void describePeers({ environmentId, input: {} }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") setPeers(result.value);
    });
    return () => {
      active = false;
    };
  }, [environmentId]);
  /* oxlint-enable kcode/no-unreasoned-state-sync, react/exhaustive-effect-dependencies */

  const peerLabels = new Map<string, string>();
  for (const peer of peers?.peers ?? []) peerLabels.set(peer.environmentId, peer.label);
  const labelOf: MachineLabel = (target, peerLabel) =>
    machineLabel(target, peerLabel ?? peerLabels.get(target));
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
    <>
      <SettingsSection
        title={gt`Suites`}
        trailing={
          <Text textRole="footnote" className="shrink text-foreground-muted" numberOfLines={1}>
            {props.environment.label}
          </Text>
        }
        footer={gt`This machine owns ${plural(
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
      >
        {snapshot.scopes.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>No Suites have an ownership lease on this machine yet.</T>
          </Text>
        ) : (
          snapshot.scopes.map((scope, index) => (
            <ScopeRow
              key={scope.scopeId}
              environmentId={environmentId}
              scope={scope}
              separated={index > 0}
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
        title={gt`Linked machines`}
        trailing={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Refresh linked machines`}
            disabled={loadingPeers}
            onPress={() => void loadPeers()}
            hitSlop={8}
            className="-my-2 px-1 py-2 active:opacity-60"
            style={{ opacity: loadingPeers ? 0.4 : 1 }}
          >
            <Text textRole="footnote" className="text-foreground-muted">
              <T>Refresh</T>
            </Text>
          </Pressable>
        }
        footer={gt`A machine has to be linked under Settings → Environments before a Suite can move to it.`}
      >
        {peers === null && peersFailure === null ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>Looking for linked machines…</T>
          </Text>
        ) : null}
        {peersFailure === null ? null : (
          <Text accessibilityRole="alert" className="px-4 py-3 text-sm text-danger-foreground">
            {peersFailure}
          </Text>
        )}
        {peers?.peers.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>No other machines are linked here yet.</T>
          </Text>
        ) : null}
        {peers?.peers.map((peer, index) => {
          const peerScopes = peer.scopes.filter((scope) => {
            const mine = myScopesByScopeId.get(scope.scopeId);
            return (
              mine === undefined ||
              mine.lease.ownerEnvironmentId !== environmentId ||
              mine.lease.state === "standby"
            );
          });
          return (
            <PeerRow
              key={peer.environmentId}
              peer={peer}
              peerScopes={peerScopes}
              separated={index > 0}
              canTransplant={canTransplant}
              onTransplant={(scope) => openTransplant(scope, peer.environmentId)}
            />
          );
        })}
      </SettingsSection>
      <TransplantHereSheet
        request={transplantRequest}
        onClose={() => setTransplantRequest(null)}
        onStarted={() => void loadPeers()}
      />
      <ForceUnlockSheet
        request={forceUnlockRequest}
        onClose={() => setForceUnlockRequest(null)}
        onUnlocked={() => void loadPeers()}
      />
    </>
  );
}

function ScopeRow(props: {
  readonly environmentId: EnvironmentId;
  readonly scope: ControlPlaneScope;
  readonly separated: boolean;
  readonly labelOf: MachineLabel;
  readonly canTransplant: boolean;
  readonly onTransplant: () => void;
  readonly onForceUnlock: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(props.environmentId),
  );
  const lease = props.scope.lease;
  const transfer = props.scope.incomingTransfer;
  const targetLabel = props.labelOf(transferTargetEnvironmentId(lease));
  const showTransplant = lease.state === "standby" && transfer === null;
  const showWait = lease.state === "draining" || transfer?.status === "waiting_for_turn";
  const showForceUnlock = lease.state === "standby" || lease.state === "sealed";

  return (
    <View>
      {props.separated ? <View className="ml-4 h-px bg-border-subtle" /> : null}
      <View className="gap-2 px-4 py-3">
        <View className="flex-row items-center gap-2">
          <ScopeDot color={props.scope.color} />
          <Text
            className="min-w-0 shrink font-kcode-medium text-base text-foreground"
            numberOfLines={1}
          >
            {props.scope.title}
          </Text>
          <SuiteOwnershipBadge lease={lease} targetLabel={targetLabel} />
          <Text textRole="caption" className="ml-auto shrink-0 text-foreground-muted">
            {gt`Epoch ${{ epoch: lease.epoch }}`}
          </Text>
        </View>
        {transfer === null ? null : (
          <Text textRole="caption" className="text-foreground-muted">
            {controlPlaneTransferStatusLabel(transfer, m)}
          </Text>
        )}
        {showTransplant || showWait || showForceUnlock ? (
          <View className="flex-row flex-wrap items-center gap-2">
            {showTransplant ? (
              <Button
                label={gt`Transplant here`}
                size="compact"
                disabled={!props.canTransplant}
                onPress={props.onTransplant}
              />
            ) : null}
            {showWait ? (
              <SuiteTransferWaitActions
                environmentId={props.environmentId}
                scopeId={props.scope.scopeId}
                onChanged={props.onChanged}
              />
            ) : null}
            {showForceUnlock ? (
              <Button
                label={gt`Force unlock`}
                size="compact"
                tone="text"
                disabled={!canForceUnlock}
                onPress={props.onForceUnlock}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function PeerRow(props: {
  readonly peer: ControlPlanePeer;
  readonly peerScopes: readonly ControlPlanePeer["scopes"][number][];
  readonly separated: boolean;
  readonly canTransplant: boolean;
  readonly onTransplant: (scope: {
    readonly scopeId: ControlPlaneScope["scopeId"];
    readonly title: string;
  }) => void;
}) {
  const gt = useGT();
  const peer = props.peer;
  return (
    <View>
      {props.separated ? <View className="ml-4 h-px bg-border-subtle" /> : null}
      <View className="gap-2 px-4 py-3">
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
          <Text className="shrink font-kcode-medium text-base text-foreground" numberOfLines={1}>
            {peer.label}
          </Text>
          <Text textRole="caption" className="shrink-0 text-foreground-muted">
            {peer.serverVersion ?? <T>Version unknown</T>}
          </Text>
          {peer.reachable ? (
            <Text
              textRole="caption"
              className={peer.controlPlane ? "text-foreground-muted" : "text-warning-foreground"}
            >
              {peer.controlPlane ? (
                <T>Control plane ready</T>
              ) : (
                gt`Update KCode on ${{ machine: peer.label }}`
              )}
            </Text>
          ) : null}
          {peer.reachable ? null : (
            <Text textRole="caption" className="text-foreground-muted">
              <T>Offline</T>
            </Text>
          )}
        </View>
        <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          <Text textRole="caption" className="text-foreground-muted">
            {peer.linkHereFullAccess ? <T>Full access here</T> : <T>Limited access here</T>}
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {peer.linkBackFullAccess === true ? (
              <T>Full access back</T>
            ) : peer.linkBackFullAccess === false ? (
              <T>Limited access back</T>
            ) : (
              <T>Link back unknown</T>
            )}
          </Text>
          {peer.error === null ? null : (
            <Text textRole="caption" className="text-danger-foreground">
              {peer.error}
            </Text>
          )}
        </View>
        {props.peerScopes.length === 0 ? null : (
          <View className="gap-2">
            {props.peerScopes.map((scope) => (
              <View key={scope.scopeId} className="flex-row items-center gap-2">
                <ScopeDot color={scope.color} />
                <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                  {scope.title}
                </Text>
                <Button
                  label={gt`Transplant here`}
                  size="compact"
                  disabled={!props.canTransplant}
                  onPress={() => props.onTransplant(scope)}
                />
              </View>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}
