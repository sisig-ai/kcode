import type { EnvironmentId } from "@kcode/contracts";
import { useNavigation } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { useConnectLinkedEnvironment } from "../../state/linkedThread";

interface LinkedEnvironmentConnectProps {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

function useLinkedEnvironmentConnectAction(props: LinkedEnvironmentConnectProps) {
  const navigation = useNavigation();
  const connection = useConnectLinkedEnvironment({
    viaEnvironmentId: props.viaEnvironmentId,
    environmentId: props.environmentId,
    label: props.label,
  });
  const shown = useRef(true);
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- records unmount so a connect that resolves after the view is gone navigates nowhere
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const connect = async () => {
    const outcome = await connection.connect();
    if (outcome.type === "unreachable" || !shown.current) return;
    if (outcome.type === "connected") return;
    navigation.navigate("ConnectionsNew", { linked: String(props.environmentId) });
  };
  return { state: connection.state, connect };
}

function LinkedEnvironmentConnectNotice(props: {
  readonly label: string;
  readonly state: ReturnType<typeof useLinkedEnvironmentConnectAction>["state"];
}) {
  const gt = useGT();
  if (props.state.phase === "connecting") {
    return (
      <Text accessibilityLiveRegion="polite" className="px-2 text-xs text-foreground-muted">
        {gt`Connecting to ${{ environment: props.label }}...`}
      </Text>
    );
  }
  if (props.state.phase === "unreachable") {
    return (
      <View
        accessibilityLiveRegion="polite"
        className="gap-1 rounded-2xl border border-danger-border bg-danger px-3.5 py-3"
      >
        <Text className="font-kcode-medium text-sm text-danger-foreground">
          {gt`${{ label: props.state.label }} is not reachable from this device`}
        </Text>
        <Text className="text-sm text-danger-foreground">
          <T>Join a network it is on, such as its Tailscale network, and try again.</T>
        </Text>
      </View>
    );
  }
  return null;
}

export function LinkedEnvironmentConnectRow(props: LinkedEnvironmentConnectProps) {
  const gt = useGT();
  const { state, connect } = useLinkedEnvironmentConnectAction(props);
  const connecting = state.phase === "connecting";
  return (
    <View className="gap-2">
      <View className="overflow-hidden rounded-2xl bg-grouped-card">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Connect to ${{ label: props.label }}`}
          accessibilityState={{ disabled: connecting, busy: connecting }}
          disabled={connecting}
          className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
          onPress={() => void connect()}
        >
          <Text className="min-w-0 flex-1 text-base text-primary-text" numberOfLines={1}>
            {connecting
              ? gt`Connecting to ${{ environment: props.label }}...`
              : gt`Connect to ${{ label: props.label }}`}
          </Text>
          {connecting ? (
            <AppActivityIndicator colorClassName="accent-icon-muted" />
          ) : (
            <SymbolView
              name="plus"
              size={16}
              tintColorClassName="accent-primary-text"
              type="monochrome"
              weight="semibold"
            />
          )}
        </Pressable>
      </View>
      <LinkedEnvironmentConnectNotice label={props.label} state={state} />
    </View>
  );
}

export function LinkedEnvironmentConnectButton(props: LinkedEnvironmentConnectProps) {
  const gt = useGT();
  const { state, connect } = useLinkedEnvironmentConnectAction(props);
  const connecting = state.phase === "connecting";
  return (
    <View className="items-center gap-3">
      <Button
        label={gt`Connect`}
        tone="primary"
        loading={connecting}
        disabled={connecting}
        onPress={() => void connect()}
      />
      <LinkedEnvironmentConnectNotice label={props.label} state={state} />
    </View>
  );
}
