import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kcode/client-runtime/state/runtime";
import {
  EnvironmentId,
  type MemoryConsolidationRunDetail,
  type MemoryProposal,
} from "@kcode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { relativeTime } from "../../lib/time";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  consolidationAfter,
  losslessReviewItems,
  pendingProposals,
  type LosslessReviewItem,
} from "./memoryConsolidationReview";

type RunState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly run: MemoryConsolidationRunDetail;
      readonly proposals: ReadonlyArray<MemoryProposal>;
    };

export function MemoryConsolidationRunScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: string; readonly runId: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const runId = route.params.runId;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Memory cleanup`}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
      />
      <MemoryConsolidationRunBody environmentId={environmentId} runId={runId} />
    </View>
  );
}

function MemoryConsolidationRunBody(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, runId } = props;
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
  const canApplyLossless = useAtomValue(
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
  const [state, setState] = useState<RunState>({ status: "loading" });
  const [reloads, setReloads] = useState(0);

  const reload = () => setReloads((count) => count + 1);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads one consolidation run and its proposals from the server
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const runResult = await getRun({ environmentId, input: { runId } });
      if (cancelled) return;
      if (runResult._tag !== "Success" || runResult.value.run === null) {
        setState({ status: "error" });
        return;
      }
      const proposalsResult = await listProposals({ environmentId, input: { runId } });
      if (cancelled) return;
      setState(
        proposalsResult._tag === "Success"
          ? {
              status: "ready",
              run: runResult.value.run,
              proposals: proposalsResult.value.proposals,
            }
          : { status: "error" },
      );
    })();
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- reloads only for this run or after a mutation
  }, [environmentId, getRun, listProposals, reloads, runId]);

  const fail = (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`An error occurred.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    );
  };

  const runMutation = async <A, E>(mutate: () => Promise<AtomCommandResult<A, E>>) => {
    const result = await mutate();
    if (result._tag === "Success") {
      reload();
      return;
    }
    fail(result);
  };

  if (state.status === "loading") {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>Loading</T>
        </Text>
      </View>
    );
  }
  if (state.status === "error") {
    return <EmptyState title={gt`Could not load`} detail={gt`An error occurred.`} />;
  }

  const { run, proposals } = state;
  const lossless = losslessReviewItems(run);
  const pending = pendingProposals(proposals);
  const actionable = run.state !== "undone" && run.state !== "failed";

  return (
    <ScreenScrollView contentContainerClassName="gap-5 px-4 pt-3">
      <View className="gap-1 px-1">
        <Text className="text-base text-foreground">{run.localDate}</Text>
        <Text className="text-sm text-foreground-muted">
          {run.state} · {relativeTime(run.createdAt, undefined, m)}
        </Text>
        {run.reason === null || run.reason.length === 0 ? null : (
          <Text className="text-sm text-foreground-muted">{run.reason}</Text>
        )}
      </View>

      {lossless.length === 0 ? null : (
        <ListSection title={gt`Safe cleanups`}>
          {lossless.map((item, index) => (
            <View key={item.op.op === "merge" ? item.op.newKey : item.op.key}>
              <LosslessRow item={item} />
              {index < lossless.length - 1 ? <View className="ml-4 h-px bg-border-subtle" /> : null}
            </View>
          ))}
          {run.state === "planned" ? (
            <View className="px-4 py-3">
              <ReviewAction
                label={gt`Apply safe cleanups`}
                disabled={!canApplyLossless}
                onPress={() =>
                  void runMutation(() => applyLossless({ environmentId, input: { runId } }))
                }
              />
            </View>
          ) : null}
        </ListSection>
      )}

      {proposals.length === 0 ? null : (
        <ListSection title={gt`Needs your OK`}>
          {proposals.map((proposal, index) => (
            <View key={proposal.proposalId}>
              <ProposalRow
                proposal={proposal}
                canApprove={canApprove && actionable}
                canDismiss={canDismiss && actionable}
                onApprove={() =>
                  void runMutation(() =>
                    approveProposal({
                      environmentId,
                      input: { proposalId: proposal.proposalId },
                    }),
                  )
                }
                onDismiss={() =>
                  void runMutation(() =>
                    dismissProposal({
                      environmentId,
                      input: { proposalId: proposal.proposalId },
                    }),
                  )
                }
              />
              {index < proposals.length - 1 ? (
                <View className="ml-4 h-px bg-border-subtle" />
              ) : null}
            </View>
          ))}
          {!actionable || pending.length === 0 ? null : (
            <View className="px-4 py-3">
              <ReviewAction
                label={gt`Approve all`}
                disabled={!canApproveAll}
                onPress={() =>
                  void runMutation(() => approveAll({ environmentId, input: { runId } }))
                }
              />
            </View>
          )}
        </ListSection>
      )}

      {run.state === "applied" ? (
        <ListSection>
          <View className="px-4 py-3">
            <ReviewAction
              label={gt`Undo this run`}
              disabled={!canUndo}
              onPress={() => void runMutation(() => undoRun({ environmentId, input: { runId } }))}
            />
          </View>
        </ListSection>
      ) : null}
    </ScreenScrollView>
  );
}

function ReviewAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={8}
      className="self-start px-1 py-1 active:opacity-60"
      onPress={props.onPress}
    >
      <Text className="text-sm text-primary-text">{props.label}</Text>
    </Pressable>
  );
}

function SourceText(props: { readonly entryKey: string; readonly text: string }) {
  return (
    <View className="gap-0.5">
      <Text className="text-sm text-foreground" numberOfLines={1}>
        {props.entryKey}
      </Text>
      <Text className="text-sm text-foreground-muted">{props.text}</Text>
    </View>
  );
}

function LosslessRow(props: { readonly item: LosslessReviewItem }) {
  const after = consolidationAfter(props.item.op);
  return (
    <View className="gap-2 px-4 py-3">
      {props.item.sources.map((source) => (
        <SourceText key={source.key} entryKey={source.key} text={source.text} />
      ))}
      {after === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>Removed (kept in the archive)</T>
        </Text>
      ) : (
        <SourceText entryKey={after.key} text={after.text} />
      )}
      <Text className="text-xs text-foreground-muted">{props.item.op.reason}</Text>
    </View>
  );
}

function ProposalRow(props: {
  readonly proposal: MemoryProposal;
  readonly canApprove: boolean;
  readonly canDismiss: boolean;
  readonly onApprove: () => void;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const after = consolidationAfter(props.proposal.op);
  const pending = props.proposal.state === "pending";
  return (
    <View className="gap-2 px-4 py-3">
      {props.proposal.sources.map((source) => (
        <SourceText key={source.key} entryKey={source.key} text={source.text} />
      ))}
      {after === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>Removed (kept in the archive)</T>
        </Text>
      ) : (
        <SourceText entryKey={after.key} text={after.text} />
      )}
      <Text className="text-xs text-foreground-muted">{props.proposal.op.reason}</Text>
      {props.proposal.state === "stale" ? (
        <Text className="text-sm text-warning-foreground">
          <T>Stale: the entry changed since</T>
        </Text>
      ) : pending ? (
        <View className="flex-row flex-wrap justify-end gap-3 pt-0.5">
          <ReviewAction
            label={gt`Approve`}
            disabled={!props.canApprove}
            onPress={props.onApprove}
          />
          <ReviewAction
            label={gt`Dismiss`}
            disabled={!props.canDismiss}
            onPress={props.onDismiss}
          />
        </View>
      ) : null}
    </View>
  );
}
