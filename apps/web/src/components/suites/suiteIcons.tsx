import { SuiteIcon, type SuiteColor } from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  BookOpenIcon,
  BotIcon,
  BoxIcon,
  BrainIcon,
  BriefcaseIcon,
  BugIcon,
  CalendarIcon,
  CameraIcon,
  ChartLineIcon,
  CloudIcon,
  CodeIcon,
  CoffeeIcon,
  CogIcon,
  CompassIcon,
  CrownIcon,
  DatabaseIcon,
  FlagIcon,
  FlameIcon,
  FlaskConicalIcon,
  FolderCodeIcon,
  FolderIcon,
  Gamepad2Icon,
  GemIcon,
  GitBranchIcon,
  GlobeIcon,
  GraduationCapIcon,
  HammerIcon,
  HeartIcon,
  HouseIcon,
  LayersIcon,
  LeafIcon,
  LightbulbIcon,
  LockIcon,
  MapIcon,
  MessageCircleIcon,
  MonitorIcon,
  MusicIcon,
  PackageIcon,
  PaletteIcon,
  PenToolIcon,
  PuzzleIcon,
  RocketIcon,
  ServerIcon,
  ShieldIcon,
  SmartphoneIcon,
  StarIcon,
  TargetIcon,
  TerminalIcon,
  TrophyIcon,
  UsersIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { suiteIconTextClassName, suiteSwatchClassName } from "../sidebar/suiteColors";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

/** Explicit imports keep the bundle small and make a missing name a type error. */
const SUITE_ICON_COMPONENTS: Record<SuiteIcon, LucideIcon> = {
  folder: FolderIcon,
  "folder-code": FolderCodeIcon,
  code: CodeIcon,
  terminal: TerminalIcon,
  rocket: RocketIcon,
  bot: BotIcon,
  brain: BrainIcon,
  gem: GemIcon,
  zap: ZapIcon,
  flame: FlameIcon,
  star: StarIcon,
  heart: HeartIcon,
  target: TargetIcon,
  flag: FlagIcon,
  trophy: TrophyIcon,
  crown: CrownIcon,
  lightbulb: LightbulbIcon,
  puzzle: PuzzleIcon,
  wrench: WrenchIcon,
  hammer: HammerIcon,
  cog: CogIcon,
  shield: ShieldIcon,
  lock: LockIcon,
  bug: BugIcon,
  "flask-conical": FlaskConicalIcon,
  database: DatabaseIcon,
  server: ServerIcon,
  cloud: CloudIcon,
  globe: GlobeIcon,
  layers: LayersIcon,
  box: BoxIcon,
  package: PackageIcon,
  "git-branch": GitBranchIcon,
  "book-open": BookOpenIcon,
  "pen-tool": PenToolIcon,
  palette: PaletteIcon,
  music: MusicIcon,
  camera: CameraIcon,
  "gamepad-2": Gamepad2Icon,
  briefcase: BriefcaseIcon,
  compass: CompassIcon,
  map: MapIcon,
  leaf: LeafIcon,
  coffee: CoffeeIcon,
  "message-circle": MessageCircleIcon,
  users: UsersIcon,
  house: HouseIcon,
  smartphone: SmartphoneIcon,
  monitor: MonitorIcon,
  "chart-line": ChartLineIcon,
  calendar: CalendarIcon,
  "graduation-cap": GraduationCapIcon,
};

const isSuiteIcon = Schema.is(SuiteIcon);

/** Unknown names, such as one a newer server sent, fall back to the dot. */
export function knownSuiteIcon(icon: string | null): SuiteIcon | null {
  return icon !== null && isSuiteIcon(icon) ? icon : null;
}

function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const SUITE_ATTENTION_INTERVAL_MS = 5_000;

const ICON_WIGGLE_KEYFRAMES: Keyframe[] = [
  { transform: "rotate(0deg)" },
  { transform: "rotate(-10deg)" },
  { transform: "rotate(8deg)" },
  { transform: "rotate(-5deg)" },
  { transform: "rotate(3deg)" },
  { transform: "rotate(0deg)" },
];

