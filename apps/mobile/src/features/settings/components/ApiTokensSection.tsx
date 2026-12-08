import * as Clipboard from "expo-clipboard";
import type { EnvironmentId, McpApiToken, McpApiTokenAuthority } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import * as Option from "effect/Option";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { Sheet } from "../../../components/ui/Sheet";
import { mcpApiTokenEnvironment } from "../../../state/mcpApiTokens";
import { useEnvironmentQuery } from "../../../state/query";
import { usePreparedConnection } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const AUTHORITY_COPY: Record<
  McpApiTokenAuthority,
  { readonly title: string | Msg; readonly detail: string | Msg }
> = {
  delegated: {
    title: msg("Delegated"),
    detail: msg("Acts with your authority, can approve, merge and push in a Suite turn."),
  },
  unattended: {
    title: msg("Unattended"),
    detail: msg("Acts on your behalf; Suites will not approve, merge or push on its turns."),
  },
};

const EXPIRY_CHOICES = [
  { value: "never", days: null },
  { value: "30", days: 30 },
  { value: "90", days: 90 },
  { value: "365", days: 365 },
] as const;

type ExpiryValue = (typeof EXPIRY_CHOICES)[number]["value"];

function formatTime(value: string): string {
  return new Date(value).toLocaleString();
}

/**
 * Static MCP API tokens for this environment. The secret appears once, in the sheet that follows
 * create; the list carries only labels, prefixes and timestamps.
 */
export function ApiTokensSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useAtomValue(mcpApiTokenEnvironment.create.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canWrite ? mcpApiTokenEnvironment.list({ environmentId, input: {} }) : null,
  );
  const createToken = useAtomCommand(mcpApiTokenEnvironment.create, { reportFailure: false });
  const revokeToken = useAtomCommand(mcpApiTokenEnvironment.revoke, { reportFailure: false });
  const prepared = usePreparedConnection(environmentId);
  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [authority, setAuthority] = useState<McpApiTokenAuthority>("delegated");
  const [expiry, setExpiry] = useState<ExpiryValue>("never");
  const [creating, setCreating] = useState(false);
  const [createFailure, setCreateFailure] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [created, setCreated] = useState<{ secret: string; token: McpApiToken } | null>(null);

  if (!canWrite) return null;

  const endpointUrl = Option.isSome(prepared)
    ? new URL("/mcp", prepared.value.httpBaseUrl).toString()
    : null;
  const tokens = query.data?.tokens ?? [];
  const trimmedLabel = label.trim();
  const canCreate = trimmedLabel.length > 0 && !creating;

  const closeCreate = () => {
    setCreateOpen(false);
    setLabel("");
    setAuthority("delegated");
    setExpiry("never");
    setCreateFailure(null);
  };

  const submit = async () => {
    if (!canCreate) return;
    const days = EXPIRY_CHOICES.find((choice) => choice.value === expiry)?.days ?? null;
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
      closeCreate();
      setCreated({ secret: result.value.secret, token: result.value.token });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setCreateFailure(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't create the token.`,
    );
  };

  const requestRevoke = (token: McpApiToken) => {
    Dialog.confirm({
      title: gt`Revoke this token?`,
      message: gt`An agent using ${{ label: token.label }} stops working immediately until you create a new token.`,
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () => void revoke(token),
    });
  };

  const revoke = async (token: McpApiToken) => {
    if (revokingId !== null) return;
    setRevokingId(token.id);
    const result = await revokeToken({ environmentId, input: { id: token.id } });
    setRevokingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't revoke that token.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  return (
    <>
      <SettingsSection title={gt`API tokens`}>
        <View className="gap-1 p-4">
          <Text className="text-sm text-foreground-muted">
            <T>
              Tokens let an outside agent or orchestrator call this environment's MCP endpoint with
              a bearer token, over plain HTTP on localhost, a LAN, or a tailnet.
            </T>
          </Text>
        </View>
        {query.error !== null ? (
          <ListActionRow
            label={gt`Couldn't load API tokens`}
            description={query.error}
            onPress={query.refresh}
          />
        ) : tokens.length === 0 ? (
          <View className="p-4">
            <Text className="text-sm text-foreground-muted">
              <T>No API tokens yet.</T>
            </Text>
          </View>
        ) : (
          tokens.map((token, index) => {
            const expires = token.expiresAt ? formatTime(token.expiresAt) : gt`Never`;
            const lastUsed = token.lastUsedAt ? formatTime(token.lastUsedAt) : gt`Never used`;
            return (
              <View
                key={token.id}
                className={index > 0 ? "gap-2 border-t border-border-subtle p-4" : "gap-2 p-4"}
              >
                <View className="flex-row items-center gap-2">
                  <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                    {token.label}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {m(AUTHORITY_COPY[token.authority].title)}
                  </Text>
                </View>
                <Text className="font-mono text-xs text-foreground-muted" selectable>
                  {token.prefix}…
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`Created ${{ time: formatTime(token.createdAt) }}`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`Expires: ${{ time: expires }}`}
                  {" · "}
                  {gt`Last used: ${{ time: lastUsed }}`}
                </Text>
                <Button
                  label={revokingId === token.id ? gt`Revoking…` : gt`Revoke`}
                  tone="danger"
                  size="compact"
                  disabled={revokingId !== null}
                  onPress={() => requestRevoke(token)}
                />
              </View>
            );
          })
        )}
        <ListActionRow label={gt`Create token`} icon="plus" onPress={() => setCreateOpen(true)} />
      </SettingsSection>

      {createOpen ? (
        <Sheet title={gt`Create API token`} onClose={closeCreate} dismissDisabled={creating}>
          <View className="flex-1 gap-4 px-5 pt-4">
            <Text className="text-sm text-foreground-muted">
              <T>Any agent holding this token can call this environment's MCP endpoint.</T>
            </Text>
            <View className="gap-1.5">
              <Text className="text-xs text-foreground-muted">
                <T>Label</T>
              </Text>
              <TextInput
                accessibilityLabel={gt`Token label`}
                autoFocus
                value={label}
                onChangeText={setLabel}
                placeholder={gt`e.g. Release orchestrator`}
              />
            </View>
            <SettingsSection title={gt`Authority`}>
              {(Object.keys(AUTHORITY_COPY) as ReadonlyArray<McpApiTokenAuthority>).map(
                (value, index) => (
                  <ListChoiceRow
                    key={value}
                    label={m(AUTHORITY_COPY[value].title)}
                    description={m(AUTHORITY_COPY[value].detail)}
                    selected={authority === value}
                    separated={index > 0}
                    disabled={creating}
                    onPress={() => setAuthority(value)}
                  />
                ),
              )}
            </SettingsSection>
            <SettingsSection title={gt`Expires`}>
              {EXPIRY_CHOICES.map((choice, index) => (
                <ListChoiceRow
                  key={choice.value}
                  label={
                    choice.value === "never"
                      ? gt`Never`
                      : gt`${{ days: Number(choice.value) }} days`
                  }
                  selected={expiry === choice.value}
                  separated={index > 0}
                  disabled={creating}
                  onPress={() => setExpiry(choice.value)}
                />
              ))}
            </SettingsSection>
            {createFailure !== null ? (
              <Text className="text-sm text-danger-foreground">{createFailure}</Text>
            ) : null}
            <View className="flex-row justify-end gap-3">
              <Button
                label={gt`Cancel`}
                tone="secondary"
                disabled={creating}
                onPress={closeCreate}
              />
              <Button
                label={creating ? gt`Creating…` : gt`Create token`}
                loading={creating}
                disabled={!canCreate}
                onPress={() => void submit()}
              />
            </View>
          </View>
        </Sheet>
      ) : null}

      {created ? (
        <CreatedTokenSheet
          secret={created.secret}
          endpointUrl={endpointUrl}
          onClose={() => setCreated(null)}
        />
      ) : null}
    </>
  );
}

