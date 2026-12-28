import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  WikiPagePlanHeldReason,
  WikiRunDetail,
  WikiRunKind,
  WikiRunSummary,
  WikiSearchHit,
} from "@kcode/contracts";
import { useNavigation } from "@react-navigation/native";
import { T, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, type TextInputInstance, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SearchField } from "../../components/ui/SearchField";
import { SymbolView } from "../../components/ui/AppSymbol";
import { relativeTime } from "../../lib/time";
import { projectKnowledgeCommands, useProjectKnowledgeSummary } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { canUndoWikiRun, groupWikiPages, selectWikiRuns, wikiRunBadges } from "./projectWiki";
import { useWikiIndex, useWikiRun, useWikiRuns, type WikiLoadState } from "./useProjectWiki";
import { WikiSettingsSheet } from "./WikiSettingsSheet";

const SEARCH_DEBOUNCE_MS = 200;

const RUN_KIND_LABELS: Record<WikiRunKind, string | Msg> = {
  ingest: msg({ context: "wiki run kind, compiles the wiki" })`Build`,
  lint: msg({ context: "wiki run kind, checks the wiki" })`Lint`,
  undo: msg("Undo"),
};

const RUN_STATE_LABELS = {
  claimed: msg("Running"),
  planned: msg("Ready for review"),
  applied: msg("Applied"),
  noop: msg("No change"),
  failed: msg("Failed"),
  rejected: msg("Rejected"),
  undone: msg("Undone"),
};

const HELD_REASON_LABELS: Record<WikiPagePlanHeldReason, string | Msg> = {
  owner: msg("Could override one of your decisions."),
  contradiction: msg("Sources disagree."),
  checks: msg("Failed a check."),
  undone: msg("Brings back a change you undid or rejected."),
  waiting: msg("An earlier run left this for your review."),
};

type RunAction = "apply" | "reject" | "undo";

