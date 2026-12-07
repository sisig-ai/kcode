import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { SuiteColor } from "@kcode/contracts";
import { msg } from "gt-react-native";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";
import { SUITE_COLOR_OPTIONS } from "./suiteColors";

export interface SuiteMenuActions {
  readonly canUpdate: boolean;
  readonly onOpenThreads: () => void;
  readonly onOpenArtifacts: () => void;
  readonly onOpenMemories: () => void;
  readonly onOpenCommitments: () => void;
  readonly onSetColor: (color: SuiteColor) => void;
  readonly onSetArchived: (archived: boolean) => void;
}

const COLOR_MENU_TITLE = msg({ context: "menu that picks a Suite's colour" })`Color`;
const ARCHIVE_LABEL = msg({ context: "verb, hide a Suite from the list" })`Archive suite`;
const UNARCHIVE_LABEL = msg({ context: "verb, show an archived Suite again" })`Unarchive suite`;

export function suiteMenuItems(
  suite: ScopedSuite,
  actions: SuiteMenuActions,
  resolve: MessageResolver,
): AppBarMenuItem[] {
  const archived = suite.archivedAt !== null;
  return [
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
      id: archived ? "unarchive" : "archive",
      title: archived ? resolve(UNARCHIVE_LABEL) : resolve(ARCHIVE_LABEL),
      icon: "archivebox",
      disabled: !actions.canUpdate,
      onPress: () => actions.onSetArchived(!archived),
    },
  ];
}

/** The row menu drops the Threads, Artifacts, Memories and Commitments entries, which are the Suite screen's own. */
export function suiteRowMenuItems(
  suite: ScopedSuite,
  actions: SuiteMenuActions,
  resolve: MessageResolver,
): AppBarMenuItem[] {
  return suiteMenuItems(suite, actions, resolve).filter(
    (item) =>
      item.id !== "threads" &&
      item.id !== "artifacts" &&
      item.id !== "memories" &&
      item.id !== "commitments",
  );
}
