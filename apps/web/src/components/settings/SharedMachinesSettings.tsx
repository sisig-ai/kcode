import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@kcode/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type ClientConnectionSummary,
  type EnvironmentId,
  type TimestampFormat,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { useNowSecond } from "../../hooks/useNowSecond";
import { useClientSettings } from "../../hooks/useSettings";
import { textDirection } from "../../textDirection";
import { formatExpiresInLabel } from "../../timestampFormat";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  clientConnectionsEnvironment,
  sharedClientConnections,
  unshareClientConnectionRequest,
  useSharedMachines,
} from "~/state/clientConnections";
import { useEnvironmentScope } from "~/state/session";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function SharedMachinesSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const machines = useSharedMachines(environmentId, { enabled: canWrite });
  const unshare = useAtomCommand(clientConnectionsEnvironment.unshare, {
    label: "stop sharing machine",
    reportFailure: false,
  });
  // Shared connections can change in the desktop app without a push to this server.
  useLiveRefresh(
    () => {
      if (!machines.isPending) machines.refresh();
    },
    {
      key: `shared-machines:${environmentId}`,
      intervalMs: null,
      refreshOnShow: true,
      enabled: canWrite && machines.available,
    },
  );

  if (!canWrite || !machines.available) return null;

  const stopSharing = async (connection: ClientConnectionSummary) => {
    const result = await unshare(
      unshareClientConnectionRequest(environmentId, connection.environmentId),
    );
    if (result._tag === "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Removed ${{ machine: connection.label }} from this server`,
        }),
      );
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not stop sharing ${{ machine: connection.label }}`,
          description: atomCommandFailureMessage(result, m),
        }),
      );
    }
  };

  return (
    <SharedMachinesSection
      connections={machines.connections}
      isPending={machines.isPending}
      error={machines.error}
      canWrite={canWrite}
      onStop={stopSharing}
    />
  );
}

export function SharedMachinesSection({
  connections,
  isPending,
  error,
  canWrite,
  onStop,
}: {
  readonly connections: ReadonlyArray<ClientConnectionSummary>;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly canWrite: boolean;
  readonly onStop: (connection: ClientConnectionSummary) => Promise<void> | void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMs = useNowSecond();
  const [stopping, setStopping] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  if (!canWrite) return null;
  const shared = sharedClientConnections(connections);
  // React Compiler cannot analyze try/finally in a component; catching before finally also keeps
  // a synchronous throw or rejection from going unhandled while the row is re-enabled.
  const stopSharing = (connection: ClientConnectionSummary) => {
    setStopping((current) => new Set(current).add(connection.environmentId));
    void Promise.resolve()
      .then(() => onStop(connection))
      .catch(() => undefined)
      .finally(() => {
        setStopping((current) => {
          const next = new Set(current);
          next.delete(connection.environmentId);
          return next;
        });
      });
  };
  return (
    <SettingsSection
      title={gt`Shared machines`}
      description={
        <>
          <T>Machines the KCode desktop app shares with this server from its saved connections.</T>{" "}
          <T>Anyone with write access to this server can use them.</T>{" "}
          <T>
            Stopping sharing removes the connection from this server now; the desktop app shares it
            again the next time its saved connections sync.
          </T>
        </>
      }
    >
      {error !== null ? (
        <SettingsRow title={gt`Could not load shared machines`} description={error} />
      ) : isPending && shared.length === 0 ? (
        <SettingsRow title={gt`Loading shared machines…`} role="status" />
      ) : shared.length === 0 ? (
        <SettingsRow
          title={gt`No shared machines`}
          description={
            <>
              <T>No machines are shared with this server.</T>{" "}
              <T>Share saved connections with it from the KCode desktop app.</T>
            </>
          }
        />
      ) : (
        shared.map((connection) => (
          <SharedMachineRow
            key={connection.environmentId}
            connection={connection}
            stopping={stopping.has(connection.environmentId)}
            timestampFormat={timestampFormat}
            nowMs={nowMs}
            onStop={() => void stopSharing(connection)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function SharedMachineRow({
  connection,
  stopping,
  timestampFormat,
  nowMs,
  onStop,
}: {
  readonly connection: ClientConnectionSummary;
  readonly stopping: boolean;
  readonly timestampFormat: TimestampFormat;
  readonly nowMs: number;
  readonly onStop: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [primaryUrl, ...otherUrls] = connection.urls ?? [];
  const expiresIso = DateTime.formatIso(connection.expiresAt);
  const expiresLabel = formatExpiresInLabel(expiresIso, nowMs, m);
  const expiresAbsolute = formatAccessTimestamp(expiresIso, timestampFormat);
  return (
    <SettingsRow
      title={<span dir={textDirection(connection.label)}>{connection.label}</span>}
      description={
        primaryUrl === undefined ? undefined : (
          <span className="flex min-w-0 items-center gap-1.5">
            <code className="min-w-0 truncate font-mono">{primaryUrl}</code>
            {otherUrls.length > 0 ? (
              <SharedTooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="shrink-0 underline decoration-dotted underline-offset-2"
                  />
                }
                label={otherUrls.join(", ")}
              >
                {gt`${plural(
                  { count: otherUrls.length },
                  {
                    one: part`${{ count: otherUrls.length }} more address`,
                    other: part`${{ count: otherUrls.length }} more addresses`,
                  },
                )}`}
              </SharedTooltipTrigger>
            ) : null}
          </span>
        )
      }
      status={
        expiresLabel === "" ? null : (
          <SharedTooltipTrigger render={<span />} label={expiresAbsolute}>
            {expiresLabel}
          </SharedTooltipTrigger>
        )
      }
      control={
        <Button size="xs" variant="destructive-outline" disabled={stopping} onClick={onStop}>
          {stopping ? gt`Stopping…` : gt`Stop sharing`}
        </Button>
      }
    />
  );
}