const DOT_WIGGLE_KEYFRAMES: Keyframe[] = [
  { transform: "translateX(0) scale(1)" },
  { transform: "translateX(-1px) scale(1.35)" },
  { transform: "translateX(1px) scale(0.95)" },
  { transform: "translateX(0) scale(1.1)" },
  { transform: "translateX(0) scale(1)" },
];

export function SuiteMark({
  suite,
  attention = false,
  className,
}: {
  readonly suite: { readonly color: SuiteColor; readonly icon: string | null };
  readonly attention?: boolean;
  readonly className?: string;
}) {
  const name = knownSuiteIcon(suite.icon);
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const iconRef = useRef<SVGSVGElement | null>(null);
  const dotRef = useRef<HTMLSpanElement | null>(null);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- The wiggle runs on a wall-clock interval and the Web Animations API, both outside React; the timer and any running animation stop on cleanup.
  useEffect(() => {
    const mark = name === null ? dotRef.current : iconRef.current;
    if (!attention || reduceMotion || mark === null) return;
    const keyframes = name === null ? DOT_WIGGLE_KEYFRAMES : ICON_WIGGLE_KEYFRAMES;
    let animation: Animation | null = null;
    const wiggle = () => {
      animation?.cancel();
      animation = mark.animate(keyframes, { duration: 600, easing: "ease-out" });
    };
    wiggle();
    const interval = window.setInterval(wiggle, SUITE_ATTENTION_INTERVAL_MS);
    return () => {
      window.clearInterval(interval);
      animation?.cancel();
    };
  }, [attention, name, reduceMotion]);

  const attentionProps = attention ? { "data-suite-attention": "" } : {};
  if (name !== null) {
    const Icon = SUITE_ICON_COMPONENTS[name];
    return (
      <Icon
        aria-hidden
        ref={iconRef}
        data-testid="suite-icon"
        data-icon={name}
        data-color={suite.color}
        className={cn("size-3.5 shrink-0", suiteIconTextClassName(suite.color), className)}
        {...attentionProps}
      />
    );
  }
  return (
    <span
      aria-hidden
      ref={dotRef}
      data-testid="sidebar-suite-color-dot"
      data-color={suite.color}
      className={cn("size-2 shrink-0 rounded-full", suiteSwatchClassName(suite.color), className)}
      {...attentionProps}
    />
  );
}

export function SuiteIconGrid({
  color,
  value,
  onChange,
}: {
  readonly color: SuiteColor;
  readonly value: SuiteIcon | null;
  readonly onChange: (icon: SuiteIcon | null) => void;
}) {
  const gt = useGT();
  const optionClassName =
    "flex size-8 items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="font-medium text-sm text-foreground">
        <T>Icon</T>
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label={gt`Icon`}>
        <button
          type="button"
          aria-label={gt`Dot (default)`}
          aria-pressed={value === null}
          className={cn(optionClassName, value === null && "border-border bg-accent")}
          onClick={() => onChange(null)}
        >
          <span className={cn("size-2 rounded-full", suiteSwatchClassName(color))} />
        </button>
        {SuiteIcon.literals.map((name) => {
          const Icon = SUITE_ICON_COMPONENTS[name];
          return (
            <button
              key={name}
              type="button"
              aria-label={iconLabel(name)}
              aria-pressed={value === name}
              className={cn(optionClassName, value === name && "border-border bg-accent")}
              onClick={() => onChange(name)}
            >
              <Icon aria-hidden className={cn("size-4", suiteIconTextClassName(color))} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SuiteIconDialog({
  suite,
  open,
  onOpenChange,
  onSelect,
}: {
  readonly suite: { readonly color: SuiteColor; readonly icon: string | null };
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelect: (icon: SuiteIcon | null) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="w-full sm:w-[24rem]">
        <DialogHeader>
          <DialogTitle>
            <T>Suite icon</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <SuiteIconGrid
            color={suite.color}
            value={knownSuiteIcon(suite.icon)}
            onChange={(icon) => {
              onSelect(icon);
              onOpenChange(false);
            }}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