export function ProjectWikiTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, projectId } = props;
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const [reloadNonce, setReloadNonce] = useState(0);
  const refreshKey = `${summary.revision}:${reloadNonce}`;
  const refresh = () => setReloadNonce((nonce) => nonce + 1);

  const indexState = useWikiIndex(environmentId, projectId, refreshKey);
  const runsState = useWikiRuns(environmentId, projectId, refreshKey);
  const runs = runsState.status === "ready" ? runsState.value : [];
  const {
    latest: latestRun,
    planned: plannedRun,
    latestApplied: latestAppliedRun,
  } = selectWikiRuns(runs);
  const runState = useWikiRun(environmentId, projectId, plannedRun?.runId ?? null, refreshKey);

  const setEnabled = useAtomCommand(projectKnowledgeCommands.wikiSetEnabled, {
    reportFailure: false,
  });
  const synthesizeCommand = useAtomCommand(projectKnowledgeCommands.wikiSynthesize, {
    reportFailure: false,
  });
  const applyRunCommand = useAtomCommand(projectKnowledgeCommands.wikiApplyRun, {
    reportFailure: false,
  });
  const rejectRunCommand = useAtomCommand(projectKnowledgeCommands.wikiRejectRun, {
    reportFailure: false,
  });
  const undoRunCommand = useAtomCommand(projectKnowledgeCommands.wikiUndoRun, {
    reportFailure: false,
  });
  const searchCommand = useAtomCommand(projectKnowledgeCommands.wikiSearch, {
    reportFailure: false,
  });

  const canSetEnabled = useAtomValue(
    projectKnowledgeCommands.wikiSetEnabled.permissionAtom(environmentId),
  );
  const canSetSchedule = useAtomValue(
    projectKnowledgeCommands.wikiSetSchedule.permissionAtom(environmentId),
  );
  const canSynthesize = useAtomValue(
    projectKnowledgeCommands.wikiSynthesize.permissionAtom(environmentId),
  );
  const canApplyRun = useAtomValue(
    projectKnowledgeCommands.wikiApplyRun.permissionAtom(environmentId),
  );
  const canRejectRun = useAtomValue(
    projectKnowledgeCommands.wikiRejectRun.permissionAtom(environmentId),
  );
  const canUndoRun = useAtomValue(
    projectKnowledgeCommands.wikiUndoRun.permissionAtom(environmentId),
  );

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [runAction, setRunAction] = useState<RunAction | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<ReadonlyArray<WikiSearchHit>>([]);
  const searchInputRef = useRef<TextInputInstance>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchToken = useRef(0);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- clears the pending wiki search timer on unmount
  useEffect(
    () => () => {
      if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    },
    [],
  );

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    Dialog.alert(
      title,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const enableWiki = async () => {
    if (enabling) return;
    setEnabling(true);
    const result = await setEnabled({ environmentId, input: { projectId, enabled: true } });
    setEnabling(false);
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    fail(gt`Couldn't turn on the wiki.`, result);
  };

  const runSynthesize = async () => {
    if (synthesizing) return;
    setSynthesizing(true);
    const result = await synthesizeCommand({ environmentId, input: { projectId } });
    setSynthesizing(false);
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    fail(gt`Couldn't start building the wiki.`, result);
  };

  const applyRun = async (runId: string) => {
    if (runAction !== null) return;
    setRunAction("apply");
    const result = await applyRunCommand({ environmentId, input: { projectId, runId } });
    setRunAction(null);
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    fail(gt`Couldn't apply this edit.`, result);
  };

  const rejectRun = async (runId: string) => {
    if (runAction !== null) return;
    setRunAction("reject");
    const result = await rejectRunCommand({ environmentId, input: { projectId, runId } });
    setRunAction(null);
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    fail(gt`Couldn't reject this edit.`, result);
  };

  const undoRun = async (runId: string) => {
    if (runAction !== null) return;
    setRunAction("undo");
    const result = await undoRunCommand({ environmentId, input: { projectId, runId } });
    setRunAction(null);
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    fail(gt`Couldn't undo this run.`, result);
  };

  const searchNow = (needle: string, token: number) => {
    void searchCommand({ environmentId, input: { projectId, query: needle } }).then((result) => {
      if (searchToken.current !== token) return;
      setSearchHits(result._tag === "Success" ? result.value.hits : []);
    });
  };

  const changeSearchQuery = (next: string) => {
    setSearchQuery(next);
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    searchToken.current += 1;
    const token = searchToken.current;
    const needle = next.trim();
    if (needle.length === 0) {
      setSearchHits([]);
      return;
    }
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      searchNow(needle, token);
    }, SEARCH_DEBOUNCE_MS);
  };

  const openSlug = (slug: string) =>
    navigation.navigate("ProjectKnowledgeWikiPage", {
      environmentId: String(environmentId),
      projectId: String(projectId),
      slug,
    });

  const wikiIndex = indexState.status === "ready" ? indexState.value : null;
  const groups = wikiIndex === null ? null : groupWikiPages(wikiIndex);
  const realPageCount =
    wikiIndex?.pages.filter((page) => page.slug !== "standing-orders").length ?? 0;
  const emptyWiki = realPageCount === 0 && runs.length === 0;
  const activeSynthesis = synthesizing || (wikiIndex?.activeRunId ?? null) !== null;

  const loadFailure = (
    <View className="gap-3 px-4 py-6">
      <Text className="text-sm text-foreground-muted">
        <T>I couldn't load this project's wiki.</T>
      </Text>
      <Button label={gt`Retry`} tone="secondary" size="compact" onPress={refresh} />
    </View>
  );

  let content: ReactNode;
  if (indexState.status === "loading") {
    content = (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon-muted" />
      </View>
    );
  } else if (indexState.status === "error" || wikiIndex === null) {
    content = loadFailure;
  } else if (!wikiIndex.enabled) {
    content = (
      <View className="flex-1 items-center justify-center px-6 py-8">
        <EmptyState
          variant="plain"
          title={gt`This project has no wiki yet`}
          detail={gt`KCode compiles a cited wiki from this project's memory and Artifacts, using the model of the project's newest thread unless a wiki model is pinned in Settings on your computer; nothing changes until you review it.`}
          action={
            canSetEnabled ? (
              <Button
                label={gt`Turn on the wiki`}
                loading={enabling}
                onPress={() => void enableWiki()}
              />
            ) : undefined
          }
        />
        {!canSetEnabled ? (
          <Text className="mt-3 px-4 text-center text-sm text-foreground-muted">
            <T>Someone with access to this project must turn it on.</T>
          </Text>
        ) : null}
      </View>
    );
  } else if (runsState.status === "error") {
    content = loadFailure;
  } else if (realPageCount === 0 && runsState.status === "loading") {
    content = (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator colorClassName="accent-icon-muted" />
      </View>
    );
  } else if (emptyWiki) {
    content = (
      <View className="flex-1 items-center justify-center px-6 py-8">
        <EmptyState
          variant="plain"
          title={gt`This project has no wiki yet`}
          detail={gt`KCode compiles a cited wiki from this project's memory and Artifacts, using the model of the project's newest thread unless a wiki model is pinned in Settings on your computer; nothing changes until you review it.`}
          action={
            <Button
              label={gt`Synthesize now`}
              loading={synthesizing}
              disabled={!canSynthesize || activeSynthesis}
              onPress={() => void runSynthesize()}
            />
          }
        />
        {!canSynthesize ? (
          <Text className="mt-3 px-4 text-center text-sm text-foreground-muted">
            <T>Someone with access to this project must build the wiki.</T>
          </Text>
        ) : null}
      </View>
    );
  } else if (groups !== null) {
    content = (
      <ScreenScrollView contentContainerClassName="gap-4 px-4 pt-3 pb-6">
        <View className="gap-2">
          <SearchField
            autoFocus={false}
            inputRef={searchInputRef}
            accessibilityLabel={gt`Search the wiki`}
            clearAccessibilityLabel={gt`Clear search`}
            placeholder={gt`Search the wiki`}
            value={searchQuery}
            onChangeText={changeSearchQuery}
          />
          {searchHits.length > 0 ? (
            <View className="overflow-hidden rounded-2xl bg-grouped-card">
              {searchHits.map((hit, position) => (
                <View key={hit.slug}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={hit.title}
                    className="min-h-14 gap-1 px-4 py-3 active:bg-subtle"
                    onPress={() => openSlug(hit.slug)}
                  >
                    <Text className="text-sm font-kcode-medium text-foreground" numberOfLines={1}>
                      {hit.title}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                      {hit.snippet}
                    </Text>
                  </Pressable>
                  {position < searchHits.length - 1 ? (
                    <View className="ml-4 h-px bg-border-subtle" />
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {groups.standingOrders === null ? null : (
          <View className="overflow-hidden rounded-2xl bg-grouped-card">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={groups.standingOrders.title}
              className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
              onPress={() => openSlug(groups.standingOrders!.slug)}
            >
              <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                {groups.standingOrders.title}
              </Text>
              <SymbolView
                name="chevron.right"
                size={16}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>
        )}

        {groups.categories.map((category) => (
          <View key={category.category} className="gap-2">
            <View className="flex-row items-center justify-between px-2">
              <Text className="text-xs font-kcode-medium uppercase text-foreground-muted">
                {category.label}
              </Text>
              <Text className="text-xs text-foreground-muted">{category.pages.length}</Text>
            </View>
            <View className="overflow-hidden rounded-2xl bg-grouped-card">
              {category.pages.map((page, position) => (
                <View key={page.slug}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={page.title}
                    className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-subtle"
                    onPress={() => openSlug(page.slug)}
                  >
                    <View className="min-w-0 flex-1 gap-0.5">
                      <Text className="text-base text-foreground" numberOfLines={1}>
                        {page.title}
                      </Text>
                      {page.summary.length === 0 ? null : (
                        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                          {page.summary}
                        </Text>
                      )}
                    </View>
                    <SymbolView
                      name="chevron.right"
                      size={16}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                      weight="semibold"
                    />
                  </Pressable>
                  {position < category.pages.length - 1 ? (
                    <View className="ml-4 h-px bg-border-subtle" />
                  ) : null}
                </View>
              ))}
            </View>
          </View>
        ))}

        {latestRun === null ? null : (
          <WikiRunSection
            latestRun={latestRun}
            plannedRun={plannedRun}
            latestAppliedRun={latestAppliedRun}
            detail={runState}
            canApply={canApplyRun}
            canReject={canRejectRun}
            canUndo={canUndoRun}
            action={runAction}
            onApply={(runId) => void applyRun(runId)}
            onReject={(runId) => void rejectRun(runId)}
            onUndo={(runId) => void undoRun(runId)}
          />
        )}
      </ScreenScrollView>
    );
  } else {
    content = null;
  }

  return (
    <>
      {indexState.status === "ready" ? (
        <View className="flex-row flex-wrap items-center justify-end gap-2 px-4 pt-3">
          {indexState.value.enabled && !emptyWiki ? (
            <Button
              label={activeSynthesis ? gt`Synthesizing…` : gt`Synthesize now`}
              tone="primary"
              size="compact"
              loading={synthesizing}
              disabled={!canSynthesize || activeSynthesis}
              onPress={() => void runSynthesize()}
            />
          ) : null}
          <Button
            label={gt`Wiki settings`}
            tone="secondary"
            size="compact"
            icon="gearshape"
            onPress={() => setSettingsOpen(true)}
          />
        </View>
      ) : null}
      {content}
      {settingsOpen && wikiIndex !== null ? (
        <WikiSettingsSheet
          environmentId={environmentId}
          projectId={projectId}
          enabled={wikiIndex.enabled}
          schedule={wikiIndex.schedule ?? summary.wikiSchedule}
          autoApply={wikiIndex.autoApply ?? summary.wikiAutoApply ?? false}
          canSetEnabled={canSetEnabled}
          canSetSchedule={canSetSchedule}
          onClose={() => setSettingsOpen(false)}
          onChanged={refresh}
        />
      ) : null}
    </>
  );
}

function WikiRunSection(props: {
  readonly latestRun: WikiRunSummary;
  readonly plannedRun: WikiRunSummary | null;
  readonly latestAppliedRun: WikiRunSummary | null;
  readonly detail: WikiLoadState<WikiRunDetail>;
  readonly canApply: boolean;
  readonly canReject: boolean;
  readonly canUndo: boolean;
  readonly action: RunAction | null;
  readonly onApply: (runId: string) => void;
  readonly onReject: (runId: string) => void;
  readonly onUndo: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { latestRun, plannedRun, latestAppliedRun, detail, action } = props;
  const pendingPages =
    plannedRun !== null && detail.status === "ready" && detail.value.run.runId === plannedRun.runId
      ? detail.value.pages.filter((page) => page.outcome === "pending")
      : [];
  const busy = action !== null;
  const showLatestSeparately = plannedRun === null || latestRun.runId !== plannedRun.runId;
  const plannedPagesHeld = plannedRun?.counts?.pagesHeld ?? 0;
  const plannedCanUndo = plannedRun !== null && canUndoWikiRun(plannedRun);
  const confirmApply = (runId: string) =>
    Dialog.confirm({
      title: gt`Apply this run?`,
      message: gt`This updates the wiki with the proposed pages from this run.`,
      confirmText: gt`Apply`,
      onConfirm: () => props.onApply(runId),
    });
  const confirmReject = (runId: string) =>
    Dialog.confirm({
      title: gt`Reject this run?`,
      message: gt`This discards the proposed pages from this run.`,
      confirmText: gt`Reject`,
      destructive: true,
      onConfirm: () => props.onReject(runId),
    });
  return (
    <View className="gap-2">
      {plannedRun === null ? null : (
        <View className="gap-2">
          <Text className="px-2 text-xs font-kcode-medium uppercase text-foreground-muted">
            {plannedRun.runId === latestRun.runId ? <T>Latest run</T> : m(RUN_STATE_LABELS.planned)}
          </Text>
          <View className="gap-2 rounded-2xl bg-grouped-card p-4">
            <WikiRunMeta run={plannedRun} showState={plannedRun.runId === latestRun.runId} />
            {plannedPagesHeld > 0 ? (
              <View className="gap-1 rounded-xl bg-subtle p-3">
                <Text className="text-sm font-kcode-medium text-foreground">
                  {gt`Held for review`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`KCode applied the pages that passed every check. The other pages wait for your review.`}
                </Text>
              </View>
            ) : null}
            {detail.status === "loading" ? (
              <Text className="text-sm text-foreground-muted">
                <T>Loading</T>
              </Text>
            ) : detail.status === "error" ? (
              <Text className="text-sm text-foreground-muted">
                <T>This run is not available.</T>
              </Text>
            ) : pendingPages.length === 0 ? null : (
              <View className="gap-2">
                {pendingPages.map((page) => (
                  <View key={page.slug} className="gap-0.5">
                    <Text className="text-sm text-foreground" numberOfLines={2}>
                      {page.title}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {page.isNew ? gt`New page` : gt`Updated page`}
                    </Text>
                    {page.heldReason === undefined ? null : (
                      <Text className="text-xs text-foreground-muted">
                        {m(HELD_REASON_LABELS[page.heldReason])}
                      </Text>
                    )}
                  </View>
                ))}
                <View className="flex-row flex-wrap gap-2 pt-1">
                  <Button
                    label={gt`Apply`}
                    tone="primary"
                    size="compact"
                    loading={action === "apply"}
                    disabled={!props.canApply || busy}
                    onPress={() => confirmApply(plannedRun.runId)}
                  />
                  <Button
                    label={gt`Reject`}
                    tone="danger"
                    size="compact"
                    loading={action === "reject"}
                    disabled={!props.canReject || busy}
                    onPress={() => confirmReject(plannedRun.runId)}
                  />
                </View>
              </View>
            )}
            {plannedCanUndo ? (
              <View className="flex-row">
                <Button
                  label={gt`Undo this run`}
                  tone="secondary"
                  size="compact"
                  loading={action === "undo"}
                  disabled={!props.canUndo || busy}
                  onPress={() => props.onUndo(plannedRun.runId)}
                />
              </View>
            ) : null}
          </View>
        </View>
      )}
      {showLatestSeparately ? (
        <View className="gap-2">
          <Text className="px-2 text-xs font-kcode-medium uppercase text-foreground-muted">
            <T>Latest run</T>
          </Text>
          <View className="gap-2 rounded-2xl bg-grouped-card p-4">
            <WikiRunMeta run={latestRun} />
            {latestAppliedRun?.runId === latestRun.runId && canUndoWikiRun(latestRun) ? (
              <View className="flex-row">
                <Button
                  label={gt`Undo this run`}
                  tone="secondary"
                  size="compact"
                  loading={action === "undo"}
                  disabled={!props.canUndo || busy}
                  onPress={() => props.onUndo(latestRun.runId)}
                />
              </View>
            ) : null}
          </View>
        </View>
      ) : null}
      {latestAppliedRun !== null &&
      canUndoWikiRun(latestAppliedRun) &&
      latestAppliedRun.runId !== plannedRun?.runId &&
      latestAppliedRun.runId !== latestRun.runId ? (
        <View className="gap-2 rounded-2xl bg-grouped-card p-4">
          <WikiRunMeta run={latestAppliedRun} />
          <View className="flex-row">
            <Button
              label={gt`Undo this run`}
              tone="secondary"
              size="compact"
              loading={action === "undo"}
              disabled={!props.canUndo || busy}
              onPress={() => props.onUndo(latestAppliedRun.runId)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function WikiRunMeta(props: { readonly run: WikiRunSummary; readonly showState?: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const badges = wikiRunBadges(props.run);
  return (
    <View className="flex-row flex-wrap items-center gap-2">
      <Text className="text-sm font-kcode-medium text-foreground">
        {m(RUN_KIND_LABELS[props.run.kind])}
      </Text>
      {props.showState === false ? null : (
        <Text className="text-xs text-foreground-muted">
          {m(RUN_STATE_LABELS[props.run.state])}
        </Text>
      )}
      {badges.autoApplied ? (
        <Text className="text-xs font-kcode-medium text-foreground-muted">{gt`Auto-applied`}</Text>
      ) : null}
      {badges.heldCount > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt`${{ count: badges.heldCount }} held for review`}
        </Text>
      ) : null}
      {badges.skippedCount > 0 ? (
        <Text className="text-xs text-foreground-muted">
          {gt`${{ count: badges.skippedCount }} skipped`}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {relativeTime(props.run.createdAt, undefined, m)}
      </Text>
    </View>
  );
}
