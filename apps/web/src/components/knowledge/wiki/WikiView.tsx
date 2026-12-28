import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { MoreHorizontalIcon, Settings2Icon } from "lucide-react";
import { type CSSProperties, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useResizableWidth, RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { RightPanelResizeHandle } from "~/components/preview/RightPanelResizeHandle";
import { cn } from "~/lib/utils";
import { useEnvironmentProviders } from "../../../state/environments";
import { getTriggerDisplayModelName } from "../../chat/providerIconUtils";
import { SuitePageToolbar } from "../../suites/SuitePageToolbar";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../../ui/menu";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { SidebarInset } from "../../ui/sidebar";
import { Skeleton } from "../../ui/skeleton";
import { toastManager } from "../../ui/toast";
import { WikiCatalog } from "./WikiCatalog";
import { WikiContextPanel } from "./WikiContextPanel";
import { WikiAutoApplySwitch, WikiDailyScheduleSwitch } from "./WikiDailySchedule";
import { WikiReader } from "./WikiReader";
import { WikiRunPanel } from "./WikiRunPanel";
import type { WikiSource } from "./wikiSource";
import { useWiki, useWikiPage, useWikiRun } from "./useWiki";

const WIKI_CONTEXT_WIDTH_STORAGE_KEY = "kcode.wikiContextWidth";
const WIKI_CONTEXT_DEFAULT_WIDTH = 336;
const WIKI_CONTEXT_MIN_WIDTH = 260;
const WIKI_CATALOG_WIDTH = 272;
const WIKI_READER_MIN_WIDTH = 480;

export function WikiView({
  source,
  slug,
  runId,
  header,
  embedded = false,
}: {
  readonly source: WikiSource;
  readonly slug: string | null;
  readonly runId: string | null;
  readonly header?: ReactNode;
  readonly embedded?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const wiki = useWiki(source);
  const ready = wiki.state.status === "ready" ? wiki.state : null;
  const index = ready?.index ?? null;
  const overview = index?.pages.find((page) => page.slug === "overview") ?? null;
  const effectiveSlug = slug ?? overview?.slug ?? null;
  const page = useWikiPage(source, effectiveSlug);
  const run = useWikiRun(source, runId);
  const setEnabledCommand = source.commands.setEnabled;
  const setScheduleCommand = source.commands.setSchedule;
  const synthesizeCommand = source.commands.synthesize;
  const lintCommand = source.commands.lint;
  const canEnable = source.canSetEnabled;
  const canSynthesize = source.canSynthesize;
  const canLint = source.canLint;
  const synthesisModel = useEnvironmentSettings(source.environmentId, (s) => s.wiki.synthesisModel);
  const providersByEnvironment = useEnvironmentProviders();
  const [synthesizing, setSynthesizing] = useState(false);
  const [linting, setLinting] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [changingSchedule, setChangingSchedule] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [compactToolbar, setCompactToolbar] = useState(false);
  const [contextMaxWidth, setContextMaxWidth] = useState(WIKI_CONTEXT_DEFAULT_WIDTH);
  const {
    width: contextWidth,
    setWidth: setContextWidth,
    reset: resetContextWidth,
    handlers: contextResizeHandlers,
  } = useResizableWidth({
    storageKey: WIKI_CONTEXT_WIDTH_STORAGE_KEY,
    defaultWidth: WIKI_CONTEXT_DEFAULT_WIDTH,
    minWidth: WIKI_CONTEXT_MIN_WIDTH,
    maxWidth: contextMaxWidth,
    edge: "left",
  });
  const toolbarRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const hasMounted = useRef(false);
  const toolbarVisible = index !== null;
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- measures the toolbar container through ResizeObserver, because the actions menu renders in a portal outside the container query
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbarVisible || toolbar === null) return;
    return observeResize(toolbar, ([entry]) => {
      if (entry === undefined) return;
      // Matches the @max-[352px]/toolbar container query that hides the toolbar's Lint button.
      setCompactToolbar(entry.contentRect.width <= 352);
    });
  }, [toolbarVisible]);
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- resets the page scroll container and moves focus out of a control hidden when the page or run changes
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const firstMount = !hasMounted.current;
    hasMounted.current = true;
    if (grid === null) return;
    grid.scrollTop = 0;
    if (firstMount) return;
    const focused = grid.ownerDocument.activeElement;
    if (focused === null || !grid.contains(focused)) return;
    const hidden =
      focused.getClientRects().length === 0 ||
      (focused instanceof HTMLElement && focused.offsetParent === null);
    if (hidden) grid.focus({ preventScroll: true });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the effect resets the view when the selected page or run changes
  }, [slug, runId]);
  const [failure, setFailure] = useState<{
    readonly title: string;
    readonly description: string;
  } | null>(null);

  const environmentId = source.environmentId;
  const basePath = source.basePath;
  const knownSlugs = new Set(index?.pages.map((entry) => entry.slug) ?? []);
  const active = synthesizing || (index !== null && index.activeRunId !== null);
  const plannedRun = ready?.runs.find((entry) => entry.state === "planned") ?? null;
  const bannerRunId = plannedRun?.runId ?? null;
  const realPageCount =
    index?.pages.filter((entry) => entry.slug !== "standing-orders").length ?? 0;
  const runCount = ready?.runs.length ?? 0;
  const schedule = source.schedule;

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    const description = thrownErrorMessage(squashAtomCommandFailure(result), m);
    if (source.failureStyle === "inline" && description !== null) {
      setFailure({ title, description });
      return;
    }
    toastManager.add({
      type: "error",
      title,
      description: description ?? gt`Try again in a moment.`,
    });
  };

  const openSlug = (next: string) => {
    source.openPage(next);
  };
  const openIndex = () => {
    source.openIndex();
  };
  const openRun = (nextRunId: string) => {
    source.openRun(nextRunId, effectiveSlug);
  };
  const closeRun = () => {
    source.closeRun(effectiveSlug);
  };

  const runSynthesize = async () => {
    if (synthesizing) return;
    setFailure(null);
    setSynthesizing(true);
    const result = await synthesizeCommand();
    setSynthesizing(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't start building the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const runLint = async () => {
    if (linting) return;
    setFailure(null);
    setLinting(true);
    const result = await lintCommand();
    setLinting(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't lint the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const changeEnabled = async (enabled: boolean) => {
    if (enabling) return;
    setFailure(null);
    setEnabling(true);
    const result = await setEnabledCommand(enabled);
    setEnabling(false);
    if (result._tag === "Failure") {
      fail(enabled ? gt`Couldn't turn on the wiki.` : gt`Couldn't turn off the wiki.`, result);
      return;
    }
    wiki.reload();
  };

  const changeSchedule = async (next: boolean) => {
    if (changingSchedule) return;
    setFailure(null);
    setChangingSchedule(true);
    const result = await setScheduleCommand(next ? "daily" : "off");
    setChangingSchedule(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't change the wiki schedule.`, result);
      return;
    }
    wiki.reload();
  };

  const changeAutoApply = async (next: boolean) => {
    if (changingSchedule) return;
    setFailure(null);
    setChangingSchedule(true);
    const result = await setScheduleCommand(undefined, next);
    setChangingSchedule(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't change the wiki schedule.`, result);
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
  const modelLabel = customSelection === null ? source.copy.defaultModelLabel : customModelName;
  const callsTodayLabel = gt`${plural(
    { count: index?.callsToday ?? 0 },
    {
      one: part`${{ count: index?.callsToday ?? 0 }} call today`,
      other: part`${{ count: index?.callsToday ?? 0 }} calls today`,
    },
  )}`;
  const wikiSettingsLabel = gt`Wiki model: ${{ model: modelLabel }}. Open Wiki settings`;

  const showBanner =
    !bannerDismissed &&
    runId === null &&
    !source.autoApply &&
    index?.enabled === true &&
    (source.lastRunState === undefined ? plannedRun !== null : source.lastRunState === "planned") &&
    bannerRunId !== null;
  const showContext = effectiveSlug !== null && runId === null && page.state.status === "ready";
  const namesPageOrRun = slug !== null || runId !== null;
  const attachWikiHost = (host: HTMLDivElement | null) => {
    if (host === null) return;
    const measure = () => {
      setContextMaxWidth(
        Math.max(
          WIKI_CONTEXT_MIN_WIDTH,
          host.clientWidth - WIKI_CATALOG_WIDTH - WIKI_READER_MIN_WIDTH,
        ),
      );
    };
    measure();
    return observeResize(host, measure);
  };

  const content = (
    <>
      {header}
      {index === null ? null : (
        <SuitePageToolbar
          ariaLabel={gt`Wiki toolbar`}
          toolbarRef={toolbarRef}
          start={
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="xs"
                    variant="ghost"
                    className="min-w-0 shrink text-muted-foreground"
                    render={<Link to="/settings/wiki" />}
                    aria-label={wikiSettingsLabel}
                  />
                }
                label={wikiSettingsLabel}
                side="bottom"
              >
                <Settings2Icon className="size-3.5" />
                <span data-testid="suite-wiki-model" className="min-w-0 max-w-32 truncate">
                  {modelLabel}
                </span>
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <span className="min-w-0 truncate text-muted-foreground text-xs tabular-nums" />
                }
                label={callsTodayLabel}
              >
                {callsTodayLabel}
              </SharedTooltipTrigger>
            </>
          }
          end={
            <>
              <Button
                size="xs"
                variant="outline"
                className={index.enabled ? "@max-[352px]/toolbar:hidden" : undefined}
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
                    {compactToolbar ? (
                      <MenuItem
                        disabled={!canLint || linting || !index.enabled}
                        onClick={() => void runLint()}
                      >
                        <MenuItemLabel>
                          {linting ? <T>Linting…</T> : <T>Lint wiki</T>}
                        </MenuItemLabel>
                      </MenuItem>
                    ) : null}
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
      {index === null ? null : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-3 py-1.5 text-muted-foreground text-xs">
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
            <WikiDailyScheduleSwitch
              checked={schedule === "daily"}
              disabled={!source.canSetSchedule || changingSchedule || !index.enabled}
              ariaLabel={gt`Compile daily`}
              autoApply={source.autoApply}
              onChange={(checked) => void changeSchedule(checked)}
            />
            <WikiAutoApplySwitch
              checked={source.autoApply}
              disabled={!source.canSetSchedule || changingSchedule || !index.enabled}
              ariaLabel={gt`Apply automatically`}
              onChange={(checked) => void changeAutoApply(checked)}
            />
          </div>
          <span className="min-w-0 grow basis-64 text-pretty">
            {source.autoApply ? (
              <T>
                Every build applies verified pages automatically, including Synthesize now. Secrets
                are stripped, quotes checked, and your decisions and conflict blocks kept. A page
                that cannot apply safely is skipped, not queued for review.
              </T>
            ) : (
              <T>
                Once a day KCode compiles new memory and Artifacts into proposed wiki changes and
                waits for your review. Uses model calls.
              </T>
            )}
          </span>
        </div>
      )}
      {failure === null ? null : (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-destructive/5 px-3 py-1.5 text-xs"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium text-destructive">{failure.title}</p>
            <p className="break-words text-muted-foreground">{failure.description}</p>
          </div>
          <Button size="xs" variant="outline" render={<Link to="/settings/wiki" />}>
            <T>Open Wiki settings</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setFailure(null)}>
            <T>Dismiss</T>
          </Button>
        </div>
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
          <p className="text-foreground text-sm">{source.copy.loadErrorTitle}</p>
          <Button variant="outline" onClick={wiki.reload}>
            <T>Retry</T>
          </Button>
        </div>
      ) : ready === null ? null : !ready.index.enabled ? (
        <WikiOptIn
          title={source.copy.emptyTitle}
          description={source.copy.emptyDescription}
          enableAction={source.copy.enableAction}
          enabled={false}
          canWrite={canEnable}
          busy={enabling || synthesizing}
          onEnable={() => void changeEnabled(true)}
          onBuild={() => void runSynthesize()}
        />
      ) : realPageCount === 0 && runCount === 0 ? (
        <WikiOptIn
          title={source.copy.emptyTitle}
          description={source.copy.emptyDescription}
          enableAction={source.copy.enableAction}
          enabled
          canWrite={canSynthesize}
          busy={synthesizing}
          onEnable={() => void changeEnabled(true)}
          onBuild={() => void runSynthesize()}
        />
      ) : (
        <div ref={attachWikiHost} className="@container/wiki flex min-h-0 flex-1 flex-col">
          <div
            ref={gridRef}
            tabIndex={-1}
            className={cn(
              "grid min-h-0 flex-1 grid-cols-1 overflow-y-auto outline-none @min-[768px]/wiki:overflow-hidden @min-[768px]/wiki:grid-cols-[17rem_minmax(0,1fr)]",
              showContext
                ? "@min-[768px]/wiki:grid-rows-[minmax(0,1fr)_auto] @min-[1024px]/wiki:grid-cols-[17rem_minmax(0,1fr)_auto] @min-[1024px]/wiki:grid-rows-[minmax(0,1fr)]"
                : "@min-[768px]/wiki:grid-rows-[minmax(0,1fr)]",
            )}
          >
            <aside
              className={cn(
                "border-b border-border/60 @min-[768px]/wiki:flex @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-col @min-[768px]/wiki:overflow-hidden @min-[768px]/wiki:border-b-0 @min-[768px]/wiki:border-r",
                namesPageOrRun && "@max-[768px]/wiki:hidden",
              )}
            >
              <WikiCatalog
                key={source.scopeKey}
                source={source}
                index={ready.index}
                runs={ready.runs}
                lintFindings={ready.lintFindings}
                selectedSlug={effectiveSlug}
                onOpenSlug={openSlug}
                onOpenRun={openRun}
              />
            </aside>
            <div
              className={cn(
                "flex min-w-0 flex-col @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:overflow-hidden",
                !namesPageOrRun && "@max-[768px]/wiki:hidden",
              )}
            >
              {runId !== null ? (
                <WikiRunPanel
                  source={source}
                  runId={runId}
                  state={run.state}
                  onChanged={reloadOpenPage}
                  onClose={closeRun}
                />
              ) : (
                <WikiReader
                  source={source}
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
              <aside
                className={cn(
                  "relative border-t border-border/60 @min-[768px]/wiki:col-span-2 @min-[768px]/wiki:min-h-0 @min-[1024px]/wiki:col-span-1 @min-[1024px]/wiki:w-(--resizable-width) @min-[1024px]/wiki:min-w-0 @min-[1024px]/wiki:flex @min-[1024px]/wiki:flex-col @min-[1024px]/wiki:border-t-0 @min-[1024px]/wiki:border-l",
                  !namesPageOrRun && "@max-[768px]/wiki:hidden",
                )}
                style={{ [RESIZABLE_WIDTH_PROPERTY]: `${contextWidth}px` } as CSSProperties}
              >
                <RightPanelResizeHandle
                  handlers={contextResizeHandlers}
                  label={gt`Resize wiki context`}
                  grip
                  className="@max-[1024px]/wiki:hidden"
                  resize={{
                    width: contextWidth,
                    minWidth: WIKI_CONTEXT_MIN_WIDTH,
                    maxWidth: contextMaxWidth,
                    onWidthChange: setContextWidth,
                    onReset: resetContextWidth,
                  }}
                />
                <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  <WikiContextPanel
                    source={source}
                    page={page.state.page}
                    pages={ready.index.pages}
                    onOpenSlug={openSlug}
                  />
                </div>
              </aside>
            ) : null}
          </div>
        </div>
      )}
    </>
  );

  if (embedded) {
    return <div className="flex min-h-0 flex-1 flex-col">{content}</div>;
  }
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {content}
    </SidebarInset>
  );
}

function WikiOptIn({
  title,
  description,
  enableAction,
  enabled,
  canWrite,
  busy,
  onEnable,
  onBuild,
}: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly enableAction: ReactNode;
  readonly enabled: boolean;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onEnable: () => void;
  readonly onBuild: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h2 className="font-semibold text-base text-foreground">{title}</h2>
      <p className="max-w-md text-muted-foreground text-xs">{description}</p>
      <div className="flex items-center gap-2">
        {enabled ? (
          <Button disabled={!canWrite || busy} onClick={onBuild}>
            <T>Build the wiki</T>
          </Button>
        ) : (
          <Button disabled={!canWrite || busy} onClick={onEnable}>
            {enableAction}
          </Button>
        )}
      </div>
    </div>
  );
}
