import { useAtomValue } from "@effect/atom-react";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { environmentTurnedOff } from "@kcode/client-runtime/state/connections";
import { threadAwaitsAdoption } from "@kcode/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import {
  controlPlaneCommands,
  isTransferUnfinished,
  useSuiteScope,
} from "../../state/controlPlane";
import { useEnvironments } from "../../state/environments";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";
import { useSuites } from "../../state/suites";
import { threadHandoffEnvironment, useCanMoveThreads } from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  controlPlaneTransferStatusLabel,
  ForceUnlockSheet,
  SuiteTransferWaitActions,
  TransplantHereSheet,
  transferTargetEnvironmentId,
  useMachineLabel,
  type ForceUnlockRequest,
  type TransplantRequest,
} from "../suites/suiteLease";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

/** Machines an unasked connect was tried for; a failed one leaves the card's button after that. */
const followTried = new Set<string>();

/**
 * A thread that was moved here over a link below full access: its agent stays limited to what
 * that link started until someone who may run agents here takes the thread over.
 */
function AdoptMovedThread(props: {
  readonly thread: EnvironmentThreadShell;
  readonly canAdopt: boolean;
}) {
  const gt = useGT();
  const adopt = useAtomCommand(threadHandoffEnvironment.adopt, { reportFailure: false });
  const [adopting, setAdopting] = useState(false);
  const makeNormal = async () => {
    setAdopting(true);
    const result = await adopt({
      environmentId: props.thread.environmentId,
      input: { threadId: props.thread.id },
    });
    setAdopting(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not make it a normal thread`,
      failure instanceof Error ? failure.message : gt`Try again.`,
    );
  };
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text className="text-sm font-kcode-bold text-foreground">
        {gt`This thread was moved here over a limited link`}
      </Text>
      <Text className="text-sm text-foreground-secondary">
        {gt`Its agent can change only what ${{ origin: props.thread.linkOrigin?.label ?? "" }} started here and cannot use this machine's links, until you make it a normal thread.`}
      </Text>
      {props.canAdopt ? (
        <Button
          label={gt`Make it a normal thread`}
          size="compact"
          loading={adopting}
          onPress={() => void makeNormal()}
        />
      ) : null}
    </View>
  );
}

/**
 * A thread's move to a linked machine: asked for by its agent, waiting for its turn to end (with a way to keep it here),
 * under way, or failed (with a way to try again). A moved thread is followed to where it
 * continues, pairing with that machine first when needed, so it reads as one thread; the card
 * stays only when this device cannot reach the machine.
 */
export function ThreadHandoffCard({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const navigation = useNavigation();
  const openThread = useOpenLinkedThread();
  const openLinkedRead = useOpenLinkedThreadRead();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const canMove = useCanMoveThreads(thread.environmentId);
  // Adopting is local to this machine, so it does not need linked environments switched on.
  const canAdopt = useAtomValue(
    threadHandoffEnvironment.adopt.permissionAtom(thread.environmentId),
  );
  const { presentationById } = useEnvironments();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [cancelling, setCancelling] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const suites = useSuites();
  const suite =
    suites.find(
      (candidate) =>
        candidate.environmentId === thread.environmentId &&
        candidate.coordinatorThreadId === thread.id,
    ) ?? null;
  const suiteScope = useSuiteScope(thread.environmentId, suite?.id ?? "");
  const suiteLease = suiteScope?.lease ?? null;
  const incomingTransfer = suiteScope?.incomingTransfer ?? null;
  const incoming = isTransferUnfinished(incomingTransfer) ? incomingTransfer : null;
  const messages = useMessages();
  const machineLabel = useMachineLabel(thread.environmentId);
  const canTransplant = useAtomValue(
    controlPlaneCommands.transplantHere.permissionAtom(thread.environmentId),
  );
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(thread.environmentId),
  );
  const [transplantRequest, setTransplantRequest] = useState<TransplantRequest | null>(null);
  const [forceUnlockRequest, setForceUnlockRequest] = useState<ForceUnlockRequest | null>(null);
  const handoff = thread.handoff;
  const moved = handoff?.state === "departed" ? handoff : null;
  const movedId = moved?.handoffId;
  const connectedThere =
    moved !== null && presentationById.get(moved.environmentId)?.connection.phase === "connected";
  const connectTarget = {
    viaEnvironmentId: thread.environmentId,
    environmentId: moved?.environmentId ?? thread.environmentId,
    threadId: moved?.threadId ?? thread.id,
    label: moved?.label ?? "",
    title: thread.title,
  };
  const connection = useConnectLinkedEnvironment(connectTarget);
  const screenFocused = useIsFocused();
  // A machine the user switched off is not followed; this copy stays.
  const turnedOff = moved !== null && environmentTurnedOff(catalog, moved.environmentId);
  const follow = useEffectEvent((reachable: boolean, focused: boolean, off: boolean) => {
    // Another screen the user opened on top is theirs to keep; coming back follows then.
    if (moved === null || !focused || off) return;
    if (reachable) {
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: moved.environmentId,
          threadId: moved.threadId,
        }),
      );
      return;
    }
    if (followTried.has(moved.environmentId)) return;
    followTried.add(moved.environmentId);
    void connection.connect();
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- a move the server reports takes the screen to the thread it continues as, pairing over the network first
  useEffect(() => {
    if (movedId !== undefined) follow(connectedThere, screenFocused, turnedOff);
  }, [movedId, connectedThere, screenFocused, turnedOff]);

  const openThere = () => {
    if (moved === null) return;
    if (presentationById.get(moved.environmentId)?.connection.phase === "connected") {
      openThread({ environmentId: moved.environmentId, threadId: moved.threadId });
      return;
    }
    // Without a connection to that machine, this one reads the thread over its link.
    openLinkedRead(
      { environmentId: moved.environmentId, threadId: moved.threadId },
      { viaEnvironmentId: thread.environmentId, label: moved.label },
      thread.title,
    );
  };

  // The Suite coordinator chat is locked by the Suite's ownership lease, not by a thread move:
  // the same place says whether this copy is a standby follower, frozen mid-move, or the source
  // waiting for its running turn to end.
  if (suite !== null && suiteLease !== null && suiteLease.state !== "active") {
    const ownerLabel = machineLabel(suiteLease.ownerEnvironmentId);
    const targetLabel = machineLabel(transferTargetEnvironmentId(suiteLease));
    const leaseSheets = (
      <>
        <TransplantHereSheet
          request={transplantRequest}
          onClose={() => setTransplantRequest(null)}
          onStarted={() => undefined}
        />
        <ForceUnlockSheet
          request={forceUnlockRequest}
          onClose={() => setForceUnlockRequest(null)}
          onUnlocked={() => undefined}
        />
      </>
    );
    const openTransplantBack = () =>
      setTransplantRequest({
        environmentId: thread.environmentId,
        scopeId: suiteLease.scopeId,
        suiteTitle: suite.title,
        sourceEnvironmentId: suiteLease.ownerEnvironmentId,
        sourceLabel: ownerLabel,
      });
    const openForceUnlock = () =>
      setForceUnlockRequest({
        environmentId: thread.environmentId,
        scopeId: suiteLease.scopeId,
        suiteTitle: suite.title,
      });
    const forceUnlock = (
      <Button
        label={gt`Force unlock`}
        size="compact"
        tone="text"
        disabled={!canForceUnlock}
        onPress={openForceUnlock}
      />
    );
    if (suiteLease.state === "standby") {
      return (
        <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
          <Text className="text-sm font-kcode-bold text-foreground">
            {gt`Active on ${{ machine: ownerLabel }}. Read-only here.`}
          </Text>
          {incoming === null ? null : (
            <Text textRole="caption" className="text-foreground-muted">
              {gt`Moving here: ${{ status: controlPlaneTransferStatusLabel(incoming, messages) }}`}
            </Text>
          )}
          <View className="flex-row flex-wrap items-center gap-2">
            {moved === null ? null : (
              <Button
                label={gt`Open on ${{ machine: ownerLabel }}`}
                size="compact"
                tone="text"
                icon="arrow.up.right"
                onPress={openThere}
              />
            )}
            {incoming === null ? (
              <Button
                label={gt`Transplant back`}
                size="compact"
                disabled={!canTransplant}
                onPress={openTransplantBack}
              />
            ) : null}
            {incomingTransfer?.status === "waiting_for_turn" ? (
              <SuiteTransferWaitActions
                environmentId={thread.environmentId}
                scopeId={suiteLease.scopeId}
              />
            ) : null}
            {forceUnlock}
          </View>
          {leaseSheets}
        </View>
      );
    }
    if (suiteLease.state === "sealed") {
      return (
        <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
          <Text className="text-sm font-kcode-bold text-foreground">
            {gt`Locked while moving to ${{ machine: targetLabel }}.`}
          </Text>
          <View className="flex-row flex-wrap items-center gap-2">{forceUnlock}</View>
          {leaseSheets}
        </View>
      );
    }
    return (
      <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
        <Text className="text-sm font-kcode-bold text-foreground">
          {gt`Moving to ${{ machine: targetLabel }} when this turn ends.`}
        </Text>
        <SuiteTransferWaitActions
          environmentId={thread.environmentId}
          scopeId={suiteLease.scopeId}
        />
        {leaseSheets}
      </View>
    );
  }
  if (handoff === null && threadAwaitsAdoption(thread)) {
    return <AdoptMovedThread thread={thread} canAdopt={canAdopt} />;
  }
  if (handoff === null || (handoff.state === "failed" && dismissed === handoff.handoffId)) {
    return null;
  }
  const machine = handoff.label;

  const keepHere = async () => {
    setCancelling(true);
    const result = await cancel({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    setCancelling(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not cancel the move`,
      failure instanceof Error ? failure.message : gt`Try again.`,
    );
  };

  const title =
    handoff.state === "pending"
      ? gt`Moving to ${{ machine }} when this turn ends`
      : handoff.state === "departing"
        ? gt`Moving to ${{ machine }}…`
        : handoff.state === "departed"
          ? connection.state.phase === "connecting"
            ? gt`Connecting to ${{ machine }}…`
            : gt`This thread continues on ${{ machine }}`
          : gt`Could not move to ${{ machine }}`;
  const detail =
    handoff.state === "pending"
      ? gt`Sending a message keeps it here instead.`
      : handoff.state === "departed"
        ? gt`This copy is read-only.`
        : handoff.state === "failed"
          ? handoff.lastError
          : null;

  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      <Text
        className={cn(
          "text-sm font-kcode-bold",
          handoff.state === "failed" ? "text-danger-foreground" : "text-foreground",
        )}
      >
        {title}
      </Text>
      {detail === null ? null : <Text className="text-sm text-foreground-secondary">{detail}</Text>}
      {handoff.state === "pending" ? (
        <Button
          label={gt`Keep it here`}
          size="compact"
          loading={cancelling}
          disabled={!canMove}
          onPress={() => void keepHere()}
        />
      ) : handoff.state === "departed" ? (
        <Button
          label={gt`Open on ${{ machine }}`}
          size="compact"
          icon="arrow.up.right"
          onPress={openThere}
        />
      ) : handoff.state === "failed" ? (
        <View className="flex-row gap-2">
          {canMove ? (
            <Button
              label={gt`Try again`}
              size="compact"
              onPress={() =>
                navigation.navigate("ThreadHandoff", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                })
              }
            />
          ) : null}
          <Button
            label={gt`Dismiss`}
            size="compact"
            tone="text"
            onPress={() => {
              // Hidden here at once; clearing it on the environment closes it on every device.
              setDismissed(handoff.handoffId);
              void cancel({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, handoffId: handoff.handoffId },
              });
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
