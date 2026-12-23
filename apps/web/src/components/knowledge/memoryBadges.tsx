import type { SuiteMemoryOrigin } from "@kcode/contracts";
import { msg, useMessages, type Msg } from "gt-react";
import { UserRoundIcon } from "lucide-react";

import { Badge } from "../ui/badge";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
};

export function MemoryKindBadge({
  kind,
}: {
  readonly kind: "preference" | "project" | "thread" | "fact";
}) {
  const m = useMessages();
  return (
    <Badge size="sm" variant="outline">
      {m(MEMORY_KIND_LABELS[kind])}
    </Badge>
  );
}

export function MemoryOriginBadge({
  origin,
  label,
}: {
  readonly origin: SuiteMemoryOrigin;
  readonly label: string | Msg;
}) {
  const m = useMessages();
  if (origin === "owner") {
    return (
      <Badge size="sm" variant="info">
        <UserRoundIcon aria-hidden />
        {m(label)}
      </Badge>
    );
  }
  return (
    <Badge size="sm" variant="secondary">
      {m(label)}
    </Badge>
  );
}
