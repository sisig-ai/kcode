import type { EnvironmentId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../components/ui/AppText";
import { APP_BAR_HEIGHT, IOS_NAV_BAR_HEIGHT } from "../lib/layoutMetrics";
import { useThreadShell, useThreadShells } from "../state/entities";
import { useWorkspaceState } from "../state/workspace";
import { MaestroMonogram, MAESTRO_BADGE_COLOR, MAESTRO_BATON_COLOR } from "./MaestroMonogram";
import { deriveMaestroBadge, maestroBadgeLabel, type MaestroBadge } from "./maestro-badge";
import { resolveMaestroEnvironmentId } from "./maestro-environment";
import {
  maestroConversationRef,
  maestroConversationsAtom,
  maestroSheetVisibleAtom,
} from "./maestro-state";

const FAB_SIZE = 46;
const FAB_EDGE_INSET = 12;
/** Sits below the native (iOS) / app (Android) header so it never covers a header button. */
const HEADER_CLEARANCE = Platform.OS === "ios" ? IOS_NAV_BAR_HEIGHT : APP_BAR_HEIGHT;

/** Always-present Maestro entry point, hidden while the Maestro sheet is open. */
export function MaestroHost(props: {
  readonly requestedEnvironmentId: EnvironmentId | null;
  readonly onOpen: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useWorkspaceState();
  const sheetVisible = useAtomValue(maestroSheetVisibleAtom);
  const conversations = useAtomValue(maestroConversationsAtom);
  const threadShells = useThreadShells();
  const environmentId = resolveMaestroEnvironmentId({
    requested: props.requestedEnvironmentId,
    environments,
  });
  const conversation = environmentId === null ? null : (conversations[environmentId] ?? null);
  const maestroThread = useThreadShell(maestroConversationRef(conversation));
  const badge = deriveMaestroBadge({
    maestroThread,
    threadShells:
      environmentId === null
        ? []
        : threadShells.filter((thread) => thread.environmentId === environmentId),
  });

  if (environmentId === null || sheetVisible) {
    return null;
  }

  return (
    <View pointerEvents="box-none" className="absolute inset-0">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          badge.kind === "blocked"
            ? gt`Open Maestro (${{ blockedCount: badge.blockedCount }} awaiting you)`
            : badge.kind === "running"
              ? gt`Open Maestro (${{ activeCount: badge.activeCount }} running)`
              : gt`Open Maestro`
        }
        hitSlop={8}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          props.onOpen(environmentId);
        }}
        style={{
          position: "absolute",
          top: insets.top + HEADER_CLEARANCE + 8,
          right: FAB_EDGE_INSET,
          width: FAB_SIZE,
          height: FAB_SIZE,
          borderRadius: FAB_SIZE / 2,
          borderWidth: 1,
          borderColor: "rgba(250, 250, 250, 0.16)",
          shadowColor: "#000000",
          shadowOpacity: 0.28,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: 6,
        }}
      >
        <MaestroMonogram size={FAB_SIZE} />
        <MaestroBadgeDot badge={badge} />
      </Pressable>
    </View>
  );
}

function MaestroBadgeDot(props: { readonly badge: MaestroBadge }) {
  const label = maestroBadgeLabel(props.badge);
  if (label === null) return null;
  const blocked = props.badge.kind === "blocked";
  return (
    <View
      className={
        blocked
          ? "bg-warning absolute -right-1.5 -top-1.5 h-5 min-w-5 items-center justify-center rounded-full px-1"
          : "absolute -right-1.5 -top-1.5 h-5 min-w-5 items-center justify-center rounded-full px-1"
      }
      style={blocked ? undefined : { backgroundColor: MAESTRO_BATON_COLOR }}
    >
      <Text
        className={
          blocked ? "text-warning-foreground font-kcode-bold text-3xs" : "font-kcode-bold text-3xs"
        }
        // Brand-fixed ink on the lime badge; a theme token would invert it.
        style={blocked ? undefined : { color: MAESTRO_BADGE_COLOR }}
      >
        {label}
      </Text>
    </View>
  );
}
