import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kcode/client-runtime/state/runtime";
import type {
  ConsolidationOp,
  EnvironmentId,
  MemoryConsolidationRunDetail,
  MemoryConsolidationState,
  MemoryProposal,
  MemoryProposalState,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";

export const MEMORY_RUN_STATE_LABELS: Record<MemoryConsolidationState, string | Msg> = {
  planned: msg({ context: "memory cleanup run state" })`Planned`,
  applying: msg({ context: "memory cleanup run state" })`Applying`,
  applied: msg({ context: "memory cleanup run state" })`Applied`,
  noop: msg({ context: "memory cleanup run state" })`No cleanups`,
  failed: msg({ context: "memory cleanup run state" })`Failed`,
  undone: msg({ context: "memory cleanup run state" })`Undone`,
};

const PROPOSAL_STATE_LABELS: Record<MemoryProposalState, string | Msg> = {
  pending: msg({ context: "memory proposal state" })`Pending`,
  approved: msg({ context: "memory proposal state" })`Approved`,
  dismissed: msg({ context: "memory proposal state" })`Dismissed`,
  stale: msg({ context: "memory proposal state" })`Stale`,
};

type ReviewState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly run: MemoryConsolidationRunDetail;
      readonly proposals: ReadonlyArray<MemoryProposal>;
    };

function opKeys(op: ConsolidationOp): ReadonlyArray<string> {
  return op.op === "merge" ? op.sourceKeys : [op.key];
}

