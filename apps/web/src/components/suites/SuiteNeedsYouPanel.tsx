import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type {
  EnvironmentId,
  SuiteActivity,
  SuiteNeedsYouItem,
  SuiteNeedsYouKind,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  ClockIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  TriangleAlertIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { parseTimestampDate } from "~/timestampFormat";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineProse } from "../knowledge/InlineProse";
import { Knowledge } from "../knowledge/KnowledgeSlots";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { MemoryCleanupReviewDialog } from "./MemoryCleanupReviewDialog";
import { SuitePanelHeader } from "./SuitePanelHeader";
import { BACKGROUND_OUTCOME_LABELS } from "./suiteBackgroundOutcome";

const NEEDS_YOU_KIND_ICONS: Record<SuiteNeedsYouKind, LucideIcon> = {
  approval: ShieldQuestionIcon,
  question: MessageCircleQuestionIcon,
  waiting_user: ClockIcon,
  failed: TriangleAlertIcon,
  needs_user: UserRoundIcon,
};

const NEEDS_YOU_KIND_LABELS: Record<SuiteNeedsYouKind, string | Msg> = {
  approval: msg("Approval"),
  question: msg("Question"),
  waiting_user: msg("Waiting on you"),
  failed: msg({ context: "needs you item kind" })`Failed`,
  needs_user: msg({ context: "needs you item kind" })`Needs you`,
};

const NEEDS_YOU_KIND_VARIANTS: Record<
  SuiteNeedsYouKind,
  "outline" | "info" | "warning" | "error" | "secondary"
> = {
  approval: "warning",
  question: "info",
  waiting_user: "warning",
  failed: "error",
  needs_user: "secondary",
};

export function SuiteNeedsYouPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const [reviewRunId, setReviewRunId] = useState<string | null>(null);
  return (
    <div className="@container/needs-you flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader
        title={<T>Needs you</T>}
        {...(suite.needsYou.length === 0 ? {} : { count: suite.needsYou.length })}
      />
      {/* oxlint-disable-next-line kcode/require-centered-scroll-gutter -- the gutter is only needed when the panel is wide enough to center the column beside the pane */}
      <div className="@min-[48rem]/needs-you:scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
          {suite.needsYou.length === 0 ? (
            <Knowledge.Note>
              <T>Nothing needs you.</T>
            </Knowledge.Note>
          ) : (
            <ul className="flex flex-col divide-y divide-border/50">
              {suite.needsYou.map((item) => (
                <NeedsYouRow
                  key={item.id}
                  environmentId={environmentId}
                  suiteId={suite.id}
                  item={item}
                  onReview={setReviewRunId}
                />
              ))}
            </ul>
          )}
          <Knowledge.Heading>
            <T>Background activity</T>
          </Knowledge.Heading>
          {suite.activity.length === 0 ? (
            <Knowledge.Note>
              <T>No background checks yet.</T>
            </Knowledge.Note>
          ) : (
            <ul className="flex flex-col divide-y divide-border/50">
              {suite.activity.map((activity) => (
                <ActivityRow key={activity.id} activity={activity} />
              ))}
            </ul>
          )}
        </div>
      </div>
      {reviewRunId === null ? null : (
        <MemoryCleanupReviewDialog
          environmentId={environmentId}
          runId={reviewRunId}
          onClose={() => setReviewRunId(null)}
        />
      )}
    </div>
  );
}

