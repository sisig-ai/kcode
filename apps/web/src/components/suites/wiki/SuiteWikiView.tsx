import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { MoreHorizontalIcon, Settings2Icon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentSettings } from "../../../hooks/useSettings";
import { useEnvironmentProviders } from "../../../state/environments";
import { getTriggerDisplayModelName } from "../../chat/providerIconUtils";
import {
  suiteCommands,
  useSuite,
  useSuiteEnvironmentUnreachable,
  useSuiteSnapshotReceived,
} from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { SidebarInset } from "../../ui/sidebar";
import { Skeleton } from "../../ui/skeleton";
import { toastManager } from "../../ui/toast";
import { SuiteHeader } from "../SuiteHeader";
import { SuitePageToolbar } from "../SuitePageToolbar";
import { SuiteWikiCatalog } from "./SuiteWikiCatalog";
import { SuiteWikiContextPanel } from "./SuiteWikiContextPanel";
import { SuiteWikiReader } from "./SuiteWikiReader";
import { SuiteWikiRunPanel } from "./SuiteWikiRunPanel";
import { useSuiteWiki, useSuiteWikiPage, useSuiteWikiRun } from "./useSuiteWiki";

export function SuiteWikiView({
  environmentId,
  suiteId,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const suite = useSuite(environmentId, suiteId);
  const snapshotReceived = useSuiteSnapshotReceived(environmentId);
  const environmentUnreachable = useSuiteEnvironmentUnreachable(environmentId);

  if (suite === null) {
    const missing = snapshotReceived || environmentUnreachable;
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        {missing ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-foreground text-sm">
              <T>This Suite does not exist.</T>
            </p>
            <BackToChats />
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-6" aria-busy>
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-72" />
          </div>
        )}
      </SidebarInset>
    );
  }

  return <SuiteWikiContent environmentId={environmentId} suite={suite} slug={slug} runId={runId} />;
}

function BackToChats() {
  const navigate = useNavigate();
  return (
    <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
      <T>Back to chats</T>
    </Button>
  );
}