function CreatedTokenSheet({
  secret,
  endpointUrl,
  onClose,
}: {
  readonly secret: string;
  readonly endpointUrl: string | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [copied, setCopied] = useState<string | null>(null);
  const snippet = endpointUrl ? `URL: ${endpointUrl}\nAuthorization: Bearer ${secret}` : null;
  const copy = (key: string, value: string) => {
    void Clipboard.setStringAsync(value).then(
      () => setCopied(key),
      () => undefined,
    );
  };
  return (
    <Sheet title={gt`Copy your token`} onClose={onClose}>
      <View className="flex-1 gap-4 px-5 pt-4">
        <Text className="text-sm text-foreground-muted">
          <T>This secret is shown once. Store it with the agent that will use it.</T>
        </Text>
        <View className="gap-1.5">
          <Text className="text-xs text-foreground-muted">
            <T>Secret</T>
          </Text>
          <Text selectable className="font-mono text-xs text-foreground">
            {secret}
          </Text>
          <Button
            label={copied === "secret" ? gt`Copied` : gt`Copy secret`}
            tone="secondary"
            size="compact"
            onPress={() => copy("secret", secret)}
          />
        </View>
        {endpointUrl !== null && snippet !== null ? (
          <>
            <View className="gap-1.5">
              <Text className="text-xs text-foreground-muted">
                <T>MCP endpoint</T>
              </Text>
              <Text selectable className="font-mono text-xs text-foreground">
                {endpointUrl}
              </Text>
              <Button
                label={copied === "url" ? gt`Copied` : gt`Copy endpoint`}
                tone="secondary"
                size="compact"
                onPress={() => copy("url", endpointUrl)}
              />
            </View>
            <View className="gap-1.5">
              <Text className="text-xs text-foreground-muted">
                <T>Connection details</T>
              </Text>
              <Text selectable className="font-mono text-xs text-foreground">
                {snippet}
              </Text>
              <Button
                label={copied === "snippet" ? gt`Copied` : gt`Copy snippet`}
                tone="secondary"
                size="compact"
                onPress={() => copy("snippet", snippet)}
              />
            </View>
          </>
        ) : null}
        <Text className="text-sm text-warning">
          <T>This secret will not be shown again.</T>
        </Text>
        <Button label={gt`Done`} onPress={onClose} />
      </View>
    </Sheet>
  );
}
