import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { SuiteColor } from "@kcode/contracts";
import { msg } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";
import { SUITE_COLOR_OPTIONS } from "./suiteColors";

export interface SuiteMenuActions {
  readonly canUpdate: boolean;
  /** Another machine owns the Suite, or a move froze it: this copy must not write. */
  readonly standby: boolean;
  readonly onOpenNeedsYou: () => void;
  readonly onOpenThreads: () => void;
  readonly onOpenArtifacts: () => void;
  readonly onOpenMemories: () => void;
  readonly onOpenCommitments: () => void;
  readonly onOpenAutonomy: () => void;
  readonly onOpenIcon: () => void;
  readonly onSetColor: (color: SuiteColor) => void;
  readonly onSetArchived: (archived: boolean) => void;
}

const COLOR_MENU_TITLE = msg({ context: "menu that picks a Suite's colour" })`Color`;
const ICON_MENU_TITLE = msg({ context: "menu that picks a Suite's icon" })`Icon…`;
const ARCHIVE_LABEL = msg({ context: "verb, hide a Suite from the list" })`Archive suite`;
const UNARCHIVE_LABEL = msg({ context: "verb, show an archived Suite again" })`Unarchive suite`;

export function suiteMenuItems(
  suite: ScopedSuite,
  actions: SuiteMenuActions,
  resolve: MessageResolver,
): AppBarMenuItem[] {
  const archived = suite.archivedAt !== null;
  const needsYouCount = suite.needsYou.length;
  return [
    {
      id: "needs-you",
      title: resolve(
        needsYouCount === 0 ? msg`Needs you` : msg`Needs you (${{ count: needsYouCount }})`,
      ),
      icon: "bell.badge",
      onPress: actions.onOpenNeedsYou,
    },
    {
      id: "threads",
      title: resolve(msg`Threads`),
      icon: "text.bubble",
      onPress: actions.onOpenThreads,
    },
    {
      id: "artifacts",
      title: resolve(msg`Artifacts`),
      icon: "doc.text",
      onPress: actions.onOpenArtifacts,
    },
    {
      id: "memories",
      title: resolve(msg`Memories`),
      icon: "brain",
      onPress: actions.onOpenMemories,
    },
    {
      id: "commitments",
      title: resolve(msg`Commitments`),
      icon: "checklist",
      onPress: actions.onOpenCommitments,
    },
    {
      id: "autonomy",
      title: resolve(msg`Autonomy`),
      icon: "bolt.horizontal.circle",
      disabled: actions.standby,
      onPress: actions.onOpenAutonomy,
    },
    {
      id: "color",
      title: resolve(COLOR_MENU_TITLE),
      icon: "paintbrush",
      items: SUITE_COLOR_OPTIONS.map((option) => ({
        id: `color:${option.value}`,
        title: resolve(option.label),
        selected: suite.color === option.value,
        disabled: !actions.canUpdate,
        onPress: () => actions.onSetColor(option.value),
      })),
    },
    {
      id: "icon",
      title: resolve(ICON_MENU_TITLE),
      icon: "square.grid.2x2",
      disabled: actions.standby,
      onPress: actions.onOpenIcon,
    },
    {
      id: archived ? "unarchive" : "archive",
      title: archived ? resolve(UNARCHIVE_LABEL) : resolve(ARCHIVE_LABEL),
      icon: "archivebox",
      disabled: !actions.canUpdate,
      onPress: () => actions.onSetArchived(!archived),
    },
  ];
}

/** The row menu drops the entries the Suite screen lists itself. */
export function suiteRowMenuItems(
  suite: ScopedSuite,
  actions: SuiteMenuActions,
  resolve: MessageResolver,
): AppBarMenuItem[] {
  return suiteMenuItems(suite, actions, resolve).filter(
    (item) =>
      item.id !== "needs-you" &&
      item.id !== "threads" &&
      item.id !== "artifacts" &&
      item.id !== "memories" &&
      item.id !== "commitments" &&
      item.id !== "autonomy",
  );
}