function Section({
  title,
  action,
  children,
}: {
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 border-border/60 border-t pt-4 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium text-foreground text-sm">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function MemoryCleanupReviewDialog({
  environmentId,
  runId,
  onClose,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
  readonly onClose: () => void;
  readonly onChanged?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const getRun = useAtomCommand(suiteCommands.getMemoryConsolidationRun, {
    reportFailure: false,
  });
  const listProposals = useAtomCommand(suiteCommands.listMemoryConsolidationProposals, {
    reportFailure: false,
  });
  const applyLossless = useAtomCommand(suiteCommands.applyMemoryConsolidationLosslessSet, {
    reportFailure: false,
  });
  const approveProposal = useAtomCommand(suiteCommands.approveMemoryConsolidationProposal, {
    reportFailure: false,
  });
  const dismissProposal = useAtomCommand(suiteCommands.dismissMemoryConsolidationProposal, {
    reportFailure: false,
  });
  const approveAll = useAtomCommand(suiteCommands.approveAllMemoryConsolidationProposals, {
    reportFailure: false,
  });
  const undoRun = useAtomCommand(suiteCommands.undoMemoryConsolidationRun, {
    reportFailure: false,
  });
  const canApply = useAtomValue(
    suiteCommands.applyMemoryConsolidationLosslessSet.permissionAtom(environmentId),
  );
  const canApprove = useAtomValue(
    suiteCommands.approveMemoryConsolidationProposal.permissionAtom(environmentId),
  );
  const canDismiss = useAtomValue(
    suiteCommands.dismissMemoryConsolidationProposal.permissionAtom(environmentId),
  );
  const canApproveAll = useAtomValue(
    suiteCommands.approveAllMemoryConsolidationProposals.permissionAtom(environmentId),
  );
  const canUndo = useAtomValue(
    suiteCommands.undoMemoryConsolidationRun.permissionAtom(environmentId),
  );
  const [state, setState] = useState<ReviewState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);

  const reload = () => setReloadNonce((nonce) => nonce + 1);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the run and its proposals from the server when the dialog opens or reloads
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      getRun({ environmentId, input: { runId } }),
      listProposals({ environmentId, input: { runId } }),
    ]).then(([runResult, proposalsResult]) => {
      if (cancelled) return;
      if (runResult._tag !== "Success" || runResult.value.run === null) {
        setState({ status: "error" });
        return;
      }
      if (proposalsResult._tag !== "Success") {
        setState({ status: "error" });
        return;
      }
      setState({
        status: "ready",
        run: runResult.value.run,
        proposals: proposalsResult.value.proposals,
      });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a reload after a mutation re-reads the run and proposals
  }, [environmentId, getRun, listProposals, reloadNonce, runId]);

  const finish = (result: AtomCommandResult<unknown, unknown>, failureTitle: string): boolean => {
    setBusy(null);
    if (result._tag === "Success") {
      reload();
      onChanged?.();
      return true;
    }
    toastManager.add({
      type: "error",
      title: failureTitle,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
    return false;
  };

  const applySafeCleanups = async () => {
    setBusy("apply");
    const result = await applyLossless({ environmentId, input: { runId } });
    finish(result, gt`Couldn't apply those cleanups.`);
  };

  const approve = async (proposalId: string) => {
    setBusy(`approve:${proposalId}`);
    const result = await approveProposal({ environmentId, input: { proposalId } });
    finish(result, gt`Couldn't approve that proposal.`);
  };

  const dismiss = async (proposalId: string) => {
    setBusy(`dismiss:${proposalId}`);
    const result = await dismissProposal({ environmentId, input: { proposalId } });
    finish(result, gt`Couldn't dismiss that proposal.`);
  };

  const approveEveryProposal = async () => {
    setBusy("approve-all");
    const result = await approveAll({ environmentId, input: { runId } });
    finish(result, gt`Couldn't approve those proposals.`);
  };

  const undoThisRun = async () => {
    setBusy("undo");
    const result = await undoRun({ environmentId, input: { runId } });
    finish(result, gt`Couldn't undo that run.`);
  };

  const run = state.status === "ready" ? state.run : null;
  const proposals = state.status === "ready" ? state.proposals : [];
  const lossless = run?.lossless ?? [];
  const pending = proposals.filter((proposal) => proposal.state === "pending");
  const shownProposals = proposals.filter(
    (proposal) => proposal.state === "pending" || proposal.state === "stale",
  );
  const resolved = proposals.filter(
    (proposal) => proposal.state === "approved" || proposal.state === "dismissed",
  );
  const actionable = run !== null && run.state !== "undone" && run.state !== "failed";

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Memory cleanup</T>
          </DialogTitle>
          <DialogDescription>
            {run === null
              ? null
              : gt`${{ date: run.localDate }} · ${{ state: m(MEMORY_RUN_STATE_LABELS[run.state]) }}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state.status === "loading" ? (
            <p className="text-muted-foreground text-sm">
              <T>Loading</T>
            </p>
          ) : state.status === "error" ? (
            <p className="text-muted-foreground text-sm">
              <T>Couldn't load this run.</T>
            </p>
          ) : (
            <>
              {lossless.length === 0 ? null : (
                <Section title={<T>Safe cleanups</T>}>
                  <ul className="flex flex-col gap-2">
                    {lossless.map((entry) => (
                      <li
                        key={`${entry.op.op}:${opKeys(entry.op).join(",")}`}
                        className="flex flex-col gap-1 rounded-lg border p-3"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="min-w-0 truncate font-medium text-foreground text-sm">
                            {opKeys(entry.op).join(", ")}
                          </span>
                          <Badge size="sm" variant="outline">
                            {entry.op.op}
                          </Badge>
                        </div>
                        <p className="text-muted-foreground text-xs">{entry.op.reason}</p>
                        {entry.sources.map((source) => (
                          <p
                            key={source.key}
                            className="whitespace-pre-wrap break-words text-foreground text-sm"
                          >
                            {source.text}
                          </p>
                        ))}
                      </li>
                    ))}
                  </ul>
                  {state.run.state === "planned" ? (
                    <div className="flex justify-end">
                      <Button
                        disabled={!canApply || busy !== null}
                        onClick={() => void applySafeCleanups()}
                      >
                        <T>Apply safe cleanups</T>
                      </Button>
                    </div>
                  ) : null}
                </Section>
              )}
              {shownProposals.length === 0 && resolved.length === 0 ? null : (
                <Section
                  title={<T>Needs your OK</T>}
                  action={
                    !actionable || pending.length === 0 ? null : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canApproveAll || busy !== null}
                        onClick={() => void approveEveryProposal()}
                      >
                        <T>Approve all</T>
                      </Button>
                    )
                  }
                >
                  <ul className="flex flex-col gap-2">
                    {[...shownProposals, ...resolved].map((proposal) => (
                      <li
                        key={proposal.proposalId}
                        className="flex flex-col gap-2 rounded-lg border p-3"
                        data-memory-proposal={proposal.proposalId}
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="min-w-0 truncate font-medium text-foreground text-sm">
                            {opKeys(proposal.op).join(", ")}
                          </span>
                          {proposal.state === "pending" ? null : (
                            <Badge
                              size="sm"
                              variant={proposal.state === "stale" ? "warning" : "outline"}
                            >
                              {m(PROPOSAL_STATE_LABELS[proposal.state])}
                            </Badge>
                          )}
                        </div>
                        <p className="text-muted-foreground text-xs">{proposal.op.reason}</p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="flex min-w-0 flex-col gap-1">
                            <span className="font-medium text-muted-foreground text-xs">
                              <T>Before</T>
                            </span>
                            {proposal.sources.map((source) => (
                              <div key={source.key} className="flex flex-col gap-0.5">
                                <span className="truncate text-muted-foreground text-xs">
                                  {source.key}
                                </span>
                                <p className="whitespace-pre-wrap break-words text-foreground text-sm">
                                  {source.text}
                                </p>
                              </div>
                            ))}
                          </div>
                          <div className="flex min-w-0 flex-col gap-1">
                            <span className="font-medium text-muted-foreground text-xs">
                              <T>After</T>
                            </span>
                            {proposal.op.op === "merge" || proposal.op.op === "rewrite" ? (
                              <p className="whitespace-pre-wrap break-words text-foreground text-sm">
                                {proposal.op.text}
                              </p>
                            ) : (
                              <p className="text-muted-foreground text-sm">
                                <T>Removed (kept in the archive)</T>
                              </p>
                            )}
                          </div>
                        </div>
                        {proposal.state === "stale" ? (
                          <p className="text-muted-foreground text-xs">
                            <T>Stale: the entry changed since</T>
                          </p>
                        ) : proposal.state === "pending" && actionable ? (
                          <div className="flex justify-end gap-1.5">
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={!canDismiss || busy !== null}
                              onClick={() => void dismiss(proposal.proposalId)}
                            >
                              <T>Dismiss</T>
                            </Button>
                            <Button
                              size="xs"
                              disabled={!canApprove || busy !== null}
                              onClick={() => void approve(proposal.proposalId)}
                            >
                              <T>Approve</T>
                            </Button>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
              {state.run.state === "applied" ? (
                <div className="flex justify-end">
                  <Button
                    variant="outline"
                    disabled={!canUndo || busy !== null}
                    onClick={() => void undoThisRun()}
                  >
                    <T>Undo this run</T>
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
