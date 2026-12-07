import { SuiteIcon, type SuiteColor } from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
/* oxlint-disable kcode/no-sparkles-icon -- Suites can pick any icon the contract allows; sparkles here is the user's choice, not an AI label on a control. */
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
  SparklesIcon,
  StarIcon,
  TargetIcon,
  TerminalIcon,
  TrophyIcon,
  UsersIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
/* oxlint-enable kcode/no-sparkles-icon */
import type { LucideIcon } from "lucide-react";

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
  sparkles: SparklesIcon,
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

export function SuiteMark({
  suite,
  className,
}: {
  readonly suite: { readonly color: SuiteColor; readonly icon: string | null };
  readonly className?: string;
}) {
  const name = knownSuiteIcon(suite.icon);
  if (name !== null) {
    const Icon = SUITE_ICON_COMPONENTS[name];
    return (
      <Icon
        aria-hidden
        data-testid="suite-icon"
        data-icon={name}
        data-color={suite.color}
        className={cn("size-3.5 shrink-0", suiteIconTextClassName(suite.color), className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      data-testid="sidebar-suite-color-dot"
      data-color={suite.color}
      className={cn("size-2 shrink-0 rounded-full", suiteSwatchClassName(suite.color), className)}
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
    "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="font-medium text-sm text-foreground">
        <T>Icon</T>
      </div>
      <div className="grid grid-cols-8 gap-1" role="group" aria-label={gt`Icon`}>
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
