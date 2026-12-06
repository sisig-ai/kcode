import { EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { EmptyState } from "../components/ui/EmptyState";
import { useEnvironmentServerConfig, useThreadShell } from "../state/entities";
import { useWorkspaceState } from "../state/workspace";
import { openSettings } from "../features/settings/settings-navigation";
import { MaestroThreadSurface } from "./MaestroThreadSurface";
import { MaestroMonogram } from "./MaestroMonogram";
import {
  useEnsureMaestro,
  resolveMaestroModelSelection,
  useStartMaestroConversation,
} from "./ensure-maestro";
import { resolveMaestroEnvironmentId } from "./maestro-environment";
import {
  maestroConversationRef,
  maestroConversationsAtom,
  setMaestroConversation,
  setMaestroSheetVisible,
} from "./maestro-state";

type MaestroSheetRouteParams = {
  readonly environmentId?: string | string[];
};

function firstParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * Maestro's mobile panel: a form sheet over the workspace that presents the
 * Maestro conversation with the ordinary thread feed + composer.
 *
 * The conversation is a normal thread in the reserved Maestro project; this
 * route only anchors which environment's Maestro the user opened and keeps the
 * `orchestration.ensureMaestro` result for "new conversation" switches.
 */
export function MaestroSheet(props: StaticScreenProps<MaestroSheetRouteParams>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environments } = useWorkspaceState();
  const conversations = useAtomValue(maestroConversationsAtom);
  const ensureMaestro = useEnsureMaestro();
  const startConversation = useStartMaestroConversation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ensuredEnvironmentRef = useRef<string | null>(null);

  const requestedEnvironmentId = firstParam(props.route.params?.environmentId);
  const environmentId = resolveMaestroEnvironmentId({
    requested: requestedEnvironmentId === null ? null : EnvironmentId.make(requestedEnvironmentId),
    environments,
  });
  const conversation = environmentId === null ? null : (conversations[environmentId] ?? null);
  const conversationShell = useThreadShell(maestroConversationRef(conversation));
  const serverConfig = useEnvironmentServerConfig(environmentId);

  // The FAB floats beside the navigator, outside this sheet; tell it to hide.
  useFocusEffect(
    useCallback(() => {
      setMaestroSheetVisible(true);
      return () => setMaestroSheetVisible(false);
    }, []),
  );

  // Open the environment's Maestro conversation: reuse the anchor while its
  // thread is still in the shell index, otherwise re-run ensureMaestro (the
  // conversation was archived/deleted elsewhere, or this is the first open).
  useEffect(() => {
    if (environmentId === null) return;
    if (conversation !== null && conversationShell !== null) return;
    if (ensuredEnvironmentRef.current === environmentId) return;
    ensuredEnvironmentRef.current = environmentId;
    let cancelled = false;
    setPending(true);
    setError(null);
    void ensureMaestro({ environmentId }).then(
      (result) => {
        if (cancelled) return;
        setPending(false);
        if (result === null) {
          ensuredEnvironmentRef.current = null;
          setError("Maestro isn't available on this environment. Update the machine's KCode app.");
          return;
        }
        setMaestroConversation(result);
      },
      (cause: unknown) => {
        if (cancelled) return;
        ensuredEnvironmentRef.current = null;
        setPending(false);
        setError(cause instanceof Error ? cause.message : "Could not open Maestro.");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [conversation, conversationShell, ensureMaestro, environmentId]);

  const environmentLabel = useMemo(
    () =>
      environmentId === null
        ? null
        : (environments.find((environment) => environment.environmentId === environmentId)
            ?.environmentLabel ?? null),
    [environmentId, environments],
  );
  const modelLabel = conversationShell?.modelSelection.model ?? null;

  const onNewConversation = useCallback(() => {
    if (environmentId === null || conversation === null) return;
    const modelSelection = resolveMaestroModelSelection({ serverConfig, current: null });
    if (modelSelection === null) {
      Alert.alert(
        "No model available",
        "Set up a provider on this environment, then start a new conversation.",
      );
      return;
    }
    void startConversation({
      environmentId,
      projectId: conversation.projectId,
      modelSelection,
    }).then((result) => {
      if (result === null) {
        Alert.alert("Could not start a conversation", "Try again once the environment is online.");
        return;
      }
      setMaestroConversation(result);
    });
  }, [conversation, environmentId, serverConfig, startConversation]);

  const body = (() => {
    if (environmentId === null) {
      return (
        <View className="flex-1 justify-center px-6">
          <EmptyState
            title="No environment connected"
            detail="Connect a machine to talk to its Maestro."
            actionLabel="Manage environments"
            onAction={() => openSettings(navigation, "SettingsEnvironments")}
          />
        </View>
      );
    }
    if (error !== null) {
      return (
        <View className="flex-1 justify-center px-6">
          <EmptyState
            title="Maestro unavailable"
            detail={error}
            actionLabel="Close"
            onAction={() => navigation.goBack()}
          />
        </View>
      );
    }
    if (conversation === null) {
      return (
        <View className="flex-1 items-center justify-center gap-3">
          <ActivityIndicator />
          <Text className="text-sm text-foreground-muted">
            {pending ? "Waking Maestro…" : "Opening Maestro…"}
          </Text>
        </View>
      );
    }
    return (
      <MaestroThreadSurface
        // Remount when the conversation switches so the feed and composer
        // reset instead of carrying the previous thread's scroll state.
        key={`${conversation.environmentId}:${conversation.threadId}`}
        conversation={conversation}
      />
    );
  })();

  return (
    <View
      className="flex-1 bg-sheet-solid"
      // iOS owns the form sheet's grabber area; Android has no native bar here,
      // so the custom header clears the status bar itself.
      style={{ paddingTop: Platform.OS === "ios" ? 22 : insets.top + 8 }}
    >
      <View className="flex-row items-center gap-3 px-4 pb-3">
        <MaestroMonogram size={30} />
        <View className="min-w-0 flex-1">
          <Text className="font-kcode-bold text-base text-foreground">Maestro</Text>
          <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
            {[environmentLabel, modelLabel].filter(Boolean).join(" · ") || "Your orchestrator"}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New Maestro conversation"
          accessibilityState={{ disabled: conversation === null }}
          disabled={conversation === null}
          hitSlop={8}
          className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
          onPress={onNewConversation}
        >
          <SymbolView
            name="plus"
            size={19}
            tintColorClassName={conversation === null ? "icon-subtle" : "icon"}
            type="monochrome"
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close Maestro"
          hitSlop={8}
          className="h-9 w-9 items-center justify-center rounded-full active:opacity-60"
          onPress={() => navigation.goBack()}
        >
          <SymbolView name="xmark" size={18} tintColorClassName="icon" type="monochrome" />
        </Pressable>
      </View>
      <View className="h-px bg-border-subtle" />
      <View className="flex-1" style={{ paddingBottom: insets.bottom }}>
        {body}
      </View>
    </View>
  );
}
