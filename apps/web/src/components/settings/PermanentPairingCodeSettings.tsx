import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { managedCapabilityDenial } from "@kcode/client-runtime/contract-labels";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import {
  formatPermanentPairingCode,
  type AdvertisedEndpoint,
  type EnvironmentId,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { authEnvironment } from "~/state/auth";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  MASKED_PERMANENT_PAIRING_CODE,
  formatAccessTimestamp,
  resolvePermanentCodePairingUrl,
} from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

type PendingAction = "turn-on" | "rotate" | "reveal" | "revoke" | "copy-code" | "copy-link";

export function PermanentPairingCodeSettings({
  environmentId,
  canRead,
  canWrite,
  canManage,
  servedByEnvironment,
  endpointUrl,
  endpoints,
  defaultEndpointKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly canManage: boolean;
  /** Whether this page is served by the environment the code pairs with. */
  readonly servedByEnvironment: boolean;
  readonly endpointUrl: string | null | undefined;
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly defaultEndpointKey: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const denial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "permanentPairingCode",
    m,
  );
  const statusQuery = useEnvironmentQuery(
    canRead ? authEnvironment.permanentPairingCodeStatus({ environmentId, input: null }) : null,
    m,
  );
  const rotateCommand = useAtomCommand(authEnvironment.rotatePermanentPairingCode, {
    reportFailure: false,
  });
  const revealCommand = useAtomCommand(authEnvironment.revealPermanentPairingCode, {
    reportFailure: false,
  });
  const revokeCommand = useAtomCommand(authEnvironment.revokePermanentPairingCode, {
    reportFailure: false,
  });
  const copyCode = useCopyToClipboard();
  const copyLink = useCopyToClipboard();
  const [revealed, setRevealed] = useState<{
    readonly id: string;
    readonly credential: string;
    readonly supersededId?: string | null;
  } | null>(null);
  const [createdAtOverride, setCreatedAtOverride] = useState<{
    readonly id: string;
    readonly createdAtIso: string;
    readonly supersededId?: string | null;
  } | null>(null);
  const [revealUnavailable, setRevealUnavailable] = useState(false);
  const [turnOnOpen, setTurnOnOpen] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);

  const codeStatus = statusQuery.data?.code ?? null;
  const isOn = codeStatus !== null;
  const belongsToCurrentCode = (id: string, supersededId: string | null | undefined): boolean =>
    (codeStatus !== null && codeStatus.id === id) ||
    (supersededId !== undefined && (codeStatus?.id ?? null) === supersededId);
  const shownCredential =
    revealed !== null && belongsToCurrentCode(revealed.id, revealed.supersededId)
      ? revealed.credential
      : null;
  const createdAtIso =
    createdAtOverride !== null &&
    belongsToCurrentCode(createdAtOverride.id, createdAtOverride.supersededId)
      ? createdAtOverride.createdAtIso
      : codeStatus !== null
        ? DateTime.formatIso(codeStatus.createdAt)
        : null;

  const pairingUrlFor = (credential: string): string | null =>
    resolvePermanentCodePairingUrl(
      {
        endpoints,
        defaultEndpointKey,
        endpointUrl,
        servedByEnvironment,
        currentHref: window.location.href,
      },
      credential,
    );
  const shownPairingUrl = shownCredential !== null ? pairingUrlFor(shownCredential) : null;
  const canBuildPairingUrl = pairingUrlFor("pairing-code") !== null;

  const reportFailure = <A, E>(result: AtomCommandResult<A, E>, title: string): void => {
    if (isAtomCommandInterrupted(result) || result._tag !== "Failure") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Try again in a moment.`,
      }),
    );
  };

  const rotateAndReveal = async (kind: "turn-on" | "rotate") => {
    if (pending !== null || !canWrite || !canManage) return;
    const supersededId = codeStatus?.id ?? null;
    setPending(kind);
    setRevealUnavailable(false);
    const result = await rotateCommand({ environmentId, input: null });
    setPending(null);
    if (result._tag === "Success") {
      setRevealed({ id: result.value.id, credential: result.value.credential, supersededId });
      setCreatedAtOverride({
        id: result.value.id,
        createdAtIso: DateTime.formatIso(result.value.createdAt),
        supersededId,
      });
      setTurnOnOpen(false);
      setRotateOpen(false);
      statusQuery.refresh();
      return;
    }
    reportFailure(
      result,
      kind === "turn-on"
        ? gt`Could not turn on permanent pairing code`
        : gt`Could not rotate permanent pairing code`,
    );
  };

  const fetchCredential = async (
    pendingKind: PendingAction,
    show: boolean,
  ): Promise<string | null> => {
    statusQuery.refresh();
    if (!canManage) return null;
    if (shownCredential !== null) return shownCredential;
    if (pending !== null) return null;
    setPending(pendingKind);
    const result = await revealCommand({ environmentId, input: null });
    setPending(null);
    if (result._tag === "Success") {
      if (result.value.code === null) {
        setRevealUnavailable(true);
        statusQuery.refresh();
        return null;
      }
      if (show) {
        setRevealed({
          id: result.value.code.id,
          credential: result.value.code.credential,
        });
        setRevealUnavailable(false);
      }
      return result.value.code.credential;
    }
    reportFailure(result, gt`Could not reveal permanent pairing code`);
    return null;
  };

  const copyCodeNow = async () => {
    if (pending !== null || !canWrite || !canManage) return;
    const credential = await fetchCredential("copy-code", false);
    if (credential !== null) {
      copyCode.copyToClipboard(formatPermanentPairingCode(credential), undefined);
    }
  };

  const copyLinkNow = async () => {
    if (pending !== null || !canWrite || !canManage) return;
    const credential = await fetchCredential("copy-link", false);
    if (credential === null) return;
    const url = pairingUrlFor(credential);
    if (url !== null) copyLink.copyToClipboard(url, undefined);
  };

  const hideCode = () => {
    setRevealed(null);
    setRevealUnavailable(false);
  };

  const revokeCode = async () => {
    if (pending !== null || !canWrite) return;
    setPending("revoke");
    const result = await revokeCommand({ environmentId, input: null });
    setPending(null);
    if (result._tag === "Success") {
      setRevealed(null);
      setCreatedAtOverride(null);
      setRevealUnavailable(false);
      setRevokeOpen(false);
      statusQuery.refresh();
      return;
    }
    reportFailure(result, gt`Could not revoke permanent pairing code`);
  };

  const busy = pending !== null;
  const isLoadingStatus = canRead && statusQuery.isPending && statusQuery.data === null;

  if (statusQuery.data?.unsupported === true) return null;

  return (
    <>
      <SettingsSection
        id="permanent-pairing-code"
        title={gt`Permanent pairing code`}
        description={gt`One reusable code that never expires. It works only from this machine, your local network, or your Tailnet.`}
      >
        <div className={ITEM_ROW_CLASSNAME}>
          <div className={ITEM_ROW_INNER_CLASSNAME}>
            <div className="min-w-0 flex-1 space-y-1">
              {!canRead ? (
                <p className="text-xs text-muted-foreground">
                  <T>This connection can create access links but cannot view authorized clients.</T>
                </p>
              ) : isLoadingStatus ? (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner size="sm" />
                  {gt`Loading…`}
                </p>
              ) : statusQuery.error !== null ? (
                <p className="text-xs text-destructive">{statusQuery.error}</p>
              ) : !isOn ? (
                <p className="text-sm text-muted-foreground">{gt({
                  context: "pairing code is off",
                })`Off`}</p>
              ) : (
                <>
                  <p className="text-sm text-foreground">
                    {createdAtIso !== null
                      ? gt`On · created ${{ time: formatAccessTimestamp(createdAtIso, timestampFormat) }}`
                      : gt({ context: "pairing code is on" })`On`}
                  </p>
                  <code className="block font-mono text-sm text-foreground">
                    {shownCredential !== null
                      ? formatPermanentPairingCode(shownCredential)
                      : MASKED_PERMANENT_PAIRING_CODE}
                  </code>
                  {revealUnavailable ? (
                    <p className="text-xs text-warning">
                      <T>This code can no longer be shown. Rotate it to get a new one.</T>
                    </p>
                  ) : null}
                  <p className="text-2xs text-muted-foreground/70">
                    <T>
                      Not usable through KCode Connect, Tailscale Serve or Funnel, or a reverse
                      proxy. Use a one-time pairing link there.
                    </T>
                  </p>
                  {!canBuildPairingUrl ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        No local network or Tailnet address is advertised, so there is no link or
                        QR. Enter the code on the device instead.
                      </T>
                    </p>
                  ) : null}
                </>
              )}
            </div>
            {canRead && statusQuery.error !== null ? (
              <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                <Button size="xs" variant="outline" onClick={statusQuery.refresh}>
                  <T>Retry</T>
                </Button>
              </div>
            ) : canWrite && canRead && !isLoadingStatus && statusQuery.error === null ? (
              <div className="flex w-full shrink-0 flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                {!isOn ? (
                  !canManage ? null : denial !== undefined ? (
                    <ManagedControl reason={denial}>
                      <Button size="xs" variant="default" disabled>
                        {gt`Turn on`}
                      </Button>
                    </ManagedControl>
                  ) : (
                    <Button size="xs" variant="default" onClick={() => setTurnOnOpen(true)}>
                      {gt`Turn on`}
                    </Button>
                  )
                ) : (
                  <>
                    {canManage ? (
                      shownCredential !== null ? (
                        <Button size="xs" variant="outline" disabled={busy} onClick={hideCode}>
                          {gt`Hide`}
                        </Button>
                      ) : (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void fetchCredential("reveal", true)}
                        >
                          {pending === "reveal" ? gt`Revealing…` : gt`Reveal`}
                        </Button>
                      )
                    ) : null}
                    {canManage ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void copyCodeNow()}
                      >
                        {copyCode.isCopied ? <T>Copied</T> : <T>Copy code</T>}
                      </Button>
                    ) : null}
                    {canManage && canBuildPairingUrl ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void copyLinkNow()}
                      >
                        {copyLink.isCopied ? <T>Copied</T> : <T>Copy link</T>}
                      </Button>
                    ) : null}
                    {canManage ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setRotateOpen(true)}
                      >
                        {gt`Rotate`}
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={busy}
                      onClick={() => setRevokeOpen(true)}
                    >
                      {gt`Revoke`}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
          </div>
          {isOn && shownCredential !== null && shownPairingUrl !== null ? (
            <div className="mt-3 flex justify-center border-t border-border/50 pt-3">
              <div className="w-fit rounded-xl bg-white p-3">
                <QRCodeSvg
                  value={shownPairingUrl}
                  size={168}
                  level="M"
                  marginSize={1}
                  title={gt`Pairing link. Scan to open on another device`}
                />
              </div>
            </div>
          ) : null}
        </div>
      </SettingsSection>

      <Dialog
        open={turnOnOpen && denial === undefined}
        onOpenChange={(open) => {
          if (!busy) setTurnOnOpen(open);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Turn on permanent pairing code?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Anyone on your local network or Tailnet who has this code can pair a device with
                full access, at any time, until you revoke it.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={busy} onClick={() => setTurnOnOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={busy} onClick={() => void rotateAndReveal("turn-on")}>
              {pending === "turn-on" ? gt`Turning on…` : gt`Turn on`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={rotateOpen}
        onOpenChange={(open) => {
          if (!busy) setRotateOpen(open);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Rotate permanent pairing code?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                The current code stops working for new pairings. Devices already paired stay paired.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={busy} onClick={() => setRotateOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button disabled={busy} onClick={() => void rotateAndReveal("rotate")}>
              {pending === "rotate" ? gt`Rotating…` : gt`Rotate`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={revokeOpen}
        onOpenChange={(open) => {
          if (!busy) setRevokeOpen(open);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Revoke permanent pairing code?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                New devices can no longer pair with it. Devices already paired stay paired; revoke
                them one by one in Authorized clients if needed.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={busy} onClick={() => setRevokeOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void revokeCode()}>
              {pending === "revoke" ? gt`Revoking…` : gt`Revoke`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
