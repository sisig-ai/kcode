import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  McpApiToken,
  McpApiTokenAuthority,
  TimestampFormat,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CopyIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { mcpApiTokenEnvironment } from "../../state/mcpApiTokens";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useClientSettings } from "../../hooks/useSettings";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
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
  DialogFooter,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
const AUTHORITY_LABEL: Record<McpApiTokenAuthority, string> = {
  delegated: msg("Delegated"),
  unattended: msg("Unattended"),
};

const EXPIRY_OPTIONS = [
  { value: "never", days: null },
  { value: "30", days: 30 },
  { value: "90", days: 90 },
  { value: "365", days: 365 },
] as const;

type ExpiryValue = (typeof EXPIRY_OPTIONS)[number]["value"];

function expiryLabel(value: ExpiryValue, gt: ReturnType<typeof useGT>): string {
  if (value === "never") return gt`Never`;
  return gt`${{ days: Number(value) }} days`;
}

export function McpApiTokensSettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const origin = useEnvironmentHttpBaseUrl(environmentId);
  const canWrite = useAtomValue(mcpApiTokenEnvironment.create.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canWrite ? mcpApiTokenEnvironment.list({ environmentId, input: {} }) : null,
  );
  const createToken = useAtomCommand(mcpApiTokenEnvironment.create, { reportFailure: false });
  const revokeToken = useAtomCommand(mcpApiTokenEnvironment.revoke, { reportFailure: false });
  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [authority, setAuthority] = useState<McpApiTokenAuthority>("delegated");
  const [expiry, setExpiry] = useState<ExpiryValue>("never");
  const [creating, setCreating] = useState(false);
  const [createFailure, setCreateFailure] = useState<string | null>(null);
  const [created, setCreated] = useState<{ secret: string; token: McpApiToken } | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  if (!canWrite) return null;

  const endpointUrl = origin ? new URL("/mcp", origin).toString() : null;
  const tokens = query.data?.tokens ?? [];
  const trimmedLabel = label.trim();
  const canCreate = trimmedLabel.length > 0 && !creating;

  const resetCreateForm = () => {
    setLabel("");
    setAuthority("delegated");
    setExpiry("never");
    setCreateFailure(null);
  };

  const submitCreate = async () => {
    if (!canCreate) return;
    const days = EXPIRY_OPTIONS.find((option) => option.value === expiry)?.days ?? null;
    setCreating(true);
    setCreateFailure(null);
    const result = await createToken({
      environmentId,
      input: {
        label: trimmedLabel,
        authority,
        ...(days === null ? {} : { expiresInDays: days }),
      },
    });
    setCreating(false);
    if (result._tag === "Success") {
      setCreateOpen(false);
      resetCreateForm();
      setCreated({ secret: result.value.secret, token: result.value.token });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setCreateFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't create the token.`,
    );
  };

  const revoke = async (id: McpApiToken["id"]) => {
    if (revokingId !== null) return;
    setRevokingId(id);
    const result = await revokeToken({ environmentId, input: { id } });
    setRevokingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Couldn't revoke that token.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const createControl = (
    <Dialog
      open={createOpen}
      onOpenChange={(open) => {
        setCreateOpen(open);
        if (!open) resetCreateForm();
      }}
    >
      <DialogTrigger
        render={
          <Button size="xs" variant="default">
            <PlusIcon className="size-3" />
            <T>Create token</T>
          </Button>
        }
      />
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Create API token</T>
          </DialogTitle>
          <DialogDescription>
            <T>Any agent holding this token can call this environment's MCP endpoint.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Label</T>
            </span>
            <Input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={gt`e.g. Release orchestrator`}
              disabled={creating}
              autoFocus
            />
          </label>
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-foreground">
              <T>Authority</T>
            </h3>
            <RadioGroup
              value={authority}
              onValueChange={(value) => setAuthority(value as McpApiTokenAuthority)}
            >
              <label className="flex cursor-pointer items-start gap-3">
                <Radio value="delegated" disabled={creating} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-foreground">
                    <T>Delegated</T>
                  </span>
                  <span className="block text-xs leading-snug text-muted-foreground">
                    <T>Acts with your authority, can approve, merge and push in a Suite turn.</T>
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3">
                <Radio value="unattended" disabled={creating} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-xs font-medium text-foreground">
                    <T>Unattended</T>
                  </span>
                  <span className="block text-xs leading-snug text-muted-foreground">
                    <T>Acts on your behalf; Suites will not approve, merge or push on its turns.</T>
                  </span>
                </span>
              </label>
            </RadioGroup>
          </section>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              <T>Expires</T>
            </span>
            <Select
              value={expiry}
              onValueChange={(value) => {
                if (value !== null) setExpiry(value as ExpiryValue);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Expiry`}>
                <SelectValue>{(value: ExpiryValue) => expiryLabel(value, gt)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {EXPIRY_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {expiryLabel(option.value, gt)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
          {createFailure !== null ? (
            <p className="text-destructive text-xs">{createFailure}</p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!canCreate} onClick={() => void submitCreate()}>
            {creating ? gt`Creating…` : gt`Create token`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return (
    <>
      <FoldedSettingsSection
        id="api-tokens"
        title={gt`API tokens`}
        summary={tokens.length === 0 ? gt`None yet` : gt`${{ count: tokens.length }} tokens`}
        control={createControl}
      >
        {query.error !== null ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <p className="text-xs text-muted-foreground">{query.error}</p>
            <Button size="xs" variant="outline" onClick={query.refresh}>
              <T>Retry</T>
            </Button>
          </div>
        ) : tokens.length === 0 ? (
          <div className={ITEM_ROW_CLASSNAME}>
            <p className="text-xs text-muted-foreground/60">
              <T>
                No API tokens yet. Create one for an outside agent or orchestrator that cannot sign
                in.
              </T>
            </p>
          </div>
        ) : (
          tokens.map((token) => (
            <McpApiTokenRow
              key={token.id}
              token={token}
              timestampFormat={timestampFormat}
              revoking={revokingId === token.id}
              onRevoke={() => void revoke(token.id)}
            />
          ))
        )}
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-2xs text-muted-foreground/70">
            <T>
              Tokens call this environment's MCP endpoint with a bearer token, over plain HTTP on
              localhost, a LAN, or a tailnet.
            </T>
          </p>
        </div>
      </FoldedSettingsSection>
      {created ? (
        <CreatedTokenDialog
          secret={created.secret}
          endpointUrl={endpointUrl}
          onClose={() => setCreated(null)}
        />
      ) : null}
    </>
  );
}

function McpApiTokenRow({
  token,
  timestampFormat,
  revoking,
  onRevoke,
}: {
  readonly token: McpApiToken;
  readonly timestampFormat: TimestampFormat;
  readonly revoking: boolean;
  readonly onRevoke: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard } = useCopyToClipboard();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const expires = token.expiresAt
    ? formatAccessTimestamp(token.expiresAt, timestampFormat)
    : gt`Never`;
  const lastUsed = token.lastUsedAt
    ? formatAccessTimestamp(token.lastUsedAt, timestampFormat)
    : gt`Never used`;

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="text-sm font-medium text-foreground">{token.label}</h3>
            <span className="rounded-md border border-border/50 bg-muted/50 px-1 py-0.5 text-3xs text-muted-foreground/80">
              {m(AUTHORITY_LABEL[token.authority])}
            </span>
          </div>
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            <code className="font-mono">{token.prefix}…</code>
            <button
              type="button"
              className="rounded-sm text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              aria-label={gt`Copy token prefix`}
              onClick={() => copyToClipboard(token.prefix, undefined)}
            >
              <CopyIcon className="size-3" aria-hidden />
            </button>
            <span aria-hidden> · </span>
            <span>{gt`Created ${{ time: formatAccessTimestamp(token.createdAt, timestampFormat) }}`}</span>
          </p>
          <p className="text-xs text-muted-foreground">
            {gt`Expires: ${{ time: expires }}`}
            <span aria-hidden> · </span>
            {gt`Last used: ${{ time: lastUsed }}`}
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={revoking}
            onClick={() => setConfirmOpen(true)}
          >
            {revoking ? gt`Revoking…` : gt`Revoke`}
          </Button>
          <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  <T>Revoke this token?</T>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  <T>
                    An agent using <Var>{token.label}</Var> stops working immediately until you
                    create a new token.
                  </T>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="outline" />}>
                  <T>Cancel</T>
                </AlertDialogClose>
                <AlertDialogClose render={<Button variant="destructive" />} onClick={onRevoke}>
                  <T>Revoke</T>
                </AlertDialogClose>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </div>
      </div>
    </div>
  );
}

function CreatedTokenDialog({
  secret,
  endpointUrl,
  onClose,
}: {
  readonly secret: string;
  readonly endpointUrl: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const snippet = endpointUrl ? `URL: ${endpointUrl}\nAuthorization: Bearer ${secret}` : null;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Copy your token</T>
          </DialogTitle>
          <DialogDescription>
            <T>This secret is shown once. Store it with the agent that will use it.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              <T>Secret</T>
            </span>
            <div className="flex items-center gap-2">
              <Input readOnly value={secret} aria-label={gt`Secret`} font="mono" size="sm" />
              <Button
                size="xs"
                variant="outline"
                onClick={() => copyToClipboard(secret, undefined)}
              >
                {isCopied ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            </div>
          </label>
          {endpointUrl !== null && snippet !== null ? (
            <>
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>MCP endpoint</T>
                </span>
                <div className="flex items-center gap-2">
                  <Input
                    readOnly
                    value={endpointUrl}
                    aria-label={gt`MCP endpoint`}
                    font="mono"
                    size="sm"
                  />
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => copyToClipboard(endpointUrl, undefined)}
                  >
                    <T>Copy</T>
                  </Button>
                </div>
              </label>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Connection details</T>
                </span>
                <pre className="overflow-x-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-input bg-muted/25 p-2 font-mono text-xs">
                  {snippet}
                </pre>
                <Button
                  size="xs"
                  variant="outline"
                  className="self-start"
                  onClick={() => copyToClipboard(snippet, undefined)}
                >
                  <T>Copy snippet</T>
                </Button>
              </div>
            </>
          ) : null}
          <p className="text-xs text-warning">
            <T>This secret will not be shown again.</T>
          </p>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button onClick={onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
