import { scopeThreadRef, scopedThreadKey } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { orderSuiteMembers } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, SuiteThread } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Knowledge } from "../knowledge/KnowledgeSlots";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { ThreadRowLeadingStatus } from "../ThreadStatusIndicators";
import { SuiteListFilter, SuiteListMore } from "./SuiteListMore";
import { SuitePanelHeader } from "./SuitePanelHeader";

/** How many thread rows show before "Load more" adds the next window. */
const THREAD_PAGE_SIZE = 10;
const THREAD_PAGE_STEP = 20;

export function useVisibleSuiteMembers(suite: ScopedSuite): ReadonlyArray<SuiteThread> {
  const showSettled = useClientSettings((settings) => settings.showSettledSuiteThreads);
  const allThreads = useQuietThreadShells();
  return orderSuiteMembers(
    suite.members,
    new Map(
      allThreads.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        thread,
      ]),
    ),
    { showSettled },
  );
}

export function SuiteThreadsPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const m = useMessages();
  const removeThread = useAtomCommand(suiteCommands.removeSuiteThread, { reportFailure: false });
  const canRemove = useAtomValue(suiteCommands.removeSuiteThread.permissionAtom(environmentId));
  const members = useVisibleSuiteMembers(suite);
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(THREAD_PAGE_SIZE);
  const shells = useQuietThreadShells();
  const filtering = filter.trim().length > 0;
  const query = filter.trim().toLowerCase();
  const titleByKey = filtering
    ? new Map(
        shells.map((thread) => [
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          thread.title.trim(),
        ]),
      )
    : null;
  const matching =
    titleByKey === null
      ? members
      : members.filter((member) =>
          (
            titleByKey.get(
              scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId)),
            ) ?? member.title
          )
            .toLowerCase()
            .includes(query),
        );
  const rows = matching.slice(0, limit);

  const changeFilter = (value: string) => {
    setFilter(value);
    setLimit(THREAD_PAGE_SIZE);
  };

  const remove = async (member: SuiteThread) => {
    const result = await removeThread({
      environmentId,
      input: {
        suiteId: suite.id,
        environmentId: member.environmentId,
        threadId: member.threadId,
      },
    });
    if (result._tag === "Success") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Couldn't remove that thread from this Suite.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <div className="@container/threads flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader
        title={<T>Threads</T>}
        {...(matching.length === 0 ? {} : { count: matching.length })}
      />
      {suite.members.length === 0 ? (
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          <Knowledge.Note>
            <T>No threads yet. Ask the Suite agent to start one or to take one in.</T>
          </Knowledge.Note>
        </div>
      ) : (
        <>
          <div className="mx-auto flex w-full max-w-3xl flex-col">
            <SuiteListFilter
              value={filter}
              onValueChange={changeFilter}
              placeholder={gt`Filter threads`}
            />
          </div>
          {matching.length === 0 ? (
            <div className="mx-auto flex w-full max-w-3xl flex-col">
              <Knowledge.Note>
                {filtering ? (
                  <T>No matches</T>
                ) : (
                  <T>
                    No active threads. Turn on "Show settled threads in a suite" in Settings to see
                    settled ones.
                  </T>
                )}
              </Knowledge.Note>
            </div>
          ) : (
            /* oxlint-disable-next-line kcode/require-centered-scroll-gutter -- the gutter is only needed when the panel is wide enough to center the column beside the pane */
            <div className="@min-[48rem]/threads:scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
                <ul className="flex flex-col divide-y divide-border/50">
                  {rows.map((member) => (
                    <SuiteMemberRow
                      key={`${member.environmentId}:${member.threadId}`}
                      member={member}
                      suiteEnvironmentId={environmentId}
                      canRemove={canRemove}
                      onRemove={() => void remove(member)}
                    />
                  ))}
                </ul>
                <SuiteListMore
                  hasMore={matching.length > limit}
                  loading={false}
                  onLoadMore={() => setLimit((current) => current + THREAD_PAGE_STEP)}
                />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SuiteMemberRow({
  member,
  suiteEnvironmentId,
  canRemove,
  onRemove,
}: {
  readonly member: SuiteThread;
  readonly suiteEnvironmentId: EnvironmentId;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(member.environmentId, member.threadId);
  const shell = useQuietThreadShell(threadRef);
  const linked = member.environmentId !== suiteEnvironmentId;
  const title = shell?.title.trim() || member.title;

  const open = () => {
    if (linked) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: suiteEnvironmentId,
          linkedEnvironmentId: member.environmentId,
          linkedThreadId: member.threadId,
        },
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  return (
    <li className="flex min-w-0 items-center gap-1 px-1">
      <SharedTooltipTrigger
        render={
          <Knowledge.Row onClick={open} className="w-auto flex-1 flex-row items-center gap-2" />
        }
        label={title}
      >
        {shell !== null ? <ThreadRowLeadingStatus thread={shell} /> : null}
        <Knowledge.RowTitle className="flex-1">{title}</Knowledge.RowTitle>
        <Badge size="sm" variant="outline">
          {member.source === "launched" ? <T>Launched</T> : <T>Adopted</T>}
        </Badge>
        {linked ? (
          <span className="shrink-0 text-muted-foreground text-2xs">
            <T>Linked machine</T>
          </span>
        ) : null}
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label={gt`Remove from suite`}
            disabled={!canRemove}
            onClick={onRemove}
          />
        }
        label={gt`Remove from suite`}
        side="left"
      >
        <XIcon />
      </SharedTooltipTrigger>
    </li>
  );
}
