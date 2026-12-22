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
import { mSource, msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import type { MessageResolver } from "../../i18n/messages";
import { controlPlaneCommands, useControlPlaneSnapshot } from "../../state/controlPlane";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";

export type MachineLabel = (environmentId: EnvironmentId, peerLabel?: string | null) => string;

/**
 * The machine's name as the user knows it: the peer's own label when a listing supplied one, else
 * the name the viewed server holds for its linked machines, else the saved environment label, else
 * its id. The owner of a Suite is usually linked server-to-server, so this app never saved it.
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

const OWNERSHIP_TONE_CLASS_NAME = {
  active: "text-foreground",
  standby: "text-foreground-muted",
  draining: "text-warning-foreground",
  sealed: "text-danger-foreground",
} as const;

/** Who may write the Suite here, in the words the web app's Control plane page uses. */
export function suiteOwnershipLabel(
  lease: ControlPlaneLease,
  targetLabel: string,
  resolve: MessageResolver = mSource,
): string {
  switch (lease.state) {
    case "active":
      return resolve(msg("Active here"));
    case "standby":
      return resolve(msg`Active on ${{ machine: targetLabel }}`);
    case "draining":
      return resolve(msg`Moving to ${{ machine: targetLabel }}`);
    case "sealed":
      return resolve(msg("Locked mid-move"));
  }
}

export function SuiteOwnershipBadge(props: {
  readonly lease: ControlPlaneLease;
  readonly targetLabel: string;
}) {
  const resolve = useMessages();
  return (
    <Text textRole="caption" className={OWNERSHIP_TONE_CLASS_NAME[props.lease.state]}>
      {suiteOwnershipLabel(props.lease, props.targetLabel, resolve)}
    </Text>
  );
}

/**
 * Move now / Keep it here: the source machine's answer while a move waits for a running turn.
 * Exportable as buttons so the Control plane page and the locked coordinator chat share it.
 */
export function SuiteTransferWaitActions(props: {
  readonly environmentId: EnvironmentId;
  readonly scopeId: ControlPlaneScopeId;
  readonly onChanged?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const resolveWait = useAtomCommand(controlPlaneCommands.resolveWait, { reportFailure: false });
  const canResolveWait = useAtomValue(
    controlPlaneCommands.resolveWait.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState<"move_now" | "keep_here" | null>(null);

  const resolve = async (action: "move_now" | "keep_here"): Promise<void> => {
    setBusy(action);
    const result = await resolveWait({
      environmentId: props.environmentId,
      input: { scopeId: props.scopeId, action },
    });
    setBusy(null);
    if (result._tag === "Success") {
      props.onChanged?.();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      action === "move_now"
        ? gt`Could not move the Suite now.`
        : gt`Could not keep the Suite here.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again in a moment.")),
    );
  };

  return (
    <View className="flex-row flex-wrap gap-2">
      <Button
        label={gt`Move now`}
        size="compact"
        loading={busy === "move_now"}
        disabled={!canResolveWait || busy !== null}
        onPress={() => void resolve("move_now")}
      />
      <Button
        label={gt`Keep it here`}
        size="compact"
        tone="text"
        loading={busy === "keep_here"}
        disabled={!canResolveWait || busy !== null}
        onPress={() => void resolve("keep_here")}
      />
    </View>
  );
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
 * The move sheet: asks the server whether this machine may take the Suite, names every blocker
 * it cannot fix, and starts the move. The Suite stays where it is until the source lets go.
 */
export function TransplantHereSheet(props: {
  readonly request: TransplantRequest | null;
  readonly onClose: () => void;
  readonly onStarted: () => void;
}) {
  return props.request === null ? null : (
    <TransplantHereSheetBody
      key={`${props.request.environmentId}:${props.request.scopeId}`}
      request={props.request}
      onClose={props.onClose}
      onStarted={props.onStarted}
    />
  );
}

function TransplantHereSheetBody(props: {
  readonly request: TransplantRequest;
  readonly onClose: () => void;
  readonly onStarted: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preflightCommand = useAtomCommand(controlPlaneCommands.preflight, {
    reportFailure: false,
  });
  const transplant = useAtomCommand(controlPlaneCommands.transplantHere, {
    reportFailure: false,
  });
  const canTransplant = useAtomValue(
    controlPlaneCommands.transplantHere.permissionAtom(props.request.environmentId),
  );
  const [preflight, setPreflight] = useState<ControlPlanePreflight | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  /* oxlint-disable kcode/no-unreasoned-state-sync, react/exhaustive-effect-dependencies -- asks the server whether the move can start when the sheet opens; the command is stable per render */
  useEffect(() => {
    let active = true;
    void preflightCommand({
      environmentId: props.request.environmentId,
      input: {
        scopeId: props.request.scopeId,
        sourceEnvironmentId: props.request.sourceEnvironmentId,
      },
    }).then((result) => {
      if (!active) return;
      if (result._tag === "Success") {
        setPreflight(result.value);
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not check whether the move can start.")),
      );
    });
    return () => {
      active = false;
    };
  }, [props.request.environmentId, props.request.scopeId, props.request.sourceEnvironmentId]);
  /* oxlint-enable kcode/no-unreasoned-state-sync, react/exhaustive-effect-dependencies */

  const ready = preflight !== null && preflight.ok && !busy && canTransplant;
  const confirm = async (): Promise<void> => {
    if (submitting.current || !ready) return;
    submitting.current = true;
    setBusy(true);
    const result = await transplant({
      environmentId: props.request.environmentId,
      input: {
        scopeId: props.request.scopeId,
        sourceEnvironmentId: props.request.sourceEnvironmentId,
      },
    });
    submitting.current = false;
    setBusy(false);
    if (result._tag === "Success") {
      Dialog.alert(
        gt`Move started`,
        gt`${{ title: props.request.suiteTitle }} stays read-only on ${{ machine: props.request.sourceLabel }} until the move finishes.`,
      );
      props.onStarted();
      props.onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not start the move.")),
    );
  };

  return (
    <Sheet title={gt`Transplant here`} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="text-sm leading-normal text-foreground">
          {gt`Move ${{ title: props.request.suiteTitle }} from ${{ machine: props.request.sourceLabel }} to this machine.`}
        </Text>
        {preflight === null && failure === null ? (
          <View className="flex-row items-center gap-2">
            <AppActivityIndicator colorClassName="accent-icon-muted" />
            <Text textRole="caption" className="text-foreground-muted">
              <T>Checking the move…</T>
            </Text>
          </View>
        ) : null}
        {preflight === null ? null : <PreflightReport preflight={preflight} />}
        {failure === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {failure}
          </Text>
        )}
        <View className="flex-row justify-end gap-2">
          <Button
            label={gt`Cancel`}
            size="compact"
            tone="text"
            disabled={busy}
            onPress={props.onClose}
          />
          <Button
            label={gt`Move here`}
            size="compact"
            tone="primary"
            loading={busy}
            disabled={!ready}
            onPress={() => void confirm()}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}

function PreflightReport(props: { readonly preflight: ControlPlanePreflight }) {
  return (
    <View className="gap-2">
      {props.preflight.runningTurn ? (
        <Text textRole="caption" className="text-foreground-muted">
          <T>A turn is running there. The move waits for it to finish.</T>
        </Text>
      ) : null}
      {props.preflight.blockers.map((blocker) => (
        <Text
          key={`${blocker.code}:${blocker.environmentId ?? ""}:${blocker.message}`}
          textRole="caption"
          className="text-danger-foreground"
        >
          {blocker.message}
        </Text>
      ))}
      {props.preflight.warnings.map((warning) => (
        <Text key={warning} textRole="caption" className="text-foreground-muted">
          {warning}
        </Text>
      ))}
      <Text textRole="caption" className="text-foreground-muted">
        {props.preflight.ok ? (
          <T>Everything is ready. The move starts when you confirm.</T>
        ) : (
          <T>Fix what is listed above, then try again.</T>
        )}
      </Text>
    </View>
  );
}

/**
 * Break-glass: the one way back from a Suite the leases left stuck. Only a person should take it,
 * so the sheet makes them name the Suite before this machine claims it at a new epoch.
 */
export function ForceUnlockSheet(props: {
  readonly request: ForceUnlockRequest | null;
  readonly onClose: () => void;
  readonly onUnlocked: () => void;
}) {
  return props.request === null ? null : (
    <ForceUnlockSheetBody
      key={`${props.request.environmentId}:${props.request.scopeId}`}
      request={props.request}
      onClose={props.onClose}
      onUnlocked={props.onUnlocked}
    />
  );
}

function ForceUnlockSheetBody(props: {
  readonly request: ForceUnlockRequest;
  readonly onClose: () => void;
  readonly onUnlocked: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const forceUnlock = useAtomCommand(controlPlaneCommands.forceUnlock, { reportFailure: false });
  const canForceUnlock = useAtomValue(
    controlPlaneCommands.forceUnlock.permissionAtom(props.request.environmentId),
  );
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const submitting = useRef(false);
  const confirmed = typed.trim() === props.request.suiteTitle && !busy && canForceUnlock;

  const confirm = async (): Promise<void> => {
    if (submitting.current || !confirmed) return;
    submitting.current = true;
    setBusy(true);
    const result = await forceUnlock({
      environmentId: props.request.environmentId,
      input: { scopeId: props.request.scopeId },
    });
    submitting.current = false;
    setBusy(false);
    if (result._tag === "Success") {
      Dialog.alert(
        gt`This machine owns the Suite again`,
        gt`It is writable here at epoch ${{ epoch: result.value.epoch }}.`,
      );
      props.onUnlocked();
      props.onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not unlock the Suite.")),
    );
  };

  return (
    <Sheet
      title={gt`Force unlock ${{ title: props.request.suiteTitle }}?`}
      onClose={props.onClose}
      dismissDisabled={busy}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="text-sm leading-normal text-foreground-secondary">
          <T>
            Use this only when the Suite is stuck locked on every machine. This machine becomes the
            owner at a new epoch. Another machine that still thinks it owns this Suite is fenced out
            and its later changes are not applied.
          </T>
        </Text>
        <View className="gap-1.5">
          <Text textRole="caption" className="text-foreground-muted">
            <T>Type the Suite title to confirm.</T>
          </Text>
          <TextInput
            accessibilityLabel={gt`Suite title`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            placeholder={props.request.suiteTitle}
            value={typed}
            onChangeText={setTyped}
          />
        </View>
        {failure === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {failure}
          </Text>
        )}
        <View className="flex-row justify-end gap-2">
          <Button
            label={gt`Cancel`}
            size="compact"
            tone="text"
            disabled={busy}
            onPress={props.onClose}
          />
          <Button
            label={gt`Force unlock`}
            size="compact"
            tone="danger"
            loading={busy}
            disabled={!confirmed}
            onPress={() => void confirm()}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}