function NeedsYouRow({
  environmentId,
  suiteId,
  item,
  onReview,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: ScopedSuite["id"];
  readonly item: SuiteNeedsYouItem;
  readonly onReview: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const dismiss = useAtomCommand(suiteCommands.dismissSuiteNeedsYou, { reportFailure: false });
  const canDismiss = useAtomValue(suiteCommands.dismissSuiteNeedsYou.permissionAtom(environmentId));
  const [dismissing, setDismissing] = useState(false);
  const proposalRunId = item.proposalRunId;
  const Icon = NEEDS_YOU_KIND_ICONS[item.kind];
  const hasSince = parseTimestampDate(item.since) !== null;
  const threadRef =
    item.threadId === null
      ? null
      : scopeThreadRef(item.threadEnvironmentId ?? environmentId, item.threadId);

  const openThread = () => {
    if (threadRef === null) return;
    if (threadRef.environmentId !== environmentId) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: environmentId,
          linkedEnvironmentId: threadRef.environmentId,
          linkedThreadId: threadRef.threadId,
        },
      });
      return;
    }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };

  const dismissItem = async () => {
    setDismissing(true);
    const result = await dismiss({ environmentId, input: { suiteId, itemId: item.id } });
    setDismissing(false);
    if (result._tag === "Success") return;
    toastManager.add({
      type: "error",
      title: gt`Couldn't dismiss that.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  return (
    <Knowledge.Card data-suite-needs-you={item.id}>
      <Knowledge.CardHeader className="items-start">
        <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 stroke-2 text-muted-foreground" />
        <span className="min-w-0 flex-1 wrap-anywhere font-medium text-foreground text-xs">
          {item.title}
        </span>
        <Badge size="sm" variant={NEEDS_YOU_KIND_VARIANTS[item.kind]}>
          {m(NEEDS_YOU_KIND_LABELS[item.kind])}
        </Badge>
      </Knowledge.CardHeader>
      {item.detail === null || item.detail.length === 0 ? null : (
        <p className="whitespace-pre-wrap wrap-anywhere text-foreground text-xs">
          <InlineProse text={item.detail} />
        </p>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
        {hasSince ? (
          <Knowledge.Meta separated={false} className="flex-wrap">
            <T>
              Since <Var>{<Knowledge.Time timestamp={item.since} />}</Var>
            </T>
          </Knowledge.Meta>
        ) : null}
        <div className="ms-auto flex flex-wrap items-center gap-1">
          {threadRef === null ? null : (
            <Button size="micro" variant="link" onClick={openThread}>
              <T>Open thread</T>
            </Button>
          )}
          {proposalRunId === undefined ? null : (
            <Button size="micro" variant="outline" onClick={() => onReview(proposalRunId)}>
              <T>Review</T>
            </Button>
          )}
          {item.kind !== "needs_user" ? null : (
            <Button
              size="micro"
              variant="outline"
              disabled={!canDismiss || dismissing}
              onClick={() => void dismissItem()}
            >
              <T>Dismiss</T>
            </Button>
          )}
        </div>
      </div>
    </Knowledge.Card>
  );
}

function ActivityRow({ activity }: { readonly activity: SuiteActivity }) {
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const outcome = activity.outcome ?? "running";

  return (
    <li className="flex min-w-0 flex-col px-1" data-suite-activity={activity.id}>
      <Knowledge.Row
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex-row items-center gap-1.5"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Knowledge.RowTitle>
            <T>Background check</T>
          </Knowledge.RowTitle>
          <Knowledge.Meta>
            <span>{m(BACKGROUND_OUTCOME_LABELS[outcome])}</span>
            <Knowledge.Time timestamp={activity.dispatchedAt} />
          </Knowledge.Meta>
        </span>
        {activity.catchUp ? (
          <Badge size="sm" variant="outline">
            <T>Catch-up</T>
          </Badge>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      </Knowledge.Row>
      {expanded ? (
        <div className="flex flex-col gap-1.5 px-2 pt-1 pb-2">
          {activity.summary === null || activity.summary.length === 0 ? null : (
            <p className="whitespace-pre-wrap wrap-anywhere text-foreground text-xs">
              <InlineProse text={activity.summary} />
            </p>
          )}
          {activity.reasons.length === 0 ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-muted-foreground text-xs">
                <T>Why it woke</T>
              </span>
              <ul className="flex flex-col gap-0.5">
                {activity.reasons.map((reason) => (
                  <li key={reason} className="wrap-anywhere text-foreground text-xs">
                    {reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {activity.checked.length === 0 ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-muted-foreground text-xs">
                <T>What it checked</T>
              </span>
              <ul className="flex flex-col gap-0.5">
                {activity.checked.map((checked) => (
                  <li key={checked} className="wrap-anywhere text-foreground text-xs">
                    {checked}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : null}
    </li>
  );
}
