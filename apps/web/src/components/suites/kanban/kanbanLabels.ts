import type { KanbanAuthorRole, KanbanCardStatus } from "@kcode/contracts";
import { msg, type Msg } from "gt-react";

type Label = string | Msg;

export const KANBAN_STATUS_LABELS: Record<KanbanCardStatus, Label> = {
  todo: msg("To-do"),
  in_progress: msg("In Progress"),
  blocked: msg("Blocked"),
  done: msg("Done"),
};

export const KANBAN_AUTHOR_LABELS: Record<KanbanAuthorRole, Label> = {
  user: msg("You"),
  coordinator: msg("Suite"),
  member: msg("Thread"),
  maestro: msg("Maestro"),
  external: msg("External"),
};
