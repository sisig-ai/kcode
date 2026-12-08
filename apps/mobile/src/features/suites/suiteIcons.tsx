import { SuiteIcon as SuiteIconSchema } from "@kcode/contracts";
import type { SuiteColor, SuiteIcon } from "@kcode/contracts";
import * as Schema from "effect/Schema";
/* Per-icon imports keep Metro from registering the whole Tabler set; see AppSymbol.android.tsx. */
import IconBolt from "@tabler/icons-react-native/IconBolt";
import IconBook from "@tabler/icons-react-native/IconBook";
import IconBox from "@tabler/icons-react-native/IconBox";
import IconBrain from "@tabler/icons-react-native/IconBrain";
import IconBriefcase from "@tabler/icons-react-native/IconBriefcase";
import IconBug from "@tabler/icons-react-native/IconBug";
import IconBulb from "@tabler/icons-react-native/IconBulb";
import IconCalendar from "@tabler/icons-react-native/IconCalendar";
import IconCamera from "@tabler/icons-react-native/IconCamera";
import IconChartLine from "@tabler/icons-react-native/IconChartLine";
import IconCloud from "@tabler/icons-react-native/IconCloud";
import IconCode from "@tabler/icons-react-native/IconCode";
import IconCoffee from "@tabler/icons-react-native/IconCoffee";
import IconCompass from "@tabler/icons-react-native/IconCompass";
import IconCrown from "@tabler/icons-react-native/IconCrown";
import IconDatabase from "@tabler/icons-react-native/IconDatabase";
import IconDeviceDesktop from "@tabler/icons-react-native/IconDeviceDesktop";
import IconDeviceGamepad2 from "@tabler/icons-react-native/IconDeviceGamepad2";
import IconDeviceMobile from "@tabler/icons-react-native/IconDeviceMobile";
import IconDiamond from "@tabler/icons-react-native/IconDiamond";
import IconFlag from "@tabler/icons-react-native/IconFlag";
import IconFlame from "@tabler/icons-react-native/IconFlame";
import IconFlask from "@tabler/icons-react-native/IconFlask";
import IconFolder from "@tabler/icons-react-native/IconFolder";
import IconFolderCode from "@tabler/icons-react-native/IconFolderCode";
import IconGitBranch from "@tabler/icons-react-native/IconGitBranch";
import IconHammer from "@tabler/icons-react-native/IconHammer";
import IconHeart from "@tabler/icons-react-native/IconHeart";
import IconHome from "@tabler/icons-react-native/IconHome";
import IconLeaf from "@tabler/icons-react-native/IconLeaf";
import IconLock from "@tabler/icons-react-native/IconLock";
import IconMap from "@tabler/icons-react-native/IconMap";
import IconMessageCircle from "@tabler/icons-react-native/IconMessageCircle";
import IconMusic from "@tabler/icons-react-native/IconMusic";
import IconPackage from "@tabler/icons-react-native/IconPackage";
import IconPalette from "@tabler/icons-react-native/IconPalette";
import IconPencil from "@tabler/icons-react-native/IconPencil";
import IconPuzzle from "@tabler/icons-react-native/IconPuzzle";
import IconRobot from "@tabler/icons-react-native/IconRobot";
import IconRocket from "@tabler/icons-react-native/IconRocket";
import IconSchool from "@tabler/icons-react-native/IconSchool";
import IconServer from "@tabler/icons-react-native/IconServer";
import IconSettings from "@tabler/icons-react-native/IconSettings";
import IconShield from "@tabler/icons-react-native/IconShield";
import IconStack2 from "@tabler/icons-react-native/IconStack2";
import IconStar from "@tabler/icons-react-native/IconStar";
import IconTarget from "@tabler/icons-react-native/IconTarget";
import IconTerminal2 from "@tabler/icons-react-native/IconTerminal2";
import IconTool from "@tabler/icons-react-native/IconTool";
import IconTrophy from "@tabler/icons-react-native/IconTrophy";
import IconUsers from "@tabler/icons-react-native/IconUsers";
import IconWorld from "@tabler/icons-react-native/IconWorld";
import type { ComponentType } from "react";
import { useEffect, useState } from "react";
import { Animated, Easing, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { suiteColorDotClassName, suiteColorTextClassName } from "./suiteColors";

type SuiteIconGlyph = ComponentType<{
  readonly size?: number;
  readonly color?: string;
  readonly strokeWidth?: number;
  readonly accessibilityLabel?: string;
}>;

/** Explicit imports keep the bundle small and make a missing name a type error. */
export const SUITE_ICON_COMPONENTS: Record<SuiteIcon, SuiteIconGlyph> = {
  folder: IconFolder,
  "folder-code": IconFolderCode,
  code: IconCode,
  terminal: IconTerminal2,
  rocket: IconRocket,
  bot: IconRobot,
  brain: IconBrain,
  gem: IconDiamond,
  zap: IconBolt,
  flame: IconFlame,
  star: IconStar,
  heart: IconHeart,
  target: IconTarget,
  flag: IconFlag,
  trophy: IconTrophy,
  crown: IconCrown,
  lightbulb: IconBulb,
  puzzle: IconPuzzle,
  wrench: IconTool,
  hammer: IconHammer,
  cog: IconSettings,
  shield: IconShield,
  lock: IconLock,
  bug: IconBug,
  "flask-conical": IconFlask,
  database: IconDatabase,
  server: IconServer,
  cloud: IconCloud,
  globe: IconWorld,
  layers: IconStack2,
  box: IconBox,
  package: IconPackage,
  "git-branch": IconGitBranch,
  "book-open": IconBook,
  "pen-tool": IconPencil,
  palette: IconPalette,
  music: IconMusic,
  camera: IconCamera,
  "gamepad-2": IconDeviceGamepad2,
  briefcase: IconBriefcase,
  compass: IconCompass,
  map: IconMap,
  leaf: IconLeaf,
  coffee: IconCoffee,
  "message-circle": IconMessageCircle,
  users: IconUsers,
  house: IconHome,
  smartphone: IconDeviceMobile,
  monitor: IconDeviceDesktop,
  "chart-line": IconChartLine,
  calendar: IconCalendar,
  "graduation-cap": IconSchool,
};

const isSuiteIcon = Schema.is(SuiteIconSchema);

/** Unknown names, such as one a newer server sent, fall back to the dot. */
export function knownSuiteIcon(icon: string | null): SuiteIcon | null {
  return icon !== null && isSuiteIcon(icon) ? icon : null;
}

export function suiteIconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const ATTENTION_WIGGLE_INTERVAL_MS = 5_000;
const WIGGLE_STEP_MS = 110;

export function SuiteMark(props: {
  readonly suite: { readonly color: SuiteColor; readonly icon: string | null };
  readonly size: number;
  readonly dotClassName?: string;
  readonly attention?: boolean;
}) {
  const color = useResolveClassNames(suiteColorTextClassName(props.suite.color));
  const name = knownSuiteIcon(props.suite.icon);
  const Icon = name === null ? null : SUITE_ICON_COMPONENTS[name];
  const reduceMotion = useReduceMotionEnabled();
  const [rotate] = useState(() => new Animated.Value(0));
  const [scale] = useState(() => new Animated.Value(1));
  const [sway] = useState(() => new Animated.Value(0));
  const wiggling = props.attention === true && !reduceMotion;
  const isIcon = Icon !== null;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- The attention wiggle is a wall-clock timer driving native-driver animations, both outside React; it stops and resets on cleanup.
  useEffect(() => {
    if (!wiggling) return;
    const step = (value: Animated.Value, toValue: number) =>
      Animated.timing(value, {
        toValue,
        duration: WIGGLE_STEP_MS,
        easing: Easing.inOut(Easing.ease),
        useNativeDriver: true,
      });
    const play = () =>
      (isIcon
        ? Animated.sequence([
            step(rotate, -10),
            step(rotate, 8),
            step(rotate, -5),
            step(rotate, 3),
            step(rotate, 0),
          ])
        : Animated.sequence([
            Animated.parallel([step(scale, 1.35), step(sway, -1)]),
            Animated.parallel([step(scale, 0.95), step(sway, 1)]),
            Animated.parallel([step(scale, 1.1), step(sway, 0)]),
            step(scale, 1),
          ])
      ).start();
    play();
    const interval = setInterval(play, ATTENTION_WIGGLE_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      rotate.stopAnimation();
      scale.stopAnimation();
      sway.stopAnimation();
      rotate.setValue(0);
      scale.setValue(1);
      sway.setValue(0);
    };
  }, [isIcon, rotate, scale, sway, wiggling]);

  return (
    <Animated.View
      style={{
        transform: [
          {
            rotate: rotate.interpolate({ inputRange: [-10, 10], outputRange: ["-10deg", "10deg"] }),
          },
          { translateX: sway },
          { scale },
        ],
      }}
    >
      {Icon !== null ? (
        <Icon
          color={typeof color.color === "string" ? color.color : undefined}
          size={props.size}
          strokeWidth={2}
        />
      ) : (
        <View
          className={cn(
            props.dotClassName ?? "size-2",
            "shrink-0 rounded-full",
            suiteColorDotClassName(props.suite.color),
          )}
        />
      )}
    </Animated.View>
  );
}