function SuiteWikiContent({
  environmentId,
  suite,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const wiki = useSuiteWiki(environmentId, suite);
  const ready = wiki.state.status === "ready" ? wiki.state : null;
  const index = ready?.index ?? null;
  const overview = index?.pages.find((page) => page.slug === "overview") ?? null;
  const effectiveSlug = slug ?? overview?.slug ?? null;
  const page = useSuiteWikiPage(environmentId, suite, effectiveSlug);
  const run = useSuiteWikiRun(environmentId, suite, runId);
  const setEnabled = useAtomCommand(suiteCommands.wikiSetEnabled, { reportFailure: false });
  const synthesize = useAtomCommand(suiteCommands.wikiSynthesize, { reportFailure: false });
  const lint = useAtomCommand(suiteCommands.wikiLint, { reportFailure: false });
  const canEnable = useAtomValue(suiteCommands.wikiSetEnabled.permissionAtom(environmentId));
  const canSynthesize = useAtomValue(suiteCommands.wikiSynthesize.permissionAtom(environmentId));
  const canLint = useAtomValue(suiteCommands.wikiLint.permissionAtom(environmentId));
  const synthesisModel = useEnvironmentSettings(environmentId, (s) => s.wiki.synthesisModel);
  const providersByEnvironment = useEnvironmentProviders();
  const [synthesizing, setSynthesizing] = useState(false);
  const [linting, setLinting] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);

  const suiteId = suite.id;
  const basePath = `/suites/${environmentId}/${suiteId}/wiki`;
  const knownSlugs = new Set(index?.pages.map((entry) => entry.slug) ?? []);
  const active = synthesizing || (index !== null && index.activeRunId !== null);
  const plannedRun = ready?.runs.find((entry) => entry.state === "planned") ?? null;
  const bannerRunId = plannedRun?.runId ?? null;
  const realPageCount =
    index?.pages.filter((entry) => entry.slug !== "standing-orders").length ?? 0;
  const runCount = ready?.runs.length ?? 0;

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    toastManager.add({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const openSlug = (next: string) => {
    void navigate({
      to: "/suites/$environmentId/$suiteId/wiki/$slug",
      params: { environmentId, suiteId, slug: next },
    });
  };
  const openIndex = () => {
    void navigate({
      to: "/suites/$environmentId/$suiteId/wiki",
      params: { environmentId, suiteId },
    });
  };
  const openRun = (nextRunId: string) => {
    if (effectiveSlug === null) {
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki",
        params: { environmentId, suiteId },
        search: { run: nextRunId },
      });
      return;
    }
    void navigate({
      to: "/suites/$environmentId/$suiteId/wiki/$slug",
      params: { environmentId, suiteId, slug: effectiveSlug },
      search: { run: nextRunId },
    });
  };
  const closeRun = () => {
    if (effectiveSlug === null) {
      void navigate({
        to: "/suites/$environmentId/$suiteId/wiki",
        params: { environmentId, suiteId },
        search: {},
      });
      return;
    }
    void navigate({
      to: "/suites/$environmentId/$suiteId/wiki/$slug",
      params: { environmentId, suiteId, slug: effectiveSlug },
      search: {},
    });
  };

  const runSynthesize = async () => {
    if (synthesizing) return;
    setSynthesizing(true);
    const result = await synthesize({ environmentId, input: { suiteId } });
    setSynthesizing(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't start building the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const runLint = async () => {
    if (linting) return;
    setLinting(true);
    const result = await lint({ environmentId, input: { suiteId } });
    setLinting(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't lint the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const changeEnabled = async (enabled: boolean) => {
    if (enabling) return;
    setEnabling(true);
    const result = await setEnabled({ environmentId, input: { suiteId, enabled } });
    setEnabling(false);
    if (result._tag === "Failure") {
      fail(enabled ? gt`Couldn't turn on the wiki.` : gt`Couldn't turn off the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const reloadOpenPage = () => {
    wiki.reload();
    page.reload();
    run.reload();
  };

  const customSelection = synthesisModel.mode === "custom" ? synthesisModel.modelSelection : null;
  const customProvider = customSelection
    ? (providersByEnvironment
        .get(environmentId)
        ?.find((entry) => entry.instanceId === customSelection.instanceId) ?? null)
    : null;
  const customModel = customProvider?.models.find((entry) => entry.slug === customSelection?.model);
  const customModelName =
    customSelection === null || customModel === undefined
      ? (customSelection?.model ?? "")
      : getTriggerDisplayModelName(customModel, customProvider?.driver);
  const modelLabel = customSelection === null ? gt`Suite chat` : customModelName;
  const wikiSettingsLabel =
    customSelection === null
      ? gt`Wiki model: Suite chat. Open Wiki settings`
      : gt`Wiki model: ${{ model: customModelName }}. Open Wiki settings`;

  const showBanner =
    !bannerDismissed &&
    runId === null &&
    index?.enabled === true &&
    suite.wiki?.lastRunState === "planned" &&
    bannerRunId !== null;
  const showContext = effectiveSlug !== null && runId === null && page.state.status === "ready";

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <SuiteHeader environmentId={environmentId} suite={suite} detailsOpen={false} />
      {index === null ? null : (
        <SuitePageToolbar
          ariaLabel={gt`Wiki toolbar`}
          start={
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground"
                    render={<Link to="/settings/wiki" />}
                    aria-label={wikiSettingsLabel}
                  />
                }
                label={wikiSettingsLabel}
                side="bottom"
              >
                <Settings2Icon className="size-3.5" />
                <span data-testid="suite-wiki-model" className="max-w-32 truncate">
                  {modelLabel}
                </span>
              </SharedTooltipTrigger>
              <span className="whitespace-nowrap text-muted-foreground text-xs tabular-nums">
                {gt`${plural(
                  { count: index.callsToday },
                  {
                    one: part`${{ count: index.callsToday }} call today`,
                    other: part`${{ count: index.callsToday }} calls today`,
                  },
                )}`}
              </span>
            </>
          }
          end={
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={!canLint || linting || !index.enabled}
                onClick={() => void runLint()}
              >
                {linting ? <T>Linting…</T> : <T>Lint wiki</T>}
              </Button>
              <Button
                size="xs"
                disabled={!canSynthesize || active || !index.enabled}
                onClick={() => void runSynthesize()}
              >
                {active ? <T>Synthesizing…</T> : <T>Synthesize now</T>}
              </Button>
              {index.enabled ? (
                <Menu>
                  <MenuTrigger
                    render={<Button variant="ghost" size="icon-sm" aria-label={gt`Wiki actions`} />}
                  >
                    <MoreHorizontalIcon />
                  </MenuTrigger>
                  <MenuPopup align="end" width="content">
                    <MenuItem
                      disabled={!canEnable || enabling}
                      onClick={() => void changeEnabled(false)}
                    >
                      <MenuItemLabel>
                        <T>Turn off wiki</T>
                      </MenuItemLabel>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
            </>
          }
        />
      )}
      {showBanner ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-warning/8 ps-3 pe-14 py-1.5">
          <p className="min-w-0 flex-1 text-foreground text-xs">
            <T>A synthesized edit is ready for review.</T>
          </p>
          <Button size="xs" onClick={() => openRun(bannerRunId)}>
            <T>Review</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setBannerDismissed(true)}>
            <T>Dismiss</T>
          </Button>
        </div>
      ) : null}

      {wiki.state.status === "loading" ? (
        <div className="flex flex-col gap-3 p-6" aria-busy>
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : wiki.state.status === "error" ? (
        <div className="flex flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-foreground text-sm">
            <T>I couldn't load this Suite's wiki.</T>
          </p>
          <Button variant="outline" onClick={wiki.reload}>
            <T>Retry</T>
          </Button>
        </div>
      ) : ready === null ? null : !ready.index.enabled ? (
        <WikiOptIn
          title={<T>This Suite has no wiki yet</T>}
          enabled={false}
          canWrite={canEnable}
          busy={enabling || synthesizing}
          onEnable={() => void changeEnabled(true)}
          onBuild={() => void runSynthesize()}
        />
      ) : realPageCount === 0 && runCount === 0 ? (
        <WikiOptIn
          title={<T>This Suite has no wiki yet</T>}
          enabled
          canWrite={canSynthesize}
          busy={synthesizing}
          onEnable={() => void changeEnabled(true)}
          onBuild={() => void runSynthesize()}
        />
      ) : (
        <div className="@container/wiki flex min-h-0 flex-1 flex-col">
          <div
            className={cn(
              "grid min-h-0 flex-1 grid-cols-1 overflow-y-auto @min-[768px]/wiki:overflow-hidden @min-[768px]/wiki:grid-cols-[17rem_minmax(0,1fr)]",
              showContext
                ? "@min-[768px]/wiki:grid-rows-[minmax(0,1fr)_auto] @min-[1024px]/wiki:grid-cols-[17rem_minmax(0,1fr)_21rem] @min-[1024px]/wiki:grid-rows-[minmax(0,1fr)]"
                : "@min-[768px]/wiki:grid-rows-[minmax(0,1fr)]",
            )}
          >
            <aside className="border-b border-border/60 @min-[768px]/wiki:flex @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-col @min-[768px]/wiki:overflow-hidden @min-[768px]/wiki:border-b-0 @min-[768px]/wiki:border-r">
              <SuiteWikiCatalog
                environmentId={environmentId}
                suiteId={suiteId}
                index={ready.index}
                runs={ready.runs}
                lintFindings={ready.lintFindings}
                selectedSlug={effectiveSlug}
                onOpenSlug={openSlug}
                onOpenRun={openRun}
              />
            </aside>
            <div className="flex min-w-0 flex-col @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:overflow-hidden">
              {runId !== null ? (
                <SuiteWikiRunPanel
                  environmentId={environmentId}
                  suite={suite}
                  runId={runId}
                  state={run.state}
                  onChanged={reloadOpenPage}
                  onClose={closeRun}
                />
              ) : (
                <SuiteWikiReader
                  index={ready.index}
                  pageState={page.state}
                  slug={effectiveSlug}
                  basePath={basePath}
                  knownSlugs={knownSlugs}
                  onOpenSlug={openSlug}
                  onOpenIndex={openIndex}
                />
              )}
            </div>
            {showContext ? (
              <aside className="border-t border-border/60 @min-[768px]/wiki:col-span-2 @min-[768px]/wiki:min-h-0 @min-[1024px]/wiki:col-span-1 @min-[1024px]/wiki:flex @min-[1024px]/wiki:flex-col @min-[1024px]/wiki:overflow-hidden @min-[1024px]/wiki:border-t-0 @min-[1024px]/wiki:border-l">
                <SuiteWikiContextPanel
                  page={page.state.page}
                  pages={ready.index.pages}
                  onOpenSlug={openSlug}
                  environmentId={environmentId}
                  suiteId={suiteId}
                />
              </aside>
            ) : null}
          </div>
        </div>
      )}
    </SidebarInset>
  );
}

function WikiOptIn({
  title,
  enabled,
  canWrite,
  busy,
  onEnable,
  onBuild,
}: {
  readonly title: ReactNode;
  readonly enabled: boolean;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onEnable: () => void;
  readonly onBuild: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h2 className="font-semibold text-base text-foreground">{title}</h2>
      <p className="max-w-md text-muted-foreground text-xs">
        <T>
          KCode compiles a cited wiki from this Suite's memory, Artifacts and finished thread
          reports. Nothing changes until you review it.
        </T>
      </p>
      <div className="flex items-center gap-2">
        {enabled ? (
          <Button disabled={!canWrite || busy} onClick={onBuild}>
            <T>Build the wiki</T>
          </Button>
        ) : (
          <Button disabled={!canWrite || busy} onClick={onEnable}>
            <T>Turn on wiki</T>
          </Button>
        )}
      </div>
    </div>
  );
}
