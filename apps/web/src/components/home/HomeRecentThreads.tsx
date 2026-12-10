import { scopedThreadKey, scopeThreadRef } from "@kcode/client-runtime/environment";
import { suiteOfThreadKey } from "@kcode/client-runtime/state/suites";
import { resolveThreadActivityTimestamp } from "@kcode/client-runtime/state/thread-sort";
import { hasUnseenCompletion } from "@kcode/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { Link } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { ClockIcon } from "lucide-react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt, resolveThreadStatusPill } from "../Sidebar.logic";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useSuites } from "../../state/suites";
import { SuiteMark } from "../suites/suiteIcons";
import { HOME_RECENT_THREAD_LIMIT, selectRecentThreads } from "./home.logic";
import { cn } from "../../lib/utils";

function RecentThreadRelativeTime({ timestamp }: { readonly timestamp: string | null }) {
  const state = useRelativeTimeState(timestamp);
  if (state.status !== "relative") return null;
  return <span className="shrink-0 text-2xs text-muted-foreground">{state.label}</span>;
}

function RecentThreadCard({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const messages = useMessages();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[scopedThreadKey(threadRef)],
  );
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const status = resolveThreadStatusPill({ thread: { ...thread, lastVisitedAt } });
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });

  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-start transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span className="flex min-w-0 items-start gap-2">
        {status ? (
          <span
            role="img"
            aria-label={messages(status.label)}
            className={cn(
              "mt-1.5 size-1.5 shrink-0 rounded-full",
              status.dotClass,
              status.pulse && "motion-safe:animate-status-pulse",
            )}
          />
        ) : isUnread ? (
          <span aria-hidden className="mt-1.5 size-1.5 shrink-0 rounded-full bg-foreground" />
        ) : null}
        <span className="min-w-0 flex-1 text-sm font-medium line-clamp-2">{thread.title}</span>
      </span>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <RecentThreadMeta thread={thread} />
        <RecentThreadRelativeTime timestamp={resolveThreadActivityTimestamp(thread)} />
      </span>
    </Link>
  );
}

function RecentThreadMeta({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const suites = useSuites();
  const projects = useProjects();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const suite = suiteOfThreadKey(suites, scopedThreadKey(threadRef));
  const label =
    suite?.title ??
    projects.find(
      (project) =>
        project.environmentId === thread.environmentId && project.id === thread.projectId,
    )?.title ??
    "";

  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground">
      {suite ? <SuiteMark suite={suite} className="size-3" /> : null}
      <span className="truncate">{label}</span>
    </span>
  );
}

export function HomeRecentThreads() {
  const shells = useQuietThreadShells();
  const recent = selectRecentThreads(shells, HOME_RECENT_THREAD_LIMIT);

  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ClockIcon aria-hidden className="size-4" />
        <T>Recent threads</T>
      </h2>
      {recent.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No threads yet</T>
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {recent.map((thread) => (
            <RecentThreadCard
              key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
              thread={thread}
            />
          ))}
        </div>
      )}
    </section>
  );
}
